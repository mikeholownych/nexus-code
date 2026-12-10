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
  const functionOwners = [];
  const visit = (node, parent = null) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent);
      return;
    }
    if (typeof node.type !== "string") return;
    node.parent = parent;
    if (node.type === "TSAnyKeyword") nodes.push(node);
    if (FUNCTION_NODE_TYPES.has(node.type)) functionOwners.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (key !== "parent" && key !== "loc" && key !== "start" && key !== "end" && key !== "extra" && key !== "comments" && key !== "tokens") visit(value, node);
    }
  };
  visit(ast);
  return { nodes, functionOwners };
}

const FUNCTION_NODE_TYPES = new Set([
  "FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod",
  "ClassMethod", "ClassPrivateMethod", "TSDeclareFunction", "TSDeclareMethod", "TSFunctionType",
  "TSConstructorType", "TSCallSignatureDeclaration", "TSConstructSignatureDeclaration", "TSMethodSignature",
]);
const NAMED_OWNER_TYPES = new Set([
  "TSTypeAliasDeclaration", "TSInterfaceDeclaration", "ClassDeclaration", "ClassExpression",
  "TSEnumDeclaration", "TSModuleDeclaration", "VariableDeclarator",
]);

function syntaxShape(node) {
  if (Array.isArray(node)) return node.map(syntaxShape);
  if (!node || typeof node !== "object" || typeof node.type !== "string") return null;
  if (node.type === "Identifier") return "Identifier";
  const fields = Object.entries(node)
    .filter(([key]) => !["parent", "loc", "start", "end", "extra", "comments", "tokens"].includes(key))
    .map(([key, value]) => [key, syntaxShape(value)])
    .filter(([, value]) => value !== null);
  return [node.type, fields];
}

function functionName(owner) {
  if (owner.id?.type === "Identifier") return owner.id.name;
  if (owner.parent?.type === "VariableDeclarator" && owner.parent.init === owner && owner.parent.id?.type === "Identifier") return owner.parent.id.name;
  if (owner.key?.type === "Identifier" || owner.key?.type === "StringLiteral") return owner.key.name ?? owner.key.value;
  return null;
}

function matchFunctionOwners(baseOwners, headOwners) {
  const baseKeys = new Map();
  const headKeys = new Map();
  const usedBase = new Set();
  const usedHead = new Set();

  const baseNames = new Map();
  const headNames = new Map();
  for (const owner of baseOwners) {
    const name = functionName(owner);
    if (name !== null) baseNames.set(name, [...(baseNames.get(name) ?? []), owner]);
  }
  for (const owner of headOwners) {
    const name = functionName(owner);
    if (name !== null) headNames.set(name, [...(headNames.get(name) ?? []), owner]);
  }
  for (const [name, oldOwners] of baseNames) {
    const newOwners = headNames.get(name);
    if (!newOwners) continue;
    for (let i = 0; i < Math.min(oldOwners.length, newOwners.length); i++) {
      const key = `named:${name}:${i}`;
      baseKeys.set(oldOwners[i], key);
      headKeys.set(newOwners[i], key);
      usedBase.add(oldOwners[i]);
      usedHead.add(newOwners[i]);
    }
  }

  const groupByShape = (owners, used) => {
    const groups = new Map();
    for (const owner of owners) {
      if (used.has(owner)) continue;
      const shape = JSON.stringify(syntaxShape(owner));
      groups.set(shape, [...(groups.get(shape) ?? []), owner]);
    }
    return groups;
  };
  const oldShapes = groupByShape(baseOwners, usedBase);
  const newShapes = groupByShape(headOwners, usedHead);
  for (const [shape, oldOwners] of oldShapes) {
    const newOwners = newShapes.get(shape);
    if (oldOwners.length !== 1 || newOwners?.length !== 1) continue;
    const key = `renamed:${shape}`;
    baseKeys.set(oldOwners[0], key);
    headKeys.set(newOwners[0], key);
    usedBase.add(oldOwners[0]);
    usedHead.add(newOwners[0]);
  }

  baseOwners.forEach((owner, index) => { if (!baseKeys.has(owner)) baseKeys.set(owner, `base-only:${index}`); });
  headOwners.forEach((owner, index) => { if (!headKeys.has(owner)) headKeys.set(owner, `head-only:${index}`); });
  return { baseKeys, headKeys };
}

// Node-kind ancestry and AST slot position distinguish TS contexts. The nearest function's
// identity distinguishes separate functions, including same-shaped functions, while unique
// identifier-only renames retain their baseline match.
function slotPath(owner, node) {
  const slots = [];
  const stableSlots = [];
  for (let child = node; child !== owner;) {
    const parent = child.parent;
    if (!parent) return "";
    let slot = null;
    for (const [key, value] of Object.entries(parent)) {
      if (key === "parent" || key === "loc" || key === "start" || key === "end" || key === "extra" || key === "comments" || key === "tokens") continue;
      if (value === child) {
        slot = key;
        break;
      }
      if (Array.isArray(value)) {
        const index = value.indexOf(child);
        if (index !== -1) {
          slot = `${key}[${index}]`;
          break;
        }
      }
    }
    if (slot === null) return "";
    slots.push(slot);
    stableSlots.push(slot.replace(/\[\d+\]$/, ""));
    child = parent;
  }
  return { exact: slots.reverse().join("/"), stable: stableSlots.reverse().join("/") };
}

function declaredName(node) {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "AssignmentPattern") return declaredName(node.left);
  if (node?.type === "RestElement") return declaredName(node.argument);
  if (node?.type === "TSParameterProperty") return declaredName(node.parameter);
  return null;
}

function slotOwnerIdentity(node, scopeOwner) {
  const owners = [];
  for (let current = node; current !== scopeOwner; current = current.parent) {
    const parent = current.parent;
    if (!parent) return null;
    if (["TSPropertySignature", "ClassProperty", "ClassPrivateProperty", "ObjectProperty"].includes(current.type)) {
      const key = current.key?.type === "Identifier" ? current.key.name : current.key?.value;
      if (typeof key === "string") owners.push(`${current.type}:${key}`);
    }
    if (current.type === "TSTypeParameter" && typeof current.name === "string") owners.push(`TSTypeParameter:${current.name}`);
    if (NAMED_OWNER_TYPES.has(parent.type) && parent.id?.type === "Identifier" && parent.id === current) {
      owners.push(`${parent.type}:${parent.id.name}`);
    }
    if (parent.type === "TSTypeParameter" && parent.name === current && current.type === "Identifier") {
      owners.push(`TSTypeParameter:${current.name}`);
    }
    if (["TSPropertySignature", "ClassProperty", "ClassPrivateProperty", "ObjectProperty"].includes(parent.type) && parent.key === current) {
      const key = current.type === "Identifier" ? current.name : current.value;
      if (typeof key === "string") owners.push(`${parent.type}:${key}`);
    }
    if (parent === scopeOwner && FUNCTION_NODE_TYPES.has(parent.type) && Array.isArray(parent.params)) {
      const parameterIndex = parent.params.indexOf(current);
      if (parameterIndex !== -1) {
        const name = declaredName(current);
        if (name !== null) owners.push(`parameter:${name}`);
      }
    }
  }
  return owners.length ? owners.reverse().join("/") : null;
}

function contextSignature(node, functionKeys) {
  const kinds = [];
  let functionOwner = null;
  let namedOwner = null;
  for (let current = node; current; current = current.parent) {
    kinds.push(current.type);
    if (!functionOwner && FUNCTION_NODE_TYPES.has(current.type)) functionOwner = current;
    if (!namedOwner && NAMED_OWNER_TYPES.has(current.type)) namedOwner = current;
  }
  if (functionOwner) {
    const paths = slotPath(functionOwner, node);
    const owner = slotOwnerIdentity(node, functionOwner);
    return {
      exact: `${kinds.join("/")}@${functionKeys.get(functionOwner)}:${paths.exact}`,
      stable: owner === null ? null : `${kinds.join("/")}@${functionKeys.get(functionOwner)}:${paths.stable}@${owner}`,
    };
  }
  const ownerName = namedOwner?.id?.name ?? namedOwner?.id?.value ?? (namedOwner?.id?.type === "Identifier" ? namedOwner.id.name : "");
  const key = `${kinds.join("/")}@${namedOwner?.type ?? ""}:${ownerName}`;
  if (namedOwner) {
    const paths = slotPath(namedOwner, node);
    const owner = slotOwnerIdentity(node, namedOwner);
    return {
      exact: `${key}:${paths.exact}`,
      stable: owner === null ? null : `${key}:${paths.stable}@${owner}`,
    };
  }
  return { exact: key, stable: null };
}

export function findIntroducedExplicitAny(baseSource, headSource, addedLineNumbers, file = "candidate.ts") {
  const base = explicitAnyNodes(baseSource, file);
  const head = explicitAnyNodes(headSource, file);
  const functionKeys = matchFunctionOwners(base.functionOwners, head.functionOwners);
  const baseContexts = base.nodes.map((node) => ({ node, context: contextSignature(node, functionKeys.baseKeys), used: false }));
  const headContexts = head.nodes.map((node) => ({ node, context: contextSignature(node, functionKeys.headKeys), used: false }));
  const stableCounts = (contexts) => {
    const counts = new Map();
    for (const { context } of contexts) {
      if (context.stable !== null) counts.set(context.stable, (counts.get(context.stable) ?? 0) + 1);
    }
    return counts;
  };
  const baseStableCounts = stableCounts(baseContexts);
  const headStableCounts = stableCounts(headContexts);
  const remaining = new Map();
  for (const entry of baseContexts) {
    const key = entry.context.exact;
    remaining.set(key, [...(remaining.get(key) ?? []), entry]);
  }
  const introduced = [];
  for (const entry of headContexts) {
    const exact = remaining.get(entry.context.exact) ?? [];
    let match = exact.find((candidate) => !candidate.used);
    if (!match && entry.context.stable !== null && baseStableCounts.get(entry.context.stable) === 1 && headStableCounts.get(entry.context.stable) === 1) {
      match = baseContexts.find((candidate) => !candidate.used && candidate.context.stable === entry.context.stable);
    }
    if (match) {
      match.used = true;
      continue;
    }
    const line = entry.node.loc.start.line;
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
