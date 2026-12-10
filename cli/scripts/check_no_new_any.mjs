// Reject newly introduced explicit TypeScript `any` nodes in changed CLI source files.
// The baseline is the merge base of the current change, so legacy uses do not create debt.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { optionValue } from "./script_args.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function git(args, options = {}) {
  const result = spawnSync("git", args, { cwd: root, encoding: options.encoding ?? "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || "").trim()}`);
  return result.stdout;
}

function explicitAnyNodes(source, file = "candidate.ts") {
  const plugins = ["typescript", "decorators-legacy"];
  if (file.endsWith(".tsx")) plugins.push("jsx");
  const ast = parse(source, { sourceType: "unambiguous", plugins });
  const nodes = [];
  const visit = (node, parent = null) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent);
      return;
    }
    if (typeof node.type !== "string") return;
    if (node.type === "TSAnyKeyword") nodes.push({ ...node, parent });
    for (const [key, value] of Object.entries(node)) {
      if (key !== "loc" && key !== "start" && key !== "end" && key !== "extra" && key !== "comments" && key !== "tokens") visit(value, node);
    }
  };
  visit(ast);
  return { nodes };
}

// Node-kind ancestry ignores identifier spelling while distinguishing type annotations,
// assertions, generic arguments, and other syntactic contexts.
function contextSignature(node) {
  const kinds = [];
  for (let current = node; current; current = current.parent) kinds.push(current.type);
  return kinds.join("/");
}

export function findIntroducedExplicitAny(baseSource, headSource, addedLineNumbers, file = "candidate.ts") {
  const base = explicitAnyNodes(baseSource, file);
  const head = explicitAnyNodes(headSource, file);
  const remaining = new Map();
  for (const node of base.nodes) {
    const key = contextSignature(node);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const introduced = [];
  for (const node of head.nodes) {
    const key = contextSignature(node);
    const count = remaining.get(key) ?? 0;
    if (count > 0) {
      remaining.set(key, count - 1);
      continue;
    }
    const line = node.loc.start.line;
    if (addedLineNumbers.has(line)) introduced.push({ file, line });
  }
  return introduced;
}

function parseAddedLines(diff) {
  const added = new Set();
  let lineNumber = 0;
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      lineNumber = Number(hunk[1]);
      inHunk = true;
    } else if (inHunk && line.startsWith("+")) {
      added.add(lineNumber++);
    } else if (inHunk && line.startsWith(" ")) {
      lineNumber += 1;
    }
  }
  return added;
}

export function checkChangedFiles(base) {
  const files = git(["diff", "--name-only", "--diff-filter=ACMRTUXB", "-z", `${base}...HEAD`], { encoding: "buffer" })
    .toString("utf8").split("\0").filter((file) => /^cli\/src\/.*\.(?:[cm]?tsx?)$/.test(file) && !file.endsWith(".d.ts"));
  const findings = [];
  for (const file of files) {
    const headPath = path.join(root, file);
    const headSource = fs.readFileSync(headPath, "utf8");
    let baseSource = "";
    const prior = spawnSync("git", ["show", `${base}:${file}`], { cwd: root, encoding: "utf8" });
    if (prior.status === 0) baseSource = prior.stdout;
    const diff = git(["diff", "--unified=0", `${base}...HEAD`, "--", file]);
    findings.push(...findIntroducedExplicitAny(baseSource, headSource, parseAddedLines(diff), file));
  }
  return findings;
}

const base = optionValue(process.argv, "base", process.env.NEXUS_CHANGED_BASE ?? "");
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (!base) {
    console.error("Cannot check new explicit any: provide --base or NEXUS_CHANGED_BASE.");
    process.exit(2);
  }
  const findings = checkChangedFiles(base);
  if (findings.length) {
    for (const finding of findings) console.error(`${finding.file}:${finding.line}: new explicit any is not allowed`);
    process.exit(1);
  }
  console.log("No new explicit TypeScript any found in changed CLI source files.");
}
