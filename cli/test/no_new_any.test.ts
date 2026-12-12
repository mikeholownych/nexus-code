import { test } from "node:test";
import * as assert from "node:assert/strict";
import { findIntroducedExplicitAny } from "../scripts/check_no_new_any.mjs";

test("detects newly added explicit any annotations, assertions, and generic arguments", () => {
  const base = "export const label: string = 'ok';\n";
  const head = [
    "export const label: string = 'ok';",
    "export function read(value: any): string { return String(value); }",
    "export const cast = (value: unknown) => value as any;",
    "export type Loose = Record<string, any>;",
  ].join("\n");

  const found = findIntroducedExplicitAny(base, head, new Set([2, 3, 4]), "src/new.ts");
  assert.deepEqual(found.map((item) => item.line), [2, 3, 4]);
});

test("parses TypeScript angle assertions and TSX expressions without missing explicit any", () => {
  assert.deepEqual(findIntroducedExplicitAny("", "const cast = <any>value;\n", new Set([1]), "src/cast.ts").map(({ line }) => line), [1]);
  assert.deepEqual(findIntroducedExplicitAny("", "const view = <Widget value={value as any} />;\n", new Set([1]), "src/view.tsx").map(({ line }) => line), [1]);
});

test("a changed TypeScript file contributes no any keywords from comments or literals", () => {
  assert.deepEqual(findIntroducedExplicitAny("", "// any\nconst value = 'any';\n", new Set([1, 2]), "src/new.ts"), []);
});

test("ignores comments, string literals, and existing any outside added lines", () => {
  const base = [
    "export type Existing = any;",
    "// legacy any note",
    "export const text = 'any';",
  ].join("\n");
  const head = [
    "export type Existing = any;",
    "// legacy any note",
    "export const text = 'any';",
    "export const safe: string = 'added';",
  ].join("\n");

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([4]), "src/existing.ts"), []);
});

test("detects a new any use even if another any use was removed in the same file", () => {
  const base = "export type Existing = any;\n";
  const head = "export const cast = (value: unknown) => value as any;\n";

  const found = findIntroducedExplicitAny(base, head, new Set([1]), "src/replace.ts");
  assert.deepEqual(found.map((item) => item.line), [1]);
});

test("does not treat a same-context any moved to a different function as legacy", () => {
  const base = [
    "function parseValue(value: any): string { return String(value); }",
    "function normalize(value: string): string { return value.trim(); }",
  ].join("\n");
  const head = [
    "function parseValue(value: string): string { return String(value); }",
    "function normalize(value: any): string { return value.trim(); }",
  ].join("\n");

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([2]), "src/moved.ts").map(({ line }) => line), [2]);
});

test("does not let a removed parameter any mask a new parameter any in the same function", () => {
  const base = "function parseValue(legacy: any): string { return String(legacy); }\n";
  const head = "function parseValue(legacy: string, injected: any): string { return String(legacy); }\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/parse.ts").map(({ line }) => line), [1]);
});

test("does not let a removed local any mask a new local any in the same function", () => {
  const base = "function parseValue() { const legacy: any = null; return legacy; }\n";
  const head = "function parseValue() { const legacy: string = \"\"; const injected: any = null; return legacy; }\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/local.ts").map(({ line }) => line), [1]);
});

test("does not report a retained parameter any when a parameter is inserted before it", () => {
  const base = "function parse(legacy: any) { return legacy; }\n";
  const head = "function parse(extra: string, legacy: any) { return legacy; }\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/parameter-insert.ts"), []);
});

test("does not report a retained local any when a statement is inserted before it", () => {
  const base = "function parse() { const legacy: any = null; return legacy; }\n";
  const head = "function parse() { const extra: string = \"\"; const legacy: any = null; return legacy; }\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/statement-insert.ts"), []);
});

test("does not let insertion matching carry an any to a different local declaration owner", () => {
  const base = "function parse() { const legacy: any = null; return legacy; }\n";
  const head = "function parse() { const extra: string = \"\"; const injected: any = null; return legacy; }\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/local-owner.ts").map(({ line }) => line), [1]);
});

test("treats an any at the same AST slot as an identifier-only owner rename", () => {
  const base = "function parse() { const legacy: any = null; return legacy; }\n";
  const head = "function parse() { const injected: any = null; return injected; }\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/local-rename.ts"), []);
});

test("does not let an any in one type member mask a new any in another member", () => {
  const cases = [
    ["type Box = { legacy: any; other: string };\n", "type Box = { legacy: string; other: any };\n", "src/type-member.ts"],
    ["interface Box { legacy: any; other: string }\n", "interface Box { legacy: string; other: any }\n", "src/interface-member.ts"],
    ["class Box { legacy: any; other: string }\n", "class Box { legacy: string; other: any }\n", "src/class-member.ts"],
  ] as const;

  for (const [base, head, file] of cases) {
    assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), file).map(({ line }) => line), [1]);
  }
});

test("preserves a type-member any across harmless property insertion and same-slot rename", () => {
  const base = "type Box = { legacy: any; other: string };\n";
  const inserted = "type Box = { added: number; legacy: any; other: string };\n";
  const renamed = "type Box = { renamed: any; other: string };\n";

  assert.deepEqual(findIntroducedExplicitAny(base, inserted, new Set([1]), "src/member-insert.ts"), []);
  assert.deepEqual(findIntroducedExplicitAny(base, renamed, new Set([1]), "src/member-rename.ts"), []);
});

test("does not carry an any between nested members with the same leaf name", () => {
  const base = "type Box = { a: { x: any }; b: { x: string } };\n";
  const head = "type Box = { a: { x: string }; b: { x: any } };\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/nested-member.ts").map(({ line }) => line), [1]);
});

test("does not treat an any moved between same-context type aliases as legacy", () => {
  const found = findIntroducedExplicitAny(
    "export type Legacy = any;\n",
    "export type NewType = any;\n",
    new Set([1]),
    "src/aliases.ts",
  );

  assert.deepEqual(found.map(({ line }) => line), [1]);
});

test("does not report the same any use when unrelated identifiers change", () => {
  const base = "export function read(value: any): string { return String(value); }\n";
  const head = "export function inspect(input: any): string { return String(input); }\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/rename.ts"), []);
});

test("matches same-name overloads by signature when declaration order changes", () => {
  const base = "declare function parse(value: any): string;\ndeclare function parse(value: string): string;\n";
  const head = "declare function parse(value: string): string;\ndeclare function parse(value: any): string;\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1, 2]), "src/overloads.ts"), []);
});

test("reports a new any overload with a changed signature", () => {
  const base = "declare function parse(value: any): string;\n";
  const head = "declare function parse(value: string): string;\ndeclare function parse(value: any): number;\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1, 2]), "src/overload-addition.ts").map(({ line }) => line), [2]);
});

test("preserves a type-parameter any when another parameter is inserted before it", () => {
  const base = "type T<X = any> = X;\n";
  const head = "type T<Y = string, X = any> = X;\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/type-parameter-insert.ts"), []);
});

test("preserves a tuple any when an element is inserted before it", () => {
  const base = "type T = [any, string];\n";
  const head = "type T = [number, any, string];\n";
  const baseAfter = "type T = [string, any];\n";
  const headAfter = "type T = [string, number, any];\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/tuple-insert.ts"), []);
  assert.deepEqual(findIntroducedExplicitAny(baseAfter, headAfter, new Set([1]), "src/tuple-insert-after.ts"), []);
});

test("reports an any moved to a different tuple slot instead of inserted around it", () => {
  const base = "type T = [any, string];\n";
  const head = "type T = [string, any];\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/tuple-move.ts").map(({ line }) => line), [1]);
});

test("preserves a generic-argument any when an argument is inserted before it", () => {
  const base = "type T = Foo<any>;\n";
  const head = "type T = Foo<string, any>;\n";
  const baseAfter = "type T = Foo<any>;\n";
  const headAfter = "type T = Foo<any, string>;\n";
  const baseBetween = "type T = Foo<string, any>;\n";
  const headBetween = "type T = Foo<string, number, any>;\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/generic-argument-insert.ts"), []);
  assert.deepEqual(findIntroducedExplicitAny(baseAfter, headAfter, new Set([1]), "src/generic-argument-insert-after.ts"), []);
  assert.deepEqual(findIntroducedExplicitAny(baseBetween, headBetween, new Set([1]), "src/generic-argument-insert-between.ts"), []);
});

test("reports an any moved between generic argument slots", () => {
  const base = "type T = Foo<any, string>;\n";
  const head = "type T = Foo<string, any>;\n";

  assert.deepEqual(findIntroducedExplicitAny(base, head, new Set([1]), "src/generic-argument-move.ts").map(({ line }) => line), [1]);
});
