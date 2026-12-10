import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parse } from "@babel/parser";

const CANDIDATE_CONSTRUCTORS = new Set(["AutonomousAgent", "ApplicationCore", "SidecarServer", "VerifyService"]);
const CANDIDATE_CALLS = new Set(["createAdmittedApplicationCore"]);
const CANDIDATE_MODULES = new Map([
  ["cli/src/agent.ts", new Set(["AutonomousAgent"])],
  ["cli/src/core/app.ts", new Set(["ApplicationCore", "createAdmittedApplicationCore"])],
  ["cli/src/core/verify_service.ts", new Set(["VerifyService"])],
  ["cli/src/sidecar.ts", new Set(["SidecarServer"])],
]);

function sourceBypassOccurrences(source, fileName = "cli/src/candidate.ts") {
  const file = parse(source, { sourceType: "unambiguous", sourceFilename: fileName, plugins: ["typescript"] });
  const imported = new Map();
  const namespaceImports = new Map();
  const createRequireBindings = new Set();
  const sourceModule = (specifier) => {
    if (specifier === "module" || specifier === "node:module") return specifier;
    if (typeof specifier !== "string" || !specifier.startsWith(".")) return undefined;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fileName), specifier));
    const candidates = [resolved];
    if (resolved.endsWith(".js")) candidates.push(resolved.slice(0, -3) + ".ts");
    else if (!path.posix.extname(resolved)) candidates.push(resolved + ".ts", path.posix.join(resolved, "index.ts"));
    return candidates.find((candidate) => CANDIDATE_MODULES.has(candidate));
  };
  const exportsCandidate = (module, symbol) => CANDIDATE_MODULES.get(module)?.has(symbol) === true;
  for (const statement of file.program.body) {
    if (statement.type === "TSImportEqualsDeclaration" && statement.moduleReference?.type === "TSExternalModuleReference") {
      const expression = statement.moduleReference.expression;
      if (expression?.type === "StringLiteral") {
        const module = sourceModule(expression.value);
        if (module) namespaceImports.set(statement.id.name, module);
      }
      continue;
    }
    if (statement.type !== "ImportDeclaration" || statement.importKind === "type") continue;
    const module = sourceModule(statement.source.value);
    for (const element of statement.specifiers) {
      if (element.type === "ImportNamespaceSpecifier") {
        if (module) namespaceImports.set(element.local.name, module);
        continue;
      }
      if (element.type !== "ImportSpecifier" || element.importKind === "type") continue;
      const original = element.imported.name ?? element.imported.value;
      if (exportsCandidate(module, original)) imported.set(element.local.name, original);
      if ((module === "module" || module === "node:module") && original === "createRequire") createRequireBindings.add(element.local.name);
    }
  }
  const found = [];
  const moduleBindings = new Map(namespaceImports);
  const moduleObjectBindings = new Set(["module"]);
  const requireBindings = new Set(["require"]);
  const dynamicPromiseBindings = new Map();
  const candidateBindings = new Map(imported);
  const declarations = [];
  const collectDeclarations = (node) => {
    if (node.type === "VariableDeclarator") declarations.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === "string") collectDeclarations(child);
      } else if (value && typeof value.type === "string") collectDeclarations(value);
    }
  };
  collectDeclarations(file.program);
  const unwrap = (node) => node?.type === "AwaitExpression" ? node.argument : node;
  const isDynamicImport = (node) => node?.type === "ImportExpression"
    || (node?.type === "CallExpression" && node.callee?.type === "Import");
  const isRequireCall = (node) => node?.type === "CallExpression" && (
    node.callee?.type === "Identifier" && requireBindings.has(node.callee.name)
    || node.callee?.type === "MemberExpression" && node.callee.object?.type === "Identifier"
      && moduleObjectBindings.has(node.callee.object.name) && (node.callee.computed
        ? node.callee.property?.value === "require" : node.callee.property?.name === "require")
  );
  const moduleSpecifier = (node) => {
    const expression = unwrap(node);
    if (expression?.type === "ImportExpression") return expression.source?.value;
    if (expression?.type === "CallExpression" && expression.arguments?.[0]?.type === "StringLiteral") return expression.arguments[0].value;
    return undefined;
  };
  const moduleLoad = (node) => {
    if (!isDynamicImport(unwrap(node)) && !isRequireCall(unwrap(node))) return undefined;
    return sourceModule(moduleSpecifier(node));
  };
  const resolvedDynamicPromise = (node) => node?.type === "AwaitExpression"
    && node.argument?.type === "Identifier" && dynamicPromiseBindings.has(node.argument.name);
  const moduleValue = (node) => moduleLoad(node) ?? (resolvedDynamicPromise(node)
    ? dynamicPromiseBindings.get(node.argument.name) : undefined);
  const propertyName = (node) => node?.type === "MemberExpression"
    ? node.computed ? node.property?.value : node.property?.name
    : undefined;
  const memberCandidate = (node) => {
    if (node?.type !== "MemberExpression") return undefined;
    const property = propertyName(node);
    if (!CANDIDATE_CONSTRUCTORS.has(property) && !CANDIDATE_CALLS.has(property)) return undefined;
    const object = node.object;
    const module = object?.type === "Identifier" ? moduleBindings.get(object.name) : moduleValue(object);
    return exportsCandidate(module, property) ? property : undefined;
  };
  const bindPattern = (pattern, module) => {
    if (pattern?.type === "Identifier") return;
    else if (pattern?.type === "ObjectPattern") {
      for (const property of pattern.properties) {
        if (property.type !== "ObjectProperty") continue;
        const name = property.key.type === "Identifier" ? property.key.name : property.key.value;
        if (exportsCandidate(module, name) && property.value.type === "Identifier") candidateBindings.set(property.value.name, name);
      }
    }
  };
  // Resolve module and local aliases to a fixed point so declaration order does not hide a candidate.
  for (let pass = 0; pass <= declarations.length; pass++) {
    let changed = false;
    for (const declaration of declarations) {
      const { id, init } = declaration;
      if (id?.type !== "Identifier" && id?.type !== "ObjectPattern") continue;
      const value = unwrap(init);
      if (id.type === "Identifier" && value?.type === "Identifier") {
        if (moduleObjectBindings.has(value.name) && !moduleObjectBindings.has(id.name)) {
          moduleObjectBindings.add(id.name); changed = true;
        }
        if (moduleBindings.has(value.name) && !moduleBindings.has(id.name)) {
          moduleBindings.set(id.name, moduleBindings.get(value.name)); changed = true;
        }
        if (createRequireBindings.has(value.name) && !createRequireBindings.has(id.name)) {
          createRequireBindings.add(id.name); changed = true;
        }
        if (requireBindings.has(value.name) && !requireBindings.has(id.name)) {
          requireBindings.add(id.name); changed = true;
        }
        if (candidateBindings.has(value.name) && !candidateBindings.has(id.name)) {
          candidateBindings.set(id.name, candidateBindings.get(value.name)); changed = true;
        }
        if (dynamicPromiseBindings.has(value.name) && !dynamicPromiseBindings.has(id.name)) {
          dynamicPromiseBindings.set(id.name, dynamicPromiseBindings.get(value.name)); changed = true;
        }
      }
      if (id.type === "Identifier" && value?.type === "CallExpression" && value.callee?.type === "Identifier") {
        if (createRequireBindings.has(value.callee.name) && !requireBindings.has(id.name)) {
          requireBindings.add(id.name); changed = true;
        }
      }
      if (id.type === "Identifier" && isDynamicImport(init) && !dynamicPromiseBindings.has(id.name)) {
        dynamicPromiseBindings.set(id.name, sourceModule(moduleSpecifier(init))); changed = true;
      }
      const isNamespaceAlias = value?.type === "Identifier" && moduleBindings.has(value.name);
      const loadedModule = moduleValue(init) ?? (isNamespaceAlias ? moduleBindings.get(value.name) : undefined);
      if (loadedModule) {
        if (id.type === "Identifier" && !moduleBindings.has(id.name)) { moduleBindings.set(id.name, loadedModule); changed = true; }
        else if (id.type === "ObjectPattern") {
          const before = candidateBindings.size;
          bindPattern(id, loadedModule);
          if (candidateBindings.size !== before) changed = true;
          if (loadedModule === "module" || loadedModule === "node:module") {
            for (const property of id.properties) {
              if (property.type !== "ObjectProperty") continue;
              const name = property.key.type === "Identifier" ? property.key.name : property.key.value;
              if (name === "createRequire" && property.value.type === "Identifier" && !createRequireBindings.has(property.value.name)) {
                createRequireBindings.add(property.value.name); changed = true;
              }
            }
          }
        }
      }
      if (id.type === "Identifier") {
        const symbol = memberCandidate(init);
        if (symbol && !candidateBindings.has(id.name)) { candidateBindings.set(id.name, symbol); changed = true; }
      }
    }
    if (!changed) break;
  }
  const resolveDynamicThenCallbacks = (node) => {
    if (node.type === "CallExpression" && node.callee?.type === "MemberExpression"
      && propertyName(node.callee) === "then") {
      const source = node.callee.object;
      const isDynamicPromise = isDynamicImport(unwrap(source))
        || source?.type === "Identifier" && dynamicPromiseBindings.has(source.name);
      const callback = node.arguments?.[0];
      const parameter = callback?.type === "ArrowFunctionExpression" || callback?.type === "FunctionExpression"
        ? callback.params?.[0] : undefined;
      if (isDynamicPromise && parameter) {
        const module = sourceModule(moduleSpecifier(source));
        if (parameter.type === "Identifier" && module) moduleBindings.set(parameter.name, module);
        else bindPattern(parameter, module);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === "string") resolveDynamicThenCallbacks(child);
      } else if (value && typeof value.type === "string") resolveDynamicThenCallbacks(value);
    }
  };
  resolveDynamicThenCallbacks(file.program);
  const resolveCandidate = (expression) => expression?.type === "Identifier"
    ? candidateBindings.get(expression.name)
    : memberCandidate(expression);
  const visit = (node) => {
    if (node.type === "NewExpression") {
      const symbol = resolveCandidate(node.callee);
      if (symbol && CANDIDATE_CONSTRUCTORS.has(symbol)) found.push(symbol);
    }
    if (node.type === "CallExpression") {
      const symbol = resolveCandidate(node.callee);
      if (symbol && CANDIDATE_CALLS.has(symbol)) found.push(symbol);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === "string") visit(child);
      } else if (value && typeof value.type === "string") visit(value);
    }
  };
  visit(file.program);
  return found.sort();
}

export function sourceBypassSymbols(source, fileName = "cli/src/candidate.ts") {
  return [...new Set(sourceBypassOccurrences(source, fileName))].sort();
}

export function readCurrentSource(root, filePath) {
  try {
    return fs.readFileSync(path.join(root, filePath), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

export function sourceDiffEntries(statusLines) {
  return statusLines.flatMap(([status, firstPath, renamedPath]) => {
    const isRename = status.startsWith("R");
    const filePath = isRename ? renamedPath : firstPath;
    if (!/^cli\/src\/.*\.tsx?$/.test(filePath)) return [];
    return [{ path: filePath, previousPath: isRename ? firstPath : status === "A" ? undefined : firstPath }];
  });
}

const CONTRACT_SOURCE_SYMBOLS = new Map([
  ["cli/src/acp_stdio.ts", new Set(["SidecarServer", "VerifyService", "createAdmittedApplicationCore"])],
  ["cli/src/session_socket.ts", new Set(["createAdmittedApplicationCore"])],
]);

function inventoryByPath(components) {
  const paths = new Map();
  for (const component of components) {
    for (const sourcePath of component.source_paths ?? []) {
      const symbols = component.classification === "bypass"
        ? null
        : CONTRACT_SOURCE_SYMBOLS.get(sourcePath) ?? new Set();
      paths.set(sourcePath, symbols);
    }
  }
  return paths;
}

function introducedOccurrences(before, after) {
  const remaining = new Map();
  for (const symbol of before) remaining.set(symbol, (remaining.get(symbol) ?? 0) + 1);
  const introduced = [];
  for (const symbol of after) {
    const count = remaining.get(symbol) ?? 0;
    if (count > 0) remaining.set(symbol, count - 1);
    else introduced.push(symbol);
  }
  return introduced;
}

export function findUnlistedNewSourceBypasses(changes, inventoryComponents) {
  const inventory = inventoryByPath(inventoryComponents);
  return changes.flatMap(({ path: filePath, before, after }) => {
    if (!/^cli\/src\/.*\.tsx?$/.test(filePath)) return [];
    const introduced = introducedOccurrences(sourceBypassOccurrences(before ?? "", filePath), sourceBypassOccurrences(after ?? "", filePath));
    if (!introduced.length) return [];
    const allowedSymbols = inventory.get(filePath);
    if (allowedSymbols === null) return [];
    const prohibited = introduced.filter((symbol) => !allowedSymbols?.has(symbol));
    return prohibited.length ? [{ path: filePath, symbols: [...new Set(prohibited)].sort() }] : [];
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
  const changes = git(["diff", "--name-status", "--find-renames", String(base) + "...HEAD"], root)
    .split(/\r?\n/).filter(Boolean).map((line) => line.split("\t"));
  const inventory = JSON.parse(fs.readFileSync(path.join(root, "docs/protocol/sdk_bypass_inventory.json"), "utf8"));
  const sourceChanges = sourceDiffEntries(changes).map(({ path: filePath, previousPath }) => {
    const old = previousPath
      ? spawnSync("git", ["show", base + ":" + previousPath], { cwd: root, encoding: "utf8" })
      : { status: 1, stdout: "" };
    return { path: filePath, before: old.status === 0 ? old.stdout : "", after: readCurrentSource(root, filePath) };
  });
  const unknown = findUnlistedNewSourceBypasses(sourceChanges, inventory.components);
  if (unknown.length) {
    console.error("SDK bypass source scan: unlisted in-process candidate(s):\n" + unknown.map((entry) => "  - " + entry.path + ": " + entry.symbols.join(", ")).join("\n"));
    return 1;
  }
  console.log("SDK bypass source scan: checked " + sourceChanges.length + " changed TypeScript source file(s); no new unlisted candidate.");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
