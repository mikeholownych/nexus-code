use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use walkdir::WalkDir;

use crate::file_ops::MAX_READ_BYTES;

/// Reads a source file for symbol parsing, bounded like the file tools: a huge file must not allocate unbounded
/// memory here. The cap also covers growth after the size check.
fn read_source_file(file_path: &Path) -> Result<String, String> {
    let file = File::open(file_path).map_err(|e| format!("Failed to open file: {e}"))?;
    let size = file
        .metadata()
        .map_err(|e| format!("Failed to get metadata: {e}"))?
        .len();
    if size > MAX_READ_BYTES as u64 {
        return Err(format!(
            "File is too large to parse: {size} bytes exceeds the 8 MB limit ({MAX_READ_BYTES} bytes)"
        ));
    }
    let mut content = String::new();
    BufReader::new(file)
        .take(MAX_READ_BYTES as u64 + 1)
        .read_to_string(&mut content)
        .map_err(|e| format!("Failed to read file: {e}"))?;
    if content.len() > MAX_READ_BYTES {
        return Err(format!(
            "File is too large to parse: it grew beyond the 8 MB limit ({MAX_READ_BYTES} bytes)"
        ));
    }
    Ok(content)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CstSymbol {
    pub name: String,
    pub kind: String,
    pub visibility: String,
    pub scope: Option<String>,
    pub file: String,
    pub start_line: usize,
    pub end_line: usize,
    pub signature: String,
    pub doc_comment: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CstParseArgs {
    pub path: String,
    pub query: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CstParseResult {
    pub total_symbols: usize,
    pub symbols: Vec<CstSymbol>,
}

/**
 * Concrete Syntax Tree (CST) Symbol Parser (Candidate #04)
 * Parses multiline signatures, doc comments, visibility, and scopes across languages.
 */
pub fn parse_cst_symbols(
    file_path: &Path,
    rel_path: &str,
    query_filter: Option<&str>,
) -> Result<Vec<CstSymbol>, String> {
    let content = read_source_file(file_path)?;
    let ext = file_path.extension().and_then(|s| s.to_str()).unwrap_or("");
    Ok(parse_cst_content(&content, rel_path, query_filter, ext))
}

/// Classify the start of each line before matching declaration headers. Only
/// retain the active delimiter, even for a comment spanning the entire file.
#[derive(Clone, Copy)]
enum SourceLine<'a> {
    Code(&'a str),
    Doc(&'a str),
    Other,
}

#[derive(Default)]
struct LexicalState {
    block: usize,
    raw_hashes: Option<usize>,
    py_depth: usize,
    ts_control_parens: Vec<bool>,
    ts_previous: TsToken,
    py_join: bool,
    py_colon: bool,
    doc: bool,
    quote: Option<&'static str>,
}

#[derive(Default, Clone, Copy, PartialEq)]
enum TsToken {
    #[default]
    Other,
    Dot,
    Member,
    Control,
    Body,
}

fn ends_keyword(prefix: &str, word: &str) -> bool {
    prefix.strip_suffix(word).is_some_and(|rest| {
        !rest.ends_with(|c: char| c.is_alphanumeric() || matches!(c, '_' | '$' | '.'))
    })
}

// A TypeScript postfix assertion still ends an expression, so the slash
// after it divides. Prefix negation instead expects a new expression.
fn can_start_regex(prefix: &str, typescript: bool) -> bool {
    let mut before = prefix;
    if typescript {
        while let Some(rest) = before.strip_suffix('!') {
            before = rest.trim_end();
        }
    }
    let keyword = |word| ends_keyword(before, word);
    before.is_empty()
        || before.ends_with(['=', '(', ':', ',', '[', '!', '?', '>'])
        || keyword("return")
        || (before != prefix
            && (before.ends_with([';', '{', '&', '|', '+', '-', '*', '%', '^', '~', '<'])
                || ["throw", "yield", "await", "void", "typeof", "case"]
                    .into_iter()
                    .any(keyword)))
}

// Only called at expression starts. Slashes inside character classes and
// escaped slashes cannot close a JavaScript regular expression.
fn after_regex_literal(input: &str) -> Option<&str> {
    let mut class = false;
    let mut bytes = input.bytes().enumerate().skip(1);
    while let Some((at, b)) = bytes.next() {
        match b {
            b'\\' => {
                bytes.next();
            }
            b'[' => class = true,
            b']' => class = false,
            b'/' if !class => return Some(&input[at + 1..]),
            _ => {}
        }
    }
    None
}

// A division can look like a regex start. After a failed scan, compute
// which suffixes can close a fresh regex once, backwards. Each bit answers
// the question immediately after a candidate slash. Only successful probes
// then scan forwards, and their input is consumed by the lexer.
fn regex_suffixes(line: &str) -> Vec<u8> {
    let mut bits = vec![0; line.len().div_ceil(8)];
    let (mut next, mut after_escape) = ([false; 2], [false; 2]);
    for (at, byte) in line.bytes().enumerate().rev() {
        // State 0 is ordinary regex text, state 1 is a character class.
        let here = match byte {
            b'\\' => after_escape,
            b'[' => [next[1]; 2],
            b']' => [next[0]; 2],
            b'/' => [true, next[1]],
            _ => next,
        };
        if byte == b'/' && next[0] {
            bits[at / 8] |= 1 << (at % 8);
        }
        after_escape = next;
        next = here;
    }
    bits
}

impl LexicalState {
    // Track control headers during the existing forward scan. Looking back for
    // a matching '(' would rescan nested expressions and count quoted parens.
    fn ts_token(&mut self, rest: &str) -> usize {
        // Consume the whole identifier so a property after a dot cannot be
        // mistaken for a keyword, even across whitespace, comments or lines.
        let word = |ch: char| ch.is_alphanumeric() || matches!(ch, '_' | '$');
        let len = rest.len() - rest.trim_start_matches(word).len();
        if len > 0 {
            self.ts_previous = match &rest[..len] {
                _ if self.ts_previous == TsToken::Dot => TsToken::Member,
                "if" | "for" | "while" => TsToken::Control,
                "else" | "do" => TsToken::Body,
                _ => TsToken::Other,
            };
            return len;
        }
        self.ts_previous = match rest.chars().next().unwrap() {
            ch if ch.is_whitespace() || ch == '!' => self.ts_previous,
            '.' => TsToken::Dot,
            '(' => {
                self.ts_control_parens
                    .push(self.ts_previous == TsToken::Control);
                TsToken::Other
            }
            ')' if self.ts_control_parens.pop().unwrap_or(false) => TsToken::Body,
            _ => TsToken::Other,
        };
        0
    }

    fn classify<'a>(&mut self, line: &'a str, ext: &str) -> SourceLine<'a> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return if self.doc {
                SourceLine::Doc("")
            } else {
                SourceLine::Code(line)
            };
        }
        let python = ext == "py";
        let typescript = matches!(ext, "ts" | "tsx");
        let starts_in_code = self.block == 0 && self.quote.is_none() && self.raw_hashes.is_none();
        if starts_in_code {
            if let Some(doc) = trimmed
                .strip_prefix("///")
                .or_else(|| trimmed.strip_prefix("//!"))
            {
                return SourceLine::Doc(doc.trim());
            }
            if python && let Some(doc) = trimmed.strip_prefix('#') {
                return SourceLine::Doc(doc.trim());
            }
            self.doc = !python
                && trimmed.starts_with("/**")
                && !trimmed.starts_with("/***")
                && !trimmed.starts_with("/**/");
        }
        let result = if self.doc {
            let text = if starts_in_code {
                &trimmed[3..]
            } else {
                trimmed
            };
            let (text, rest) = text.split_once("*/").unwrap_or((text, ""));
            if rest.trim().is_empty() {
                SourceLine::Doc(text.trim_start_matches('*').trim())
            } else {
                SourceLine::Other
            }
        } else if starts_in_code && !trimmed.starts_with("/*") && !trimmed.starts_with("//") {
            SourceLine::Code(line)
        } else {
            SourceLine::Other
        };

        let mut closable: Option<Vec<u8>> = None;
        let mut first_token = self.quote.is_none();
        let mut rest = trimmed;
        while !rest.is_empty() {
            if self.block > 0 {
                if ext == "rs" && rest.starts_with("/*") {
                    self.block += 1;
                    rest = &rest[2..];
                } else if rest.starts_with("*/") {
                    self.block -= 1;
                    if self.block == 0 {
                        self.doc = false;
                    }
                    rest = &rest[2..];
                } else {
                    rest = &rest[rest.chars().next().unwrap().len_utf8()..];
                }
                continue;
            }
            if let Some(count) = self.raw_hashes {
                let Some((_, tail)) = rest.split_once('"') else {
                    break;
                };
                if tail
                    .as_bytes()
                    .get(..count)
                    .is_some_and(|prefix| prefix.iter().all(|b| *b == b'#'))
                {
                    self.raw_hashes = None;
                    rest = &tail[count..];
                } else {
                    rest = tail;
                }
                continue;
            }
            if let Some(end) = self.quote {
                if let Some(tail) = rest.strip_prefix(end) {
                    self.quote = None;
                    rest = tail;
                    continue;
                }
                if let Some(tail) = rest.strip_prefix('\\') {
                    rest = tail;
                }
            } else if (python && rest.starts_with('#')) || (!python && rest.starts_with("//")) {
                break;
            } else if !python && rest.starts_with("/*") {
                self.block = 1;
                rest = &rest[2..];
                continue;
            } else {
                if ext == "rs" {
                    if let Some(after) = rest.strip_prefix('r') {
                        let tail = after.trim_start_matches('#');
                        if let Some(body) = tail.strip_prefix('"') {
                            self.raw_hashes = Some(after.len() - tail.len());
                            rest = body;
                            continue;
                        }
                    }
                    // Apostrophes also start lifetimes. Consume only a closed
                    // single scalar or escaped character here.
                    if let Some(after) = rest.strip_prefix('\'') {
                        let mut chars = after.strip_prefix('\\').unwrap_or(after).chars();
                        if chars.next().is_some()
                            && let Some(tail) = chars.as_str().strip_prefix('\'')
                        {
                            rest = tail;
                            continue;
                        }
                    }
                }
                if python {
                    match rest.as_bytes()[0] {
                        b'(' | b'[' | b'{' => self.py_depth += 1,
                        b')' | b']' | b'}' => self.py_depth = self.py_depth.saturating_sub(1),
                        b':' if self.py_depth == 0 => self.py_colon = true,
                        b'\\' if rest.len() == 1 => self.py_join = true,
                        _ => {}
                    }
                }
                let previous = self.ts_previous;
                if typescript {
                    if first_token && !rest.starts_with(char::is_whitespace) {
                        // A postfix assertion cannot cross a line terminator.
                        // Comments before the first token do not change that.
                        if rest.starts_with('!') {
                            self.ts_previous = TsToken::Body;
                        }
                        first_token = false;
                    }
                    let consumed = self.ts_token(rest);
                    if consumed > 0 {
                        rest = &rest[consumed..];
                        continue;
                    }
                }
                if matches!(ext, "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs")
                    && rest.starts_with('/')
                {
                    let at = trimmed.len() - rest.len();
                    let prefix = trimmed[..at].trim_end();
                    if closable
                        .as_ref()
                        .is_none_or(|bits| bits[at / 8] & (1 << (at % 8)) != 0)
                        && previous != TsToken::Member
                        && (previous == TsToken::Body || can_start_regex(prefix, typescript))
                    {
                        if let Some(tail) = after_regex_literal(rest) {
                            rest = tail;
                            continue;
                        }
                        closable = Some(regex_suffixes(trimmed));
                    }
                }
                let delimiter = if python && rest.starts_with("\"\"\"") {
                    Some("\"\"\"")
                } else if python && rest.starts_with("'''") {
                    Some("'''")
                } else if rest.starts_with('"') {
                    Some("\"")
                } else if ext != "rs" && rest.starts_with('\'') {
                    Some("'")
                } else if rest.starts_with('`') {
                    Some("`")
                } else {
                    None
                };
                if let Some(start) = delimiter {
                    self.quote = Some(start);
                    rest = &rest[start.len()..];
                    continue;
                }
            }
            let mut chars = rest.chars();
            chars.next();
            rest = chars.as_str();
        }
        if matches!(self.quote, Some("'" | "\"")) && ext != "rs" && !trimmed.ends_with('\\') {
            self.quote = None;
        }
        result
    }
}

pub(crate) fn search_declarations(
    file: &Path,
    rel: &str,
    query: Option<&str>,
    limit: usize,
) -> Result<Vec<CstSymbol>, String> {
    // Search may use the complete lines of a bounded prefix. CST and
    // outline still require the entire source to fit.
    let mut bytes = Vec::new();
    File::open(file)
        .and_then(|f| f.take(MAX_READ_BYTES as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("Failed to read source: {e}"))?;
    if bytes.len() > MAX_READ_BYTES {
        let end = bytes[..MAX_READ_BYTES]
            .iter()
            .rposition(|b| *b == b'\n')
            .map_or(0, |i| i + 1);
        bytes.truncate(end);
    }
    let content = String::from_utf8_lossy(&bytes);
    let ext = file.extension().and_then(|s| s.to_str()).unwrap_or("");
    Ok(declarations(&content, rel, query, ext, Some(limit)))
}

fn parse_cst_content(
    content: &str,
    rel_path: &str,
    query_filter: Option<&str>,
    ext: &str,
) -> Vec<CstSymbol> {
    declarations(content, rel_path, query_filter, ext, None)
}

/// Search needs only the original first line and stops at its remaining result
/// budget. CST and outline additionally join at most nine continuation lines.
fn declarations(
    content: &str,
    rel_path: &str,
    query: Option<&str>,
    ext: &str,
    search_limit: Option<usize>,
) -> Vec<CstSymbol> {
    static HEADER: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(concat!(
            r"^(?:(pub(?:\([^)]+\))?)\s+)?(?:(export)\s+(?:default\s+)?)?(?:async\s+)?",
            r"(fn|function|def|class|struct|interface|trait|type|enum|func)\s+([A-Za-z0-9_]+)"
        ))
        .unwrap()
    });
    let mut lexer = LexicalState::default();
    let mut source = content
        .lines()
        .map(|line| {
            let continuation = lexer.py_depth > 0 || lexer.py_join;
            lexer.py_join = false;
            lexer.py_colon = false;
            let item = lexer.classify(line, ext);
            (item, continuation, lexer.py_colon)
        })
        .enumerate();
    // Borrow a bounded window. A String per line can dwarf the source
    // budget on files made mostly of newlines.
    let mut ahead = VecDeque::with_capacity(9);
    let mut symbols = Vec::new();
    let mut scopes: Vec<(usize, &str)> = Vec::new();
    let mut doc = String::new();
    let filter = query.map(str::to_lowercase);
    while let Some((i, (item, continuation, colon))) = ahead.pop_front().or_else(|| source.next()) {
        if search_limit.is_some_and(|limit| symbols.len() >= limit) {
            break;
        }
        if continuation {
            continue;
        }
        let line = match item {
            SourceLine::Doc(text) => {
                if !text.is_empty() && search_limit.is_none() {
                    if !doc.is_empty() {
                        doc.push('\n');
                    }
                    doc.push_str(text);
                }
                continue;
            }
            SourceLine::Other => {
                doc.clear();
                continue;
            }
            SourceLine::Code(line) => line,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        if ext == "py" {
            while scopes.last().is_some_and(|(level, _)| *level >= indent) {
                scopes.pop();
            }
        }
        let Some(caps) = HEADER.captures(trimmed) else {
            doc.clear();
            continue;
        };
        let name = caps.get(4).unwrap().as_str();
        let kind = &caps[3];
        let scope = scopes.last().map(|(_, owner)| *owner);
        if ext == "py" && kind == "class" {
            scopes.push((indent, name));
        }
        let doc_comment = (!doc.is_empty()).then(|| std::mem::take(&mut doc));
        if filter
            .as_ref()
            .is_some_and(|q| !name.to_lowercase().contains(q))
        {
            continue;
        }
        let visibility = caps.get(1).map_or_else(
            || {
                if caps.get(2).is_some() {
                    "exported"
                } else {
                    "private"
                }
            },
            |m| m.as_str(),
        );
        let start_line = i + 1;
        let mut end_line = start_line;
        let mut signature = trimmed.to_owned();
        let complete = |s: &str, colon: bool| {
            if ext == "py" {
                colon
            } else {
                s.contains(['{', ';'])
            }
        };
        // A type can span several operands before its enclosing generic,
        // tuple or parenthesized expression closes. Scan each line only once.
        let mut depth = 0usize;
        let mut ends_operand = |rhs: &str| {
            let mut quote = None;
            let mut last = None;
            let mut chars = rhs.chars().peekable();
            while let Some(c) = chars.next() {
                if let Some(end) = quote {
                    if c == '\\' {
                        chars.next();
                    } else if c == end {
                        quote = None;
                    }
                    continue;
                }
                if c == '/' && chars.peek() == Some(&'/') {
                    break;
                }
                if c == '/' && chars.peek() == Some(&'*') {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ch == '*' && chars.peek() == Some(&'/') {
                            chars.next();
                            break;
                        }
                    }
                    continue;
                }
                if !c.is_whitespace() {
                    last = Some(c);
                }
                match c {
                    '=' if chars.peek() == Some(&'>') => {
                        chars.next();
                    }
                    '"' | '\'' | '`' => quote = Some(c),
                    '<' | '[' | '(' => depth += 1,
                    '>' | ']' | ')' => depth = depth.saturating_sub(1),
                    _ => {}
                }
            }
            depth == 0 && !matches!(last, None | Some('|' | '&' | ','))
        };
        let alias = kind == "type" && trimmed.contains('=');
        let mut alias_done = alias
            && trimmed
                .split_once('=')
                .is_some_and(|(_, rhs)| ends_operand(rhs));
        if search_limit.is_none() && !complete(trimmed, colon) {
            while ahead.len() < 9 {
                let Some(next) = source.next() else { break };
                ahead.push_back(next);
            }
            for (j, (item, continued, colon)) in &ahead {
                let SourceLine::Code(next) = item else {
                    if signature.contains('(') {
                        continue;
                    }
                    break;
                };
                if ext == "py" && !continued && next.len() - next.trim_start().len() <= indent {
                    break;
                }
                let next = next.trim();
                if next.is_empty() || HEADER.is_match(next) {
                    break;
                }
                if alias_done && !next.starts_with(['|', '&']) {
                    break;
                }
                alias_done = alias && ends_operand(next);
                signature.push(' ');
                signature.push_str(next);
                end_line = j + 1;
                if complete(next, *colon) {
                    break;
                }
            }
            ahead.drain(..end_line - start_line);
        }
        symbols.push(CstSymbol {
            name: name.into(),
            kind: kind.into(),
            visibility: visibility.into(),
            scope: scope.map(str::to_owned),
            file: rel_path.to_owned(),
            start_line,
            end_line,
            signature,
            doc_comment,
        });
    }
    symbols
}

/**
 * Scan workspace files and parse CST symbols
 */
pub fn scan_workspace_cst(base_dir: &Path, args: CstParseArgs) -> Result<CstParseResult, String> {
    let target = crate::file_ops::resolve_safe_path(base_dir, &args.path)?;
    let mut all_symbols = Vec::new();

    if target.is_file() {
        let rel_path = target
            .strip_prefix(base_dir)
            .unwrap_or(&target)
            .to_string_lossy()
            .to_string();
        let syms = parse_cst_symbols(&target, &rel_path, args.query.as_deref())?;
        all_symbols.extend(syms);
    } else if target.is_dir() {
        for entry in WalkDir::new(&target)
            .max_depth(5)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            let p = entry.path();
            if p.is_file() {
                let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("");
                if matches!(ext, "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go") {
                    let rel_path = p
                        .strip_prefix(base_dir)
                        .unwrap_or(p)
                        .to_string_lossy()
                        .to_string();
                    if let Ok(syms) = parse_cst_symbols(p, &rel_path, args.query.as_deref()) {
                        all_symbols.extend(syms);
                    }
                }
            }
        }
    }

    Ok(CstParseResult {
        total_symbols: all_symbols.len(),
        symbols: all_symbols,
    })
}

#[derive(Debug, Serialize, Deserialize)]
pub struct OutlineFileArgs {
    pub path: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct OutlineFileResult {
    pub path: String,
    pub total_lines: usize,
    pub symbol_count: usize,
    pub outline: String,
}

/// Generates a compact AST symbol outline for a source file to conserve local LLM context
pub fn generate_file_outline(
    base_dir: &Path,
    args: OutlineFileArgs,
) -> Result<OutlineFileResult, String> {
    let target = crate::file_ops::resolve_safe_path(base_dir, &args.path)?;
    if !target.is_file() {
        return Err(format!(
            "File does not exist or is not a file: {}",
            args.path
        ));
    }

    let rel_path = target
        .strip_prefix(base_dir)
        .unwrap_or(&target)
        .to_string_lossy()
        .to_string();
    let content = read_source_file(&target)?;
    let ext = target.extension().and_then(|s| s.to_str()).unwrap_or("");
    let symbols = parse_cst_content(&content, &rel_path, None, ext);
    let total_lines = content.lines().count();

    let mut outline_str = format!(
        "File: {} ({} lines, {} symbols)\n",
        rel_path,
        total_lines,
        symbols.len()
    );
    if symbols.is_empty() {
        outline_str.push_str("No top-level declarations or exported symbols detected.\n");
    } else {
        for s in &symbols {
            let doc_hint = s
                .doc_comment
                .as_ref()
                .and_then(|d| d.lines().next())
                .map(|line| format!(" - \"{}\"", line.trim()))
                .unwrap_or_default();
            outline_str.push_str(&format!(
                "- [{}] {} (lines {}-{}) [{}]{}\n",
                s.kind, s.name, s.start_line, s.end_line, s.visibility, doc_hint
            ));
        }
    }

    Ok(OutlineFileResult {
        path: args.path,
        total_lines,
        symbol_count: symbols.len(),
        outline: outline_str,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declarations_agree_for_named_and_unfiltered_search_cst_and_outline() {
        let root = std::env::temp_dir().join(format!("symbol-fixture-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let code = "/*\nexport function load() {}\n*/\nconst text = `\nexport function load() {}\n`;\n/** Public entry */\nexport default async function load() {}\nexport async function other() {}\n";
        std::fs::write(root.join("sample.ts"), code).unwrap();
        for query in [None, Some("LOAD".to_string())] {
            let count = if query.is_some() { 1 } else { 2 };
            let search = crate::search::search_symbols(
                crate::search::SearchSymbolsArgs {
                    query: query.clone(),
                    max_results: 10,
                },
                &root,
            )
            .unwrap();
            assert_eq!(search.total_matches, count);
            assert_eq!(search.symbols[0].symbol, "load");
            assert_eq!(search.symbols[0].kind, "function");
            assert_eq!(search.symbols[0].line_number, 8);
            for path in ["sample.ts", "."] {
                let cst = scan_workspace_cst(
                    &root,
                    CstParseArgs {
                        path: path.into(),
                        query: query.clone(),
                    },
                )
                .unwrap();
                assert_eq!(cst.total_symbols, count);
                for (entry, symbol) in search.symbols.iter().zip(&cst.symbols) {
                    assert_eq!(entry.symbol, symbol.name);
                    assert_eq!(entry.line_number, symbol.start_line);
                    assert_eq!(symbol.visibility, "exported");
                }
            }
        }
        let outline = generate_file_outline(
            &root,
            OutlineFileArgs {
                path: "sample.ts".into(),
            },
        )
        .unwrap();
        assert_eq!(outline.symbol_count, 2);
        assert!(
            outline
                .outline
                .contains("load (lines 8-8) [exported] - \"Public entry\"")
        );
        assert_eq!(
            search_declarations(&root.join("sample.ts"), "sample.ts", None, 1)
                .unwrap()
                .len(),
            1
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn literal_and_comment_contents_do_not_change_declarations() {
        for (ext, code) in [
            (
                "rs",
                r###"const QUOTE: char = '"';
/* outer
/* inner */
pub fn ghost() {}
*/
const RAW: &str = r##"say "
pub fn ghost() {}
"# still inside
"##;
pub async fn live<'a>() {}"###,
            ),
            (
                "ts",
                "const slash = /[/*]/;\nconst tick = /`/;\nexport async function live() {}",
            ),
            ("go", "var text = `\nfunc ghost() {}\n`\nfunc live() {}"),
            (
                "py",
                "\"\"\"\ndef ghost(): pass\n\"\"\"\nasync def live(): pass",
            ),
        ] {
            for query in [None, Some("live")] {
                for limit in [None, Some(10)] {
                    let found = declarations(code, "fixture", query, ext, limit);
                    assert_eq!(found.len(), 1, "{ext} {found:?}");
                    assert_eq!(found[0].name, "live");
                    assert_eq!(found[0].start_line, code.lines().count());
                }
            }
        }
    }

    #[test]
    fn incomplete_regex_consumes_the_line_once_and_preserves_later_declarations() {
        let code = format!(
            "const broken = {}\nconst ratio = a / b; const re = /[/*]/;\nexport function live() {{}}",
            "/[".repeat(100_000)
        );
        let symbols = parse_cst_content(&code, "a.ts", None, "ts");
        assert_eq!(symbols.len(), 1);
        assert_eq!(symbols[0].name, "live");
    }

    #[test]
    fn postfix_assertions_divide_while_negation_permits_regexes() {
        for expr in ["a!", "a!!", "arr[0]!", "f() !", "obj.return!", "obj.if(a)!"] {
            let code = format!(
                "const n = 4; const a = 4;\nconst bad = n! / \"[\".length; const r = {expr} / `x/y`.length;\nexport function live() {{}}"
            );
            for limit in [None, Some(10)] {
                let found = declarations(&code, "a.ts", None, "ts", limit);
                assert_eq!(found.len(), 1, "{expr}");
                assert_eq!(found[0].name, "live");
            }
        }
        for prefix in ["const ok = !", "return !!", "const x = !!", "x && !"] {
            let code = format!("{prefix} /`/.test(s);\nexport function live() {{}}");
            assert_eq!(parse_cst_content(&code, "a.tsx", None, "tsx").len(), 1);
        }
    }

    #[test]
    fn negation_after_a_line_break_is_not_a_member_assertion() {
        for tail in [
            "\n!/`/.test(s);",
            "\r\n!/`/.test(s);",
            " // note\n!/`/.test(s);",
            " /* note\n */ !/`/.test(s);",
            "! / `x/y`.length;",
            "\n / `x/y`.length;",
        ] {
            let code = format!("obj.value{tail}\nexport function live() {{}}");
            for limit in [None, Some(10)] {
                let found = declarations(&code, "a.ts", None, "ts", limit);
                assert_eq!(found.len(), 1, "{tail:?}");
                assert_eq!(found[0].name, "live");
            }
        }
    }

    #[test]
    fn control_words_after_member_access_still_divide() {
        for gap in [" ", " /* comment */ ", "\n", " // comment\n"] {
            for member in ["do", "else", "if(a)", "for(a)", "while(a)", "return"] {
                let code = format!(
                    "const value = obj.{gap}{member} / `x/y`.length;\nexport function live() {{}}"
                );
                for limit in [None, Some(10)] {
                    let found = declarations(&code, "a.ts", None, "ts", limit);
                    assert_eq!(found.len(), 1, "{gap:?} {member}");
                    assert_eq!(found[0].name, "live");
                }
            }
        }
    }

    #[test]
    fn negated_regex_after_control_header_does_not_start_a_template() {
        for header in [
            "if (ok)",
            "if (ok) f(); else",
            "if (test(\")\"))",
            "while (ok)",
            "for (;ok;)",
            "if (\nok\n)",
            "if /* header */ (ok) /* body */",
        ] {
            let code = format!(
                "const ok = true; const s = \"\";\n{header} !/`/.test(s);\nexport function live() {{}}"
            );
            for limit in [None, Some(10)] {
                let found = declarations(&code, "a.ts", None, "ts", limit);
                assert_eq!(found.len(), 1, "{header}");
                assert_eq!(found[0].name, "live");
            }
        }
    }

    #[test]
    fn a_later_regex_can_still_close_after_an_unsuccessful_probe() {
        let code = "const n = 4; const value = /[; const re = /`/;\nexport function live() {}";
        for limit in [None, Some(10)] {
            let found = declarations(code, "a.ts", None, "ts", limit);
            assert_eq!(found.len(), 1);
            assert_eq!(found[0].name, "live");
        }
        // Compare every candidate against the forward scanner, including escapes.
        for line in [r"/[/]/ /a\\/ /[\\]]/ /[", r"🦀 /x/ /[/] /\\/ /[////", code] {
            let bits = regex_suffixes(line);
            for (at, _) in line.match_indices('/') {
                assert_eq!(
                    bits[at / 8] & (1 << (at % 8)) != 0,
                    after_regex_literal(&line[at..]).is_some()
                );
            }
        }
    }

    #[test]
    fn block_comments_do_not_open_or_close_type_delimiters() {
        for delimiter in ["<", "(", "["] {
            let code = format!(
                "export type Value = string /* {delimiter} */\nexport const unrelated = 1;"
            );
            assert_eq!(parse_cst_content(&code, "a.ts", None, "ts")[0].end_line, 1);
        }
        let code = "export type Value = Promise< /* > */\n string\n>;";
        assert_eq!(parse_cst_content(code, "a.ts", None, "ts")[0].end_line, 3);
    }

    #[test]
    fn division_does_not_discard_a_later_template_delimiter() {
        for lhs in ["myreturn", "value!", "obj.return"] {
            let code = format!(
                "const value = {lhs} / 2; const text = `\nexport function ghost() {{}}\n`;\nexport function live() {{}}"
            );
            for limit in [None, Some(10)] {
                let symbols = declarations(&code, "a.ts", None, "ts", limit);
                assert_eq!(symbols.len(), 1);
                assert_eq!(symbols[0].name, "live");
            }
        }
    }

    #[test]
    fn alias_ranges_include_closing_delimiters() {
        for rhs in [
            "Promise<\n string\n>",
            "(\n string\n | number\n)",
            "[\n number,\n string\n]",
            "Promise<\n () => '>'\n>",
        ] {
            let code = format!("export type Value = {rhs};\nexport const unrelated = 1;");
            let symbols = parse_cst_content(&code, "a.ts", None, "ts");
            assert_eq!(symbols[0].end_line, rhs.lines().count());
            assert!(symbols[0].signature.ends_with(';'));
        }
    }

    #[test]
    fn leading_union_and_intersection_continue_aliases_without_swallowing_statements() {
        let code = "export type Choice = string\n | number;\nexport type Both = A\n & B\nexport const x = 1;";
        let symbols = parse_cst_content(code, "a.ts", None, "ts");
        assert_eq!(
            symbols[0].signature,
            "export type Choice = string | number;"
        );
        assert_eq!(symbols[0].end_line, 2);
        assert_eq!(symbols[1].signature, "export type Both = A & B");
        assert_eq!(symbols[1].end_line, 4);
    }

    #[test]
    fn logical_statements_bound_signatures_and_python_scopes() {
        let ts = "export type A = string\nexport const x = 1;\nexport function load(\n// timeout in ms\nms: number,\n): void;";
        let symbols = parse_cst_content(ts, "a.ts", None, "ts");
        assert_eq!(symbols[0].end_line, 1);
        assert_eq!(symbols[1].end_line, 6);
        let py = "class Owner:\n    values = (\n0,\n    )\n    def run(self) -> int: # note\n        return 1\n    def quick(self) -> int: return 2\noutside = 3\ndef top(): pass";
        let symbols = parse_cst_content(py, "a.py", None, "py");
        assert_eq!(symbols[1].scope.as_deref(), Some("Owner"));
        assert_eq!(symbols[1].end_line, 5);
        assert_eq!(symbols[2].end_line, 7);
        assert_eq!(symbols[3].scope, None);
    }

    #[test]
    fn symbol_search_preserves_complete_lines_within_the_read_budget() {
        let root = std::env::temp_dir().join(format!("search-prefix-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let mut bytes = b"pub fn first() {}\n// \xff\npub fn second() {}\n".to_vec();
        bytes.resize(MAX_READ_BYTES - 5, b'\n');
        bytes.extend_from_slice(b"fn partial() {}\nfn beyond() {}\n");
        std::fs::write(root.join("source.rs"), bytes).unwrap();
        let found = crate::search::search_symbols(
            crate::search::SearchSymbolsArgs {
                query: None,
                max_results: 10,
            },
            &root,
        )
        .unwrap();
        assert_eq!(
            found
                .symbols
                .iter()
                .map(|s| s.symbol.as_str())
                .collect::<Vec<_>>(),
            ["first", "second"]
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn lookahead_stops_at_the_next_declaration_and_retains_multiline_signatures() {
        let code = "\n\nexport type Label = string\nexport function after() {}\nexport function long(\n x: number,\n): void;\nexport type Last =\n string";
        let symbols = parse_cst_content(code, "a.ts", None, "ts");
        let ranges: Vec<_> = symbols
            .iter()
            .map(|s| (s.name.as_str(), s.start_line, s.end_line))
            .collect();
        assert_eq!(
            ranges,
            [
                ("Label", 3, 3),
                ("after", 4, 4),
                ("long", 5, 7),
                ("Last", 8, 9)
            ]
        );
        assert_eq!(symbols[0].signature, "export type Label = string");
        assert_eq!(symbols[3].signature, "export type Last = string");
    }

    #[test]
    fn python_scope_tracks_classes_even_when_query_excludes_them() {
        let code = "class Owner:\n    async def run(self):\n        pass\n    class Inner:\n        def run(self): pass\n    def more(self): pass\nclass Next:\n    def run(self): pass\ndef top(): pass";
        let names = parse_cst_content(code, "a.py", Some("run"), "py");
        assert_eq!(
            names.iter().map(|s| s.scope.as_deref()).collect::<Vec<_>>(),
            [Some("Owner"), Some("Inner"), Some("Next")]
        );
        let all = parse_cst_content(code, "a.py", None, "py");
        assert_eq!(all[2].scope.as_deref(), Some("Owner"));
        assert_eq!(all[4].scope.as_deref(), Some("Owner"));
        assert_eq!(all.last().unwrap().scope, None);
    }

    #[test]
    fn docs_keep_edges_and_do_not_leak_across_code_or_comments() {
        let code = "/** first\n * middle\n last */\nexport function a() {}\n/** stale */\nconst x = 1;\nfunction b() {}\n/** lost */\n/* ordinary */\nfunction c() {}";
        let symbols = parse_cst_content(code, "a.ts", None, "ts");
        assert_eq!(
            symbols[0].doc_comment.as_deref(),
            Some("first\nmiddle\nlast")
        );
        assert!(symbols[1..].iter().all(|s| s.doc_comment.is_none()));
    }

    #[test]
    fn test_cst_symbol_parsing() {
        let tmp = std::env::temp_dir().join("nexus_cst_test.rs");
        let code = r#"
/// High-level engine runner
pub async fn execute_task(
    id: &str,
    timeout: u64,
) -> Result<bool, String> {
    Ok(true)
}
"#;
        std::fs::write(&tmp, code).unwrap();
        let syms = parse_cst_symbols(&tmp, "test.rs", None).unwrap();
        assert_eq!(syms.len(), 1);
        let s = &syms[0];
        assert_eq!(s.name, "execute_task");
        assert_eq!(s.kind, "fn");
        assert_eq!(s.visibility, "pub");
        assert!(s.signature.contains("-> Result<bool, String>"));
        assert!(
            s.doc_comment
                .as_ref()
                .unwrap()
                .contains("High-level engine runner")
        );

        let outline_res = generate_file_outline(
            &std::env::temp_dir(),
            OutlineFileArgs {
                path: "nexus_cst_test.rs".into(),
            },
        )
        .unwrap();
        assert_eq!(outline_res.symbol_count, 1);
        assert!(outline_res.outline.contains("- [fn] execute_task"));
        assert!(outline_res.outline.contains("lines"));

        let _ = std::fs::remove_file(tmp);
    }

    struct TempSource(std::path::PathBuf);

    impl TempSource {
        fn new(name: &str) -> Self {
            Self(std::env::temp_dir().join(name))
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn file_name(&self) -> String {
            self.0.file_name().unwrap().to_string_lossy().to_string()
        }
    }

    impl Drop for TempSource {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    fn oversized_source(name: &str) -> TempSource {
        let tmp = TempSource::new(name);
        let mut code = String::from("pub fn first() {}\n");
        while code.len() <= MAX_READ_BYTES {
            code.push_str("// filler comment line\n");
        }
        std::fs::write(tmp.path(), &code).unwrap();
        tmp
    }

    #[test]
    fn test_cst_refuses_files_above_the_read_limit() {
        let tmp = oversized_source(&format!("nexus_cst_big_{}.rs", std::process::id()));
        let parsed = parse_cst_symbols(tmp.path(), &tmp.file_name(), None);
        assert!(
            parsed.is_err(),
            "parse_cst_symbols must refuse a file above the read limit"
        );
        assert!(parsed.unwrap_err().contains("8 MB"));
    }

    #[test]
    fn test_cst_outline_refuses_files_above_the_read_limit() {
        let tmp = oversized_source(&format!("nexus_cst_big_outline_{}.rs", std::process::id()));
        // generate_file_outline must enforce the limit itself, not rely on the parser's refusal.
        let outline = generate_file_outline(
            &std::env::temp_dir(),
            OutlineFileArgs {
                path: tmp.file_name(),
            },
        );
        assert!(
            outline.is_err(),
            "generate_file_outline must refuse a file above the read limit"
        );
        assert!(outline.unwrap_err().contains("8 MB"));
    }

    #[test]
    fn test_cst_accepts_the_read_limit_and_empty_files() {
        let at_limit = TempSource::new(&format!("nexus_cst_at_limit_{}.rs", std::process::id()));
        let first = "pub fn first() {}\n";
        let mut code = String::from(first);
        code.push_str(&"x".repeat(MAX_READ_BYTES - first.len()));
        std::fs::write(at_limit.path(), &code).unwrap();
        let parsed = parse_cst_symbols(at_limit.path(), &at_limit.file_name(), None).unwrap();
        assert_eq!(parsed.len(), 1);
        let outline = generate_file_outline(
            &std::env::temp_dir(),
            OutlineFileArgs {
                path: at_limit.file_name(),
            },
        )
        .unwrap();
        assert_eq!(outline.total_lines, 2);
        assert_eq!(outline.symbol_count, 1);

        let empty = TempSource::new(&format!("nexus_cst_empty_{}.rs", std::process::id()));
        std::fs::write(empty.path(), "").unwrap();
        assert!(
            parse_cst_symbols(empty.path(), &empty.file_name(), None)
                .unwrap()
                .is_empty()
        );
        let empty_outline = generate_file_outline(
            &std::env::temp_dir(),
            OutlineFileArgs {
                path: empty.file_name(),
            },
        )
        .unwrap();
        assert_eq!(empty_outline.total_lines, 0);
        assert_eq!(empty_outline.symbol_count, 0);
    }

    #[test]
    fn test_cst_handles_newline_dense_file_at_read_limit_without_line_allocations() {
        let content = "\n".repeat(MAX_READ_BYTES);
        let symbols = parse_cst_content(&content, "dense.rs", None, "rs");
        assert!(symbols.is_empty());
    }
}
