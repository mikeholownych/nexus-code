import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parse } from "@babel/parser";

const CANDIDATE_CONSTRUCTORS = new Set(["AutonomousAgent", "ApplicationCore", "SidecarServer", "VerifyService"]);
const CANDIDATE_CALLS = new Set(["createAdmittedApplicationCore"]);

export function sourceBypassSymbols(source, fileName = "candidate.ts") {
  const file = parse(source, { sourceType: "unambiguous", sourceFilename: fileName, plugins: ["typescript"] });
  const imported = new Map();
  const namespaceImports = new Set();
  for (const statement of file.program.body) {
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    for (const element of statement.specifiers) {
      if (element.type === "ImportNamespaceSpecifier") {
        namespaceImports.add(element.local.name);
        continue;
      }
      if (element.type !== "ImportSpecifier" || element.importKind === "type") continue;
      const original = element.imported.name ?? element.imported.value;
      if (CANDIDATE_CONSTRUCTORS.has(original) || CANDIDATE_CALLS.has(original)) imported.set(element.local.name, original);
    }
  }
  const found = new Set();
  const dynamicModuleBindings = new Set();
  const isDynamicImport = (node) => node?.type === "ImportExpression"
    || (node?.type === "CallExpression" && node.callee?.type === "Import");
  const findDynamicModuleBindings = (node) => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier"
      && node.init?.type === "AwaitExpression" && isDynamicImport(node.init.argument)) {
      dynamicModuleBindings.add(node.id.name);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === "string") findDynamicModuleBindings(child);
      } else if (value && typeof value.type === "string") findDynamicModuleBindings(value);
    }
  };
  findDynamicModuleBindings(file.program);
  const candidateMember = (node) => {
    if (node?.type !== "MemberExpression" || node.object?.type !== "Identifier") return undefined;
    const property = node.computed ? node.property?.value : node.property?.name;
    if (typeof property !== "string" || !CANDIDATE_CONSTRUCTORS.has(property) && !CANDIDATE_CALLS.has(property)) return undefined;
    return namespaceImports.has(node.object.name) || dynamicModuleBindings.has(node.object.name) ? property : undefined;
  };
  const visit = (node) => {
    if (node.type === "NewExpression" && node.callee.type === "Identifier") {
      const symbol = imported.get(node.callee.name);
      if (symbol && CANDIDATE_CONSTRUCTORS.has(symbol)) found.add(symbol);
    } else if (node.type === "NewExpression") {
      const symbol = candidateMember(node.callee);
      if (symbol && CANDIDATE_CONSTRUCTORS.has(symbol)) found.add(symbol);
    }
    if (node.type === "CallExpression" && node.callee.type === "Identifier") {
      const symbol = imported.get(node.callee.name);
      if (symbol && CANDIDATE_CALLS.has(symbol)) found.add(symbol);
    } else if (node.type === "CallExpression") {
      const symbol = candidateMember(node.callee);
      if (symbol && CANDIDATE_CALLS.has(symbol)) found.add(symbol);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === "string") visit(child);
      } else if (value && typeof value.type === "string") visit(value);
    }
  };
  visit(file.program);
  return [...found].sort();
}

export function findUnlistedNewSourceBypasses(changes, inventoriedPaths) {
  const allowed = new Set(inventoriedPaths);
  return changes.flatMap(({ path: filePath, before, after }) => {
    if (!/^cli\/src\/.*\.tsx?$/.test(filePath)) return [];
    const prior = new Set(sourceBypassSymbols(before ?? "", filePath));
    const introduced = sourceBypassSymbols(after ?? "", filePath).filter((symbol) => !prior.has(symbol));
    return introduced.length && !allowed.has(filePath) ? [{ path: filePath, symbols: introduced }] : [];
  }).sort((a, b) => a.path.localeCompare(b.path));
}

function git(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr.trim() || "git " + args.join(" ") + " failed");
  return result.stdout;
}

export function main(args = process.argv.slice(2)) {
  const baseIndex = args.indexOf("--base");
  if (baseIndex < 0 || !args[baseIndex + 1]) throw new Error("usage: node cli/scripts/sdk_bypass_source_scan.mjs --base <git-ref>");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const base = args[baseIndex + 1];
  const paths = git(["diff", "--name-only", String(base) + "...HEAD"], root).split(/\r?\n/).filter(Boolean);
  const inventory = JSON.parse(fs.readFileSync(path.join(root, "docs/protocol/sdk_bypass_inventory.json"), "utf8"));
  const sourcePaths = paths.filter((item) => /^cli\/src\/.*\.tsx?$/.test(item));
  const changes = sourcePaths.map((filePath) => {
    const old = spawnSync("git", ["show", base + ":" + filePath], { cwd: root, encoding: "utf8" });
    return { path: filePath, before: old.status === 0 ? old.stdout : "", after: fs.readFileSync(path.join(root, filePath), "utf8") };
  });
  const unknown = findUnlistedNewSourceBypasses(changes, inventory.components.flatMap((component) => component.source_paths));
  if (unknown.length) {
    console.error("SDK bypass source scan: unlisted in-process candidate(s):\n" + unknown.map((entry) => "  - " + entry.path + ": " + entry.symbols.join(", ")).join("\n"));
    return 1;
  }
  console.log("SDK bypass source scan: checked " + changes.length + " changed TypeScript source file(s); no new unlisted candidate.");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
