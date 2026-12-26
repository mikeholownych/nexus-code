// No test ignores an error (#1636). A handler has to rethrow, assert, or use the error it was given;
// expected failures are named with the helpers in ./helpers/expected_errors.ts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { API } from "typescript/unstable/sync";
import { getTokenPosOfNode, SyntaxKind, type Node, type SourceFile } from "typescript/unstable/ast";

type Any = any; // the unstable TypeScript 7 AST is walked structurally; node kinds are checked by name

const kind = (node: Any): string => SyntaxKind[node.kind]!;
const children = (node: Node): Node[] => {
  const found: Node[] = [];
  node.forEachChild((child) => { found.push(child); return undefined; });
  return found;
};
const has = (node: Node, match: (child: Node) => boolean): boolean => match(node) || children(node).some((child) => has(child, match));

function violations(source: SourceFile, label: string): string[] {
  const textOf = (node: Any): string => source.text.slice(getTokenPosOfNode(node, source), node.end);
  /** True when `body` rethrows, asserts, rejects, or reads `binding`. */
  const handles = (body: Node, binding: Any): boolean => {
    const names = new Set<string>();
    const collect = (name: Any): void => {
      if (kind(name) === "Identifier") names.add(name.text);
      else for (const element of name.elements) if (element.name) collect(element.name);
    };
    if (binding) collect(binding);
    return has(body, (x: Any) => kind(x) === "ThrowStatement"
      || (kind(x) === "CallExpression" && /^(assert|expect)\b|\.fail$|^reject$/.test(textOf(x.expression)))
      || (kind(x) === "Identifier" && names.has(x.text)));
  };
  const discards = (handler: Any): boolean => handler !== undefined
    && (kind(handler) === "ArrowFunction" || kind(handler) === "FunctionExpression")
    && !handles(handler.body, handler.parameters[0]?.name);

  const found: string[] = [];
  const report = (node: Any, rule: string): void => {
    found.push(`${label}:${source.text.slice(0, getTokenPosOfNode(node, source)).split("\n").length} ${rule}`);
  };
  const visit = (node: Any): void => {
    if (kind(node) === "CatchClause" && !handles(node.block, node.variableDeclaration?.name)) report(node, "catch drops the error");
    if (kind(node) === "CallExpression" && kind(node.expression) === "PropertyAccessExpression") {
      const method: string = node.expression.name.text;
      const [first, second] = node.arguments;
      if (method === "catch" && discards(first)) report(node.expression.name, ".catch drops the error");
      if (method === "then" && discards(second)) report(node.expression.name, ".then drops the rejection");
      if (method === "on" && first && /^["'](error|uncaughtException|unhandledRejection)["']$/.test(textOf(first)) && discards(second)) {
        report(node.expression.name, "error listener drops the error");
      }
      if (/^assert\.(rejects|throws)$/.test(textOf(node.expression)) && (!second || kind(second) === "StringLiteral")) {
        report(node, "assertion accepts any error");
      }
    }
    for (const child of children(node)) visit(child);
  };
  visit(source);
  return found;
}

/** Parses `files` in one compiler session and returns every place that ignores an error. */
function ignoredErrors(files: string[], root: string): string[] {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ignored-errors-"));
  const config = path.join(scratch, "tsconfig.json");
  fs.writeFileSync(config, JSON.stringify({ compilerOptions: { allowJs: true, noEmit: true, noLib: true, noResolve: true, types: [] }, files }));
  const api = new API({ cwd: scratch });
  try {
    const project = api.updateSnapshot({ openProjects: [config] }).getProjects()[0];
    assert.ok(project, "the scan project did not load");
    return files.flatMap((file) => {
      const source = project.program.getSourceFile(file);
      assert.ok(source, `not parsed: ${file}`);
      return violations(source, path.relative(root, file));
    });
  } finally {
    api.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

test("the check recognises each way of dropping an error", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ignored-samples-"));
  const write = (prefix: string, samples: string[]): string[] => samples.map((sample, index) => {
    const file = path.join(dir, `${prefix}${index}.ts`);
    fs.writeFileSync(file, `${sample}\n`);
    return file;
  });
  try {
    const dropping = write("drop", [
      "try { f(); } catch {}",
      "try { f(); } catch { return false; }",
      "try { f(); } catch (e) { done(); }",
      "p.catch(() => {});",
      "p.catch((_e) => undefined);",
      "p.then(ok, () => null);",
      "s.on('error', () => {});",
      "s.on('error', (e) => resolve());",
      "assert.throws(f);",
      "assert.rejects(p, 'message');",
    ]);
    const flagged = new Set(ignoredErrors(dropping, dir).map((line) => line.split(":")[0]));
    assert.deepEqual(dropping.map((file) => path.basename(file)).filter((name) => !flagged.has(name)), []);
    assert.deepEqual(ignoredErrors(write("keep", [
      "try { f(); } catch (e) { throw e; }",
      "try { f(); } catch (e) { expectCode(e, 'ENOENT'); }",
      "p.catch((e) => log(e));",
      "p.catch(onlyError(/aborted/));",
      "s.on('error', reject);",
      "assert.throws(f, /message/);",
    ]), dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no test or test helper ignores an error", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const files = ["cli/test", "eval"].flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" })
    .map((file) => path.join(dir, file))
    .filter((file) => /\.(ts|tsx|mjs|cjs|js)$/.test(file) && !/(^|\/)(node_modules|dist|fixtures?|corpus|tasks)\//.test(file))
    .filter((file) => dir === "cli/test" || /\.test\./.test(file)))
    .map((file) => path.join(root, file));
  assert.ok(files.length > 500, `only ${files.length} files found`);
  assert.deepEqual(ignoredErrors(files, root), []);
});
