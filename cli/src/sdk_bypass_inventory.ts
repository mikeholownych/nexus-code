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
    try { return JSON.parse(clean); } catch { return clean.slice(1, clean.endsWith('"') ? -1 : undefined); }
  }
  if (clean.startsWith("'")) {
    return clean.endsWith("'") ? clean.slice(1, -1).replace(/''/g, "'") : clean.slice(1);
  }
  return clean;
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

function isNexusInvocation(words: string[], workingDirectory?: string): boolean {
  let index = 0;
  while (index < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]) || ["if", "then", "elif", "while", "until", "!"].includes(words[index]))) index++;
  while (["env", "command", "exec", "sudo"].includes(words[index])) index++;
  const executable = words[index] ?? "";
  if (/(?:^|\/)nexus(?:\.exe)?$/.test(executable) || /(?:^|\/)cli\/bin\/nexus\.js$/.test(executable)
    || /^\$(?:NEXUS(?:_[A-Z0-9]+)?|\{NEXUS(?:_[A-Z0-9]+)?(?::[^}]*)?\})/.test(executable)) return true;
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
  if (executable === "node" && /(?:^|\/)cli\/(?:src\/index\.ts|bin\/nexus\.js)$/.test(words[index + 1] ?? "")) return true;
  return executable === "node" && words[index + 1] === "dist/index.js"
    && (workingDirectory === "cli" || workingDirectory === "./cli");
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
    .filter((file) => extractWorkflowRunCommands(fs.readFileSync(file, "utf8"))
      .some(({ script, workingDirectory }) => shellCommandWords(script).some((words) => isNexusInvocation(words, workingDirectory))))
    .map((file) => path.relative(root, file).split(path.sep).join("/"))
    .sort();
}

export function assertWorkflowCandidatesInventoried(root: string, inventoriedPaths: readonly string[]): void {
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
