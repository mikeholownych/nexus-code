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
function extractWorkflowRunCommands(source: string): string[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const commands: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const pair = yamlPair(lines[i]);
    if (pair?.key !== "run") continue;
    const value = withoutYamlComment(pair.value).trim();
    if (/^[|>](?:[+-]?[1-9]|[1-9][+-]?)?$/.test(value)) {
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
      commands.push(block.join("\n"));
    } else commands.push(decodeYamlScalar(value));
  }
  return commands;
}

function shellCommandWords(source: string): string[][] {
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
  return commands;
}

function isNexusInvocation(words: string[]): boolean {
  let index = 0;
  while (index < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]) || ["if", "then", "elif", "while", "until", "!"].includes(words[index]))) index++;
  while (["env", "command", "exec", "sudo"].includes(words[index])) index++;
  const executable = words[index] ?? "";
  if (/(?:^|\/)nexus(?:\.exe)?$/.test(executable) || /^\$(?:NEXUS(?:_[A-Z0-9]+)?|\{NEXUS(?:_[A-Z0-9]+)?(?::[^}]*)?\})/.test(executable)) return true;
  if (["npx", "bunx", "pnpm", "yarn"].includes(executable) && words[index + 1] === "nexus") return true;
  return executable === "node" && /(?:^|\/)cli\/src\/index\.ts$/.test(words[index + 1] ?? "");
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
      else if (entry.isFile() && entry.name === "action.yml") found.push(absolute);
    }
  };
  visit(root);
  return found;
}

export function findWorkflowCandidates(root: string): string[] {
  return [...new Set([...workflowFiles(root), ...actionFiles(root)])]
    .filter((file) => extractWorkflowRunCommands(fs.readFileSync(file, "utf8")).some((script) => shellCommandWords(script).some(isNexusInvocation)))
    .map((file) => path.relative(root, file).split(path.sep).join("/"))
    .sort();
}

export function assertWorkflowCandidatesInventoried(root: string, inventoriedPaths: readonly string[]): void {
  const allowed = new Set(inventoriedPaths);
  const unknown = findWorkflowCandidates(root).filter((file) => !allowed.has(file));
  if (unknown.length) throw new Error(`unlisted Nexus workflow candidate(s): ${unknown.join(", ")}`);
}
