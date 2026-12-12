import fs from "node:fs";
import path from "node:path";

function indentation(line: string): number {
  let count = 0;
  while (line[count] === " ") count++;
  return count;
}

function yamlPair(line: string): { indent: number; key: string; value: string } | null {
  let indent = indentation(line);
  let source = line.slice(indent);
  if (source.startsWith("- ")) {
    source = source.slice(2);
  }
  if (!source || source.startsWith("#")) return null;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quote === "'") {
      if (char === "'" && source[i + 1] === "'") i++;
      else if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") i++;
      else if (char === '"') quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "#") return null;
    else if (char === ":") {
      const key = source.slice(0, i).trim();
      if (!key || key.includes(" ")) return null;
      return { indent, key, value: source.slice(i + 1).trim() };
    }
  }
  return null;
}

function withoutYamlComment(value: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote === "'") {
      if (char === "'" && value[i + 1] === "'") i++;
      else if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") i++;
      else if (char === '"') quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "#" && (i === 0 || /\s/.test(value[i - 1]))) return value.slice(0, i).trimEnd();
  }
  return value;
}

function decodeYamlScalar(value: string): string {
  const clean = withoutYamlComment(value.trim());
  if (clean.startsWith("\"")) {
    try { return JSON.parse(clean); } catch {
      const inner = clean.slice(1, clean.endsWith('"') ? -1 : undefined);
      return inner.replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([0abtnvfre \"\\/N_LP]))/g, (_match, hex, shortUnicode, longUnicode, escaped) => {
        if (hex) return String.fromCodePoint(parseInt(hex, 16));
        if (shortUnicode) return String.fromCodePoint(parseInt(shortUnicode, 16));
        if (longUnicode) return String.fromCodePoint(parseInt(longUnicode, 16));
        const escapes: Record<string, string> = { "0": "\0", a: "\x07", b: "\b", t: "\t", n: "\n", v: "\x0b", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "\\": "\\", "/": "/", N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029" };
        return escapes[escaped] ?? _match;
      });
    }
  }
  if (clean.startsWith("'")) {
    return clean.endsWith("'") ? clean.slice(1, -1).replace(/''/g, "'") : clean.slice(1);
  }
  return clean;
}


function parseDecoratedMappingKey(source: string): { key: string; value: string } | null {
  let rest = source.trimStart();
  let decorated = false;
  while (true) {
    const match = /^(?:&[A-Za-z0-9_-]+|!![^\s]+|!<[^>]+>|!(?![!<])[^\s]+)/.exec(rest);
    if (!match) break;
    const tail = rest.slice(match[0].length);
    if (!/^\s/.test(tail)) return null;
    decorated = true;
    rest = tail.trimStart();
  }
  if (!decorated) return null;
  let key: string;
  let tail: string;
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0];
    let close = -1;
    for (let i = 1; i < rest.length; i++) {
      if (quote === '"' && rest[i] === "\\") { i++; continue; }
      if (quote === "'" && rest[i] === "'" && rest[i + 1] === "'") { i++; continue; }
      if (rest[i] === quote) { close = i; break; }
    }
    if (close < 0) return null;
    key = rest.slice(0, close + 1);
    tail = rest.slice(close + 1).trimStart();
  } else {
    const colon = rest.indexOf(":");
    if (colon < 0) return null;
    key = rest.slice(0, colon).trim();
    tail = rest.slice(colon).trimStart();
  }
  if (!tail.startsWith(":")) return null;
  return { key, value: tail.slice(1).trimStart() };
}

/** Read only GitHub Actions `run` scalars; indentation and quoting are parsed before shell inspection. */
function extractWorkflowRunCommands(source: string): Array<{ script: string; workingDirectory?: string }> {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const commands: Array<{ script: string; workingDirectory?: string; stepIndent: number }> = [];
  let stepIndent = -1;
  let workingDirectory: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*-\s+/.test(lines[i])) {
      const nextStepIndent = indentation(lines[i]);
      if (stepIndent < 0 || nextStepIndent <= stepIndent) workingDirectory = undefined;
      stepIndent = nextStepIndent;
    }
    const pair = yamlPair(lines[i]);
    if (pair?.key === "working-directory" && stepIndent >= 0 && pair.indent >= stepIndent) {
      workingDirectory = decodeYamlScalar(pair.value);
      const priorRun = commands.at(-1);
      if (priorRun?.stepIndent === stepIndent) priorRun.workingDirectory = workingDirectory;
      continue;
    }
    if (pair?.key !== "run") continue;
    const value = withoutYamlComment(pair.value).trim();
    if (/^[|>](?:[+-]?[1-9]?|[1-9][+-]?)?$/.test(value)) {
      const block: string[] = [];
      let blockIndent = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim() && indentation(line) <= pair.indent) break;
        if (line.trim()) {
          if (blockIndent < 0) blockIndent = indentation(line);
          block.push(line.slice(Math.min(blockIndent, indentation(line))));
        } else block.push("");
        i = j;
      }
      commands.push({ script: block.join("\n"), workingDirectory, stepIndent });
    } else commands.push({ script: decodeYamlScalar(value), workingDirectory, stepIndent });
  }
  return commands;
}

function nodeOptionsValueHasLoader(value: string): boolean {
  const trimmed = value.trim();
  if (/^(?:\*[A-Za-z0-9_-]+|&[A-Za-z0-9_-]+|![^\s]+)/.test(trimmed)) return true;
  const decoded = decodeYamlScalar(value);
  if (/\$\{\{|\$[A-Za-z_{]/.test(decoded)) return true;
  const words = shellCommandWords(decoded).flat();
  return words.some((word) => /^(?:-r|--require|--import|--loader|--experimental-loader)(?:=|$)/.test(word));
}

function hasFlowStyleWorkflowRun(source: string): boolean {
  let flowDepth = 0;
  let quote: "'" | '"' | null = null;
  let quoteValue = "";
  let pendingFlowRunKey = false;
  let blockScalarIndent: number | null = null;
  for (const line of source.replace(/\r\n?/g, "\n").split("\n")) {
    if (blockScalarIndent !== null) {
      if (!line.trim() || indentation(line) > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    const pair = yamlPair(line);
    if (pair && /^[|>](?:[+-]?[1-9]?|[1-9][+-]?)$/.test(pair.value)) blockScalarIndent = pair.indent;
    const quoteWasOpenAtLineStart = quote !== null;
    const sequenceItem = line.match(/^\s*-\s+(.+)$/)?.[1];
    const decoratedSequenceKey = sequenceItem ? parseDecoratedMappingKey(sequenceItem) : null;
    if (decoratedSequenceKey && decodeYamlScalar(decoratedSequenceKey.key) === "run") return true;
    if (!quoteWasOpenAtLineStart) {
      if (pendingFlowRunKey && /^\s*:/.test(line)) return true;
      const trailingQuotedKey = [...line.matchAll(/("(?:\\.|[^"\\])*"|'(?:''|[^'])*')\s*$/g)].at(-1)?.[1];
      const endsInRunKey = /^\s*(?:"run"|'run'|run)\s*$/.test(line)
        || /[{,]\s*(?:"run"|'run'|run)\s*$/.test(line)
        || trailingQuotedKey !== undefined && decodeYamlScalar(trailingQuotedKey) === "run";
      const endsInExplicitRunKey = /(?:^|[{,]|-\s*)\s*\?\s*("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|run)\s*$/.test(line)
        && (() => {
          const key = line.match(/(?:^|[{,]|-\s*)\s*\?\s*("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|run)\s*$/)?.[1];
          return key !== undefined && decodeYamlScalar(key) === "run";
        })();
      pendingFlowRunKey = endsInRunKey && (flowDepth > 0 || /[{,]/.test(line)) || endsInExplicitRunKey;
      const explicitDecoratedRunKey = line.match(/(?:^|[{,]|-\s+)\s*\?\s+(.+)$/)?.[1];
      if (explicitDecoratedRunKey) {
        const hasColon = /\s:/.test(explicitDecoratedRunKey) || /^(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^:\s][^:]*)\s*:/.test(explicitDecoratedRunKey);
        const parsedExplicit = parseDecoratedMappingKey(hasColon ? explicitDecoratedRunKey : `${explicitDecoratedRunKey}:`);
        const plainExplicitKey = explicitDecoratedRunKey.match(/^("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^:\s][^:]*)\s*(?::|$)/)?.[1];
        const explicitKey = parsedExplicit?.key ?? plainExplicitKey;
        if (explicitKey && decodeYamlScalar(explicitKey) === "run") {
          if (hasColon) return true;
          pendingFlowRunKey = true;
        }
      }
      for (const delimiter of line.matchAll(/[,{]/g)) {
        const decoratedFlowRunKey = parseDecoratedMappingKey(line.slice(delimiter.index! + 1));
        if (decoratedFlowRunKey && decodeYamlScalar(decoratedFlowRunKey.key) === "run") return true;
      }
      const quotedKeys = line.matchAll(/(?:^|[,{]\s*|\s+)("(?:\\.|[^"\\])*"|'(?:''|[^'])*')\s*:/g);
      if ([...quotedKeys].some((match) => decodeYamlScalar(match[1]) === "run")) return true;
      if (/(?:\{|,)\s*(?:"run"|'run'|run)\s*:/.test(line)
        || flowDepth > 0 && /^\s*(?:"run"|'run'|run)\s*:/.test(line)) return true;
    }
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (quote === "'") {
        if (char === "'" && line[i + 1] === "'") { quoteValue += "''"; i++; }
        else if (char === "'") {
          if (/^\s*:/.test(line.slice(i + 1)) && decodeYamlScalar(`'${quoteValue}'`) === "run") return true;
          quote = null;
        } else quoteValue += char;
        continue;
      }
      if (quote === '"') {
        if (char === "\\") { quoteValue += char + (line[i + 1] ?? ""); i++; }
        else if (char === '"') {
          if (/^\s*:/.test(line.slice(i + 1)) && decodeYamlScalar(`"${quoteValue}"`) === "run") return true;
          quote = null;
        } else quoteValue += char;
        continue;
      }
      if (char === "#") break;
      if (char === "'" || char === '"') { quote = char; quoteValue = ""; }
      else if (char === "{" || char === "[") flowDepth++;
      else if (char === "}" || char === "]") flowDepth = Math.max(0, flowDepth - 1);
    }
  }
  return false;
}

function hasWorkflowNodePreload(source: string): boolean {
  if (extractWorkflowRunCommands(source).some(({ script }) => /\bNODE_OPTIONS\s*=/.test(script))) return true;
  const multilineFlow = source.match(/\{[^}]*\bNODE_OPTIONS\b[^}]*\}/s)?.[0];
  if (multilineFlow?.includes("\n")) {
    const optionsValue = multilineFlow.match(/(?:"NODE_OPTIONS"|'NODE_OPTIONS'|NODE_OPTIONS)\s*:\s*([^,}]+)/s)?.[1];
    if (optionsValue && (/^\s*\*[A-Za-z0-9_-]+\s*$/.test(optionsValue) || nodeOptionsValueHasLoader(optionsValue))) return true;
  }
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let pendingExplicitOptionsKey = false;
  for (let i = 0; i < lines.length; i++) {
    if (pendingExplicitOptionsKey) {
      const value = lines[i].match(/^\s*:\s*(.*)$/)?.[1];
      if (value !== undefined && nodeOptionsValueHasLoader(value)) return true;
      pendingExplicitOptionsKey = false;
    }
    const explicitBlockKey = lines[i].match(/^\s*(?:-\s+)?\?\s*("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^:\s][^:]*)\s*$/);
    if (explicitBlockKey && decodeYamlScalar(explicitBlockKey[1]) === "NODE_OPTIONS") pendingExplicitOptionsKey = true;
    const explicitDecoratedBlock = lines[i].match(/^\s*(?:-\s+)?\?\s+(.+)$/)?.[1];
    if (explicitDecoratedBlock) {
      const hasColon = /\s:/.test(explicitDecoratedBlock);
      const parsed = parseDecoratedMappingKey(hasColon ? explicitDecoratedBlock : `${explicitDecoratedBlock}:`);
      if (parsed && decodeYamlScalar(parsed.key) === "NODE_OPTIONS") {
        if (hasColon && nodeOptionsValueHasLoader(parsed.value)) return true;
        if (!hasColon) pendingExplicitOptionsKey = true;
      }
    }
    for (const delimiter of lines[i].matchAll(/[,{]/g)) {
      const explicitStart = lines[i].slice(delimiter.index! + 1).match(/^\s*\?\s+(.+)$/)?.[1];
      if (!explicitStart) continue;
      const parsed = parseDecoratedMappingKey(explicitStart);
      if (parsed && decodeYamlScalar(parsed.key) === "NODE_OPTIONS" && nodeOptionsValueHasLoader(parsed.value)) return true;
    }
    const explicitFlowKey = lines[i].match(/[,{]\s*\?\s*("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^:\s][^:]*)\s*:\s*([^,}]+)/);
    if (explicitFlowKey && decodeYamlScalar(explicitFlowKey[1]) === "NODE_OPTIONS" && nodeOptionsValueHasLoader(explicitFlowKey[2])) return true;
    const decoratedOptionsKeys: Array<{ key: string; value: string }> = [];
    const sequenceOptionsItem = lines[i].match(/^\s*-\s+(.+)$/)?.[1];
    const sequenceOptionsKey = sequenceOptionsItem ? parseDecoratedMappingKey(sequenceOptionsItem) : null;
    if (sequenceOptionsKey) decoratedOptionsKeys.push(sequenceOptionsKey);
    const blockOptionsKey = parseDecoratedMappingKey(lines[i]);
    if (blockOptionsKey) decoratedOptionsKeys.push(blockOptionsKey);
    for (const delimiter of lines[i].matchAll(/[,{]/g)) {
      const flowOptionsKey = parseDecoratedMappingKey(lines[i].slice(delimiter.index! + 1));
      if (flowOptionsKey) decoratedOptionsKeys.push(flowOptionsKey);
    }
    for (const decoratedOptionsKey of decoratedOptionsKeys) {
      if (decodeYamlScalar(decoratedOptionsKey.key) !== "NODE_OPTIONS") continue;
      let value = decoratedOptionsKey.value;
      if (/^\*[A-Za-z0-9_-]+$/.test(value.trim())) return true;
      if (/^[|>]/.test(value)) {
        const block: string[] = [];
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].trim() && indentation(lines[j]) <= indentation(lines[i])) break;
          if (lines[j].trim()) block.push(lines[j].trim());
          i = j;
        }
        value = block.join(" ");
      }
      if (nodeOptionsValueHasLoader(value)) return true;
    }
    if (/(?:^|[,{])\s*\*[A-Za-z0-9_-]+\s*:/.test(lines[i])) return true;
    const flowPairs = lines[i].matchAll(/[,{]\s*("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[A-Za-z_][A-Za-z0-9_-]*)\s*:\s*([^,}]+)/g);
    for (const flowPair of flowPairs) {
      if (decodeYamlScalar(flowPair[1]) === "NODE_OPTIONS" && nodeOptionsValueHasLoader(flowPair[2])) return true;
    }
    const pair = yamlPair(lines[i]);
    if (pair?.key.startsWith("*")) return true;
    if (!pair || decodeYamlScalar(pair.key) !== "NODE_OPTIONS") continue;
    let value = pair.value;
    if (/^\*[A-Za-z0-9_-]+$/.test(value.trim())) return true;
    if (/^[|>]/.test(value)) {
      const block: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() && indentation(lines[j]) <= pair.indent) break;
        if (lines[j].trim()) block.push(lines[j].trim());
        i = j;
      }
      value = block.join(" ");
    }
    if (nodeOptionsValueHasLoader(value)) return true;
  }
  return false;
}

function shellCommandWords(source: string, depth = 0): string[][] {
  const nested: string[][] = [];
  if (depth < 8) {
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < source.length; i++) {
      const char = source[i];
      if (char === "\\" && quote !== "'" && i + 1 < source.length) { i++; continue; }
      if (quote === "'") { if (char === "'") quote = null; continue; }
      if (quote === '"' && char === '"') { quote = null; continue; }
      if (char === "'" && quote === null) { quote = "'"; continue; }
      if (char === '"' && quote === null) { quote = '"'; continue; }
      if (char === "`") {
        let end = i + 1;
        while (end < source.length && (source[end] !== "`" || source[end - 1] === "\\")) end++;
        if (end < source.length) nested.push(...shellCommandWords(source.slice(i + 1, end), depth + 1));
        i = end;
        continue;
      }
      if (char === "$" && source[i + 1] === "(") {
        let level = 1;
        let innerQuote: "'" | '"' | null = null;
        let end = i + 2;
        for (; end < source.length && level > 0; end++) {
          const current = source[end];
          if (current === "\\" && innerQuote !== "'" && end + 1 < source.length) { end++; continue; }
          if (innerQuote === "'") { if (current === "'") innerQuote = null; continue; }
          if (innerQuote === '"') { if (current === '"') innerQuote = null; continue; }
          if (current === "'") innerQuote = "'";
          else if (current === '"') innerQuote = '"';
          else if (current === "(") level++;
          else if (current === ")") level--;
        }
        if (level === 0) nested.push(...shellCommandWords(source.slice(i + 2, end - 1), depth + 1));
        i = end - 1;
      }
    }
  }
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let quote: "'" | '"' | "`" | null = null;
  let started = false;
  const finishWord = () => {
    if (started) words.push(word);
    word = "";
    started = false;
  };
  const finishCommand = () => {
    finishWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (char === "\\" && quote !== "'") {
        if (i + 1 < source.length) word += source[++i];
      } else if (char === quote) quote = null;
      else word += char;
      started = true;
      continue;
    }
    if (char === "#" && !started) {
      while (i + 1 < source.length && source[i + 1] !== "\n") i++;
      finishCommand();
      continue;
    }
    if (char === "'" || char === '"' || char === "`") { quote = char; started = true; continue; }
    if (char === "\\" && i + 1 < source.length) { word += source[++i]; started = true; continue; }
    if (/\s/.test(char)) { finishWord(); if (char === "\n") finishCommand(); continue; }
    if (char === ";" || char === "|" || char === "&") { finishCommand(); while (source[i + 1] === char) i++; continue; }
    word += char;
    started = true;
  }
  finishCommand();
  return [...commands, ...nested];
}

const SHELLS = new Set(["bash", "sh", "dash", "zsh", "ksh", "ash"]);
const SHELL_FLAGS_WITH_VALUES = new Set(["-o", "-O", "--rcfile", "--init-file"]);
const SHELL_LONG_FLAGS = new Set(["--login", "--noprofile", "--norc", "--posix", "--restricted", "--verbose", "--version", "--help"]);
const SHELL_SHORT_FLAGS = new Set("eEfhimnprstuvxBCPT".split(""));
const NODE_VALUE_FLAGS = new Set([
  "--conditions", "--cpu-prof-dir", "--diagnostic-dir", "--disable", "--disable-proto",
  "--disable-warning", "--env-file",
  "--experimental-loader", "--experimental-policy", "--import", "--inspect-port",
  "--loader", "--max-http-header-size", "--openssl-config", "--redirect-warnings",
  "--require", "--secure-heap", "--test-name-pattern", "--test-reporter",
  "--title", "--trace-event-categories", "--trace-event-file-pattern", "--v8-pool-size",
  "--unhandled-rejections", "--input-type",
]);
const NODE_BOOLEAN_FLAGS = new Set([
  "--abort-on-uncaught-exception", "--completion-bash", "--enable-source-maps", "--experimental-strip-types",
  "--force-fips", "--frozen-intrinsics", "--help", "--no-warnings", "--openssl-legacy-provider",
  "--pending-deprecation", "--preserve-symlinks", "--preserve-symlinks-main", "--prof",
  "--report-compact", "--report-on-fatalerror", "--report-on-signal", "--report-uncaught-exception",
  "--throw-deprecation", "--trace-deprecation", "--trace-uncaught", "--trace-warnings",
  "--use-bundled-ca", "--use-openssl-ca", "--version", "--watch",
  "--watch-preserve-output", "--zero-fill-buffers", "--test", "--experimental-test-coverage",
]);

function nodeScriptArgument(words: string[], index: number): string | undefined | null {
  for (let i = index + 1; i < words.length; i++) {
    const arg = words[i];
    if (arg === "--") return words[i + 1];
    if (!arg.startsWith("-")) return arg;
    if (arg === "-e" || arg === "-p") return null;
    if (arg === "-r") { i++; if (i >= words.length) return null; continue; }
    if (arg.startsWith("--")) {
      const option = arg.split("=", 1)[0];
      if (arg.includes("=")) continue;
      if (NODE_VALUE_FLAGS.has(option)) { i++; if (i >= words.length) return null; continue; }
      if (NODE_BOOLEAN_FLAGS.has(option)) continue;
      return null;
    }
    return null;
  }
  return undefined;
}

function insideRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function scanShellScript(
  scriptPath: string,
  root: string,
  workingDirectory: string | undefined,
  visited: Set<string>,
  depth: number,
): boolean {
  if (depth >= 8) return true;
  if (!scriptPath || /[$`*?{}]/.test(scriptPath)) return true;
  const cwd = path.resolve(root, workingDirectory ?? ".");
  const target = path.resolve(cwd, scriptPath);
  if (!insideRoot(root, target)) return true;
  if (visited.has(target)) return true;
  let source: string;
  let realTarget: string;
  try {
    if (!fs.statSync(target).isFile()) return true;
    realTarget = fs.realpathSync(target);
    if (!insideRoot(fs.realpathSync(root), realTarget)) return true;
    source = fs.readFileSync(realTarget, "utf8");
  } catch {
    return true;
  }
  const next = new Set(visited);
  next.add(realTarget);
  return shellCommandWords(source).some((command) => isNexusInvocation(command, workingDirectory, root, next, depth + 1));
}

function shellWrapperContainsNexus(
  words: string[],
  index: number,
  workingDirectory: string | undefined,
  root: string,
  visited: Set<string>,
  depth: number,
): boolean {
  const executable = path.basename(words[index] ?? "").toLowerCase();
  if (!SHELLS.has(executable)) return false;
  if (depth >= 8) return true;
  const args = words.slice(index + 1);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--command") {
      const source = args[i + 1];
      return source === undefined || shellCommandWords(source).some((command) => isNexusInvocation(command, workingDirectory, root, visited, depth + 1));
    }
    if (arg === "--") return args[i + 1] === undefined || scanShellScript(args[i + 1], root, workingDirectory, visited, depth + 1);
    if (arg.startsWith("--")) {
      if (SHELL_FLAGS_WITH_VALUES.has(arg)) i++;
      else if (!SHELL_LONG_FLAGS.has(arg)) return true;
      else continue;
      continue;
    }
    if (/^-[^-]+$/.test(arg)) {
      if (arg.slice(1).includes("c")) {
        const source = args[i + 1];
        return source === undefined || shellCommandWords(source).some((command) => isNexusInvocation(command, workingDirectory, root, visited, depth + 1));
      }
      if (SHELL_FLAGS_WITH_VALUES.has(arg)) { i++; continue; }
      const flags = arg.slice(1).split("");
      const valueFlag = flags.findIndex((flag) => flag === "o" || flag === "O");
      if (valueFlag >= 0 && flags.slice(0, valueFlag).every((flag) => SHELL_SHORT_FLAGS.has(flag))) { i++; continue; }
      if (flags.every((flag) => SHELL_SHORT_FLAGS.has(flag))) continue;
      return true;
    }
    return scanShellScript(arg, root, workingDirectory, visited, depth + 1);
  }
  // Interactive/stdin or dynamically supplied shell source is outside the static scan boundary.
  return true;
}

function isNexusInvocation(
  words: string[],
  workingDirectory?: string,
  root = process.cwd(),
  visited = new Set<string>(),
  depth = 0,
): boolean {
  let index = 0;
  while (index < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]) || ["if", "then", "elif", "while", "until", "!"].includes(words[index]))) index++;
  while (["env", "command", "exec", "sudo"].includes(words[index])) index++;
  const executable = words[index] ?? "";
  if (/(?:^|\/)nexus(?:\.exe)?$/.test(executable) || /(?:^|\/)cli\/bin\/nexus\.js$/.test(executable)
    || /^\$(?:NEXUS(?:_[A-Z0-9]+)?|\{NEXUS(?:_[A-Z0-9]+)?(?::[^}]*)?\})/.test(executable)) return true;
  if (/[$`]/.test(executable)) return true;
  if (executable === "pnpm" && ((words[index + 1] === "exec" && words[index + 2] === "nexus")
    || (words[index + 1] === "dlx" && words[index + 2] === "nexus"))) return true;
  if (executable === "yarn" && ((words[index + 1] === "run" && words[index + 2] === "nexus")
    || (words[index + 1] === "dlx" && words[index + 2] === "nexus"))) return true;
  if (["npx", "bunx", "pnpm", "yarn"].includes(executable)) {
    let packageIndex = index + 1;
    while (packageIndex < words.length && words[packageIndex].startsWith("-")) {
      const option = words[packageIndex++];
      if (["--package", "-p"].includes(option)) packageIndex++;
    }
    if (words[packageIndex] === "nexus") return true;
  }
  if (executable === "npm") {
    let subcommandIndex = index + 1;
    while (subcommandIndex < words.length && words[subcommandIndex].startsWith("-")) {
      const option = words[subcommandIndex++];
      if (["--prefix", "--userconfig", "--cache", "--loglevel", "--registry", "--workspace", "-w", "--script-shell"].includes(option)) subcommandIndex++;
    }
    if (words[subcommandIndex] === "start"
      && (workingDirectory === "cli" || workingDirectory === "./cli")) return true;
    if (!["exec", "x"].includes(words[subcommandIndex] ?? "")) return false;
    let packageIndex = subcommandIndex + 1;
    while (packageIndex < words.length && words[packageIndex].startsWith("-")) {
      if (words[packageIndex] === "--") { packageIndex++; break; }
      const option = words[packageIndex++];
      if (["--package", "--workspace", "--prefix", "-p", "-w"].includes(option)) packageIndex++;
    }
    if (words[packageIndex] === "nexus") return true;
  }
  const nodeScript = executable === "node" ? nodeScriptArgument(words, index) : undefined;
  if (nodeScript === null) return true;
  if (executable === "node" && /(?:^|\/)cli\/(?:src\/index\.ts|bin\/nexus\.js)$/.test(nodeScript ?? "")) return true;
  if (executable === "node" && nodeScript === "dist/index.js"
    && (workingDirectory === "cli" || workingDirectory === "./cli")) return true;
  if (executable === "eval") return true;
  if (executable === "source" || executable === ".") {
    return words[index + 1] === undefined || scanShellScript(words[index + 1], root, workingDirectory, visited, depth + 1);
  }
  if (path.basename(executable).toLowerCase() === "busybox" && SHELLS.has(path.basename(words[index + 1] ?? "").toLowerCase())) {
    return shellWrapperContainsNexus(words, index + 1, workingDirectory, root, visited, depth);
  }
  return shellWrapperContainsNexus(words, index, workingDirectory, root, visited, depth)
    || /\.sh$/i.test(executable) && scanShellScript(executable, root, workingDirectory, visited, depth + 1);
}

function workflowFiles(root: string): string[] {
  const base = path.join(root, ".github", "workflows");
  if (!fs.existsSync(base)) return [];
  const found: string[] = [];
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) found.push(absolute);
    }
  };
  visit(base);
  return found;
}

function actionFiles(root: string): string[] {
  const found: string[] = [];
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile() && /^(?:action\.yml|action\.yaml)$/i.test(entry.name)) found.push(absolute);
    }
  };
  visit(root);
  return found;
}

export function findWorkflowCandidates(root: string): string[] {
  return [...new Set([...workflowFiles(root), ...actionFiles(root)])]
    .filter((file) => {
      const source = fs.readFileSync(file, "utf8");
      return hasFlowStyleWorkflowRun(source) || hasWorkflowNodePreload(source) || extractWorkflowRunCommands(source)
        .some(({ script, workingDirectory }) => shellCommandWords(script).some((words) => isNexusInvocation(words, workingDirectory, root)));
    })
    .map((file) => path.relative(root, file).split(path.sep).join("/"))
    .sort();
}

export function assertWorkflowCandidatesInventoried(root: string, inventoriedPaths: readonly string[]): void {
  const unreviewedFlowRuns = [...new Set([...workflowFiles(root), ...actionFiles(root)])]
    .filter((file) => hasFlowStyleWorkflowRun(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(root, file).split(path.sep).join("/"))
    .sort();
  if (unreviewedFlowRuns.length) throw new Error(`unreviewed flow-style workflow run(s): ${unreviewedFlowRuns.join(", ")}`);
  const unreviewedLoaders = [...new Set([...workflowFiles(root), ...actionFiles(root)])]
    .filter((file) => hasWorkflowNodePreload(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(root, file).split(path.sep).join("/"))
    .sort();
  if (unreviewedLoaders.length) throw new Error(`unreviewed workflow NODE_OPTIONS loader(s): ${unreviewedLoaders.join(", ")}`);
  const allowed = new Set(inventoriedPaths);
  const unknown = findWorkflowCandidates(root).filter((file) => !allowed.has(file));
  if (unknown.length) throw new Error(`unlisted Nexus workflow candidate(s): ${unknown.join(", ")}`);
}

/** Derive the 13 component records from the authoritative SDK.md §16.1 table. */
export function parseSdkInventorySpec(markdown: string): Array<{ id: number; name: string; classification: string; source_paths: string[] }> {
  const rows: Array<{ id: number; name: string; classification: string; source_paths: string[] }> = [];
  const sectionStart = markdown.search(/^### 16\.1\b.*$/m);
  if (sectionStart < 0) throw new Error("SDK.md is missing §16.1 inventory table");
  const afterHeading = markdown.slice(sectionStart);
  const nextSection = afterHeading.search(/^### 16\.2\b.*$/m);
  const section = nextSection < 0 ? afterHeading : afterHeading.slice(0, nextSection);
  const rootFor = (file: string) => {
    if (file.startsWith("cli/src/")) return "cli/src/";
    if (file.startsWith("core/src/")) return file.slice(0, file.lastIndexOf("/") + 1);
    if (file.startsWith("action/")) return "action/";
    if (file.startsWith("examples/")) return file.slice(0, file.lastIndexOf("/") + 1);
    return "";
  };
  for (const line of section.split(/\r?\n/)) {
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells.length < 8 || !/^\d+$/.test(cells[1] ?? "")) continue;
    const id = Number(cells[1]);
    const componentCell = cells[2] ?? "";
    const plainName = componentCell.replace(/\([^)]*\)/g, "").replace(/`/g, "").replace(/\s+/g, " ").trim();
    const sourcePaths = [...componentCell.matchAll(/`([^`]+)`/g)]
      .map(([, value]) => value)
      .filter((value) => /\.(?:ts|tsx|rs|mjs|js|yml|yaml)$/.test(value));
    const fullPath = sourcePaths.find((value) => value.includes("/")) ?? "";
    const root = rootFor(fullPath);
    const resolved = sourcePaths.map((value) => /^(?:cli\/src|core\/src|action|examples)\//.test(value) ? value : `${root}${value}`);
    const policyCell = cells[4] ?? "";
    const classification = /\bNot determined\b/i.test(policyCell) ? "undetermined"
      : /\bIndirect\b/i.test(policyCell) ? "indirect"
        : /\bPartly\b/i.test(policyCell) ? "partial"
          : /\bYes\b/i.test(policyCell) ? "bypass" : "contract";
    rows.push({ id, name: plainName, classification, source_paths: resolved });
  }
  return rows;
}
