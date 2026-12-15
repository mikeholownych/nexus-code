import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchRulePath, parseRuleHeader, selectActiveRules } from "../src/rules/scope.js";

const REL = ".nexus/rules/20-api.md";
const doc = (...lines: string[]) => `---\n${lines.join("\n")}\n---\nBody text\n`;
const parse = (text: string) => parseRuleHeader(text, REL);

function okHeader(text: string) {
  const r = parse(text);
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) throw new Error("unreachable");
  return r;
}

function deepFrozen(v: unknown): boolean {
  if (v === null || typeof v !== "object") return true;
  return Object.isFrozen(v) && Object.values(v).every(deepFrozen);
}

describe("parseRuleHeader: accepted grammar", () => {
  const accept: Array<[string, string, Record<string, unknown>]> = [
    ["empty header", "---\n---\nBody\n", { stage: "always" }],
    ["block paths", doc("paths:", "  - src/**/*.rs", "  - Cargo.toml"), { stage: "always", paths: ["src/**/*.rs", "Cargo.toml"] }],
    ["block paths at indent 0", doc("paths:", "- src/a.rs"), { stage: "always", paths: ["src/a.rs"] }],
    ["flow paths double quoted", doc('paths: ["src/**/*.rs", "Cargo.toml"]'), { stage: "always", paths: ["src/**/*.rs", "Cargo.toml"] }],
    ["flow paths single quoted", doc("paths: ['a/*.ts', 'b']"), { stage: "always", paths: ["a/*.ts", "b"] }],
    ["flow plain words", doc("paths: [src/a.ts, lib/b.ts]"), { stage: "always", paths: ["src/a.ts", "lib/b.ts"] }],
    ["stage plain", doc("stage: test"), { stage: "test" }],
    ["stage quoted", doc('stage: "dev"'), { stage: "dev" }],
    ["stage release", doc("stage: release"), { stage: "release" }],
    ["stage explicit always", doc("stage: always"), { stage: "always" }],
    ["verify block with test", doc("stage: test", "verify:", "  - cargo test --workspace", '  - "cargo clippy -- -D warnings"'), { stage: "test", verify: ["cargo test --workspace", "cargo clippy -- -D warnings"] }],
    ["verify flow with release", doc("stage: release", "verify: ['make ship']"), { stage: "release", verify: ["make ship"] }],
    ["verify before stage", doc("verify: [make]", "stage: test"), { stage: "test", verify: ["make"] }],
    ["comments and blank lines", doc("# note", "", "stage: dev", "  # indented comment"), { stage: "dev" }],
    ["escaped quote in verify", doc("stage: test", 'verify: ["echo \\"hi\\""]'), { stage: "test", verify: ['echo "hi"'] }],
    ["single-quote escape", doc("stage: test", "verify: ['echo ''x''']"), { stage: "test", verify: ["echo 'x'"] }],
    ["dotfile path", doc('paths: [".env", ".github/**"]'), { stage: "always", paths: [".env", ".github/**"] }],
    ["star only", doc('paths: ["*"]'), { stage: "always", paths: ["*"] }],
    ["trailing spaces after value", doc("stage: test   "), { stage: "test" }],
    ["quoted number-like path", doc('paths: ["2024"]'), { stage: "always", paths: ["2024"] }],
    ["quoted anchor-like verify", doc("stage: test", 'verify: ["&x", "*y", "!z"]'), { stage: "test", verify: ["&x", "*y", "!z"] }],
    ["multibyte path", doc('paths: ["docs/é.md"]'), { stage: "always", paths: ["docs/é.md"] }],
    ["hash inside word", doc("paths: [a#b]"), { stage: "always", paths: ["a#b"] }],
    ["word beginning like a keyword", doc("stage: test", "verify: [nullify, trueish]"), { stage: "test", verify: ["nullify", "trueish"] }],
  ];
  for (const [name, text, header] of accept) {
    it(name, () => {
      const r = okHeader(text);
      assert.equal(r.hasHeader, true);
      assert.deepEqual({ ...r.header }, header);
    });
  }

  it("spec example parses and strips the header", () => {
    const r = okHeader(
      '---\npaths: ["src/api/**/*.rs", "Cargo.toml"]\nstage: test\nverify:\n  - "cargo test --workspace"\n  - "cargo clippy -- -D warnings"\n---\nPreserve the API error format.\n',
    );
    assert.equal(r.body, "Preserve the API error format.\n");
    assert.deepEqual(r.header.verify, ["cargo test --workspace", "cargo clippy -- -D warnings"]);
  });

  it("no header: unrestricted, body unchanged", () => {
    const text = "# Title\nSome prose\n";
    const r = okHeader(text);
    assert.equal(r.hasHeader, false);
    assert.deepEqual({ ...r.header }, { stage: "always" });
    assert.equal(r.body, text);
  });

  it("empty file has no header", () => {
    const r = okHeader("");
    assert.equal(r.hasHeader, false);
    assert.equal(r.body, "");
  });

  it("a later --- is a horizontal rule, never metadata", () => {
    const text = "Intro\n---\nstage: test\n---\nTail\n";
    const r = okHeader(text);
    assert.equal(r.hasHeader, false);
    assert.equal(r.body, text);
    assert.equal(r.header.verify, undefined);
  });

  it("leading blank line means no header", () => {
    const text = "\n---\nstage: test\n---\nx\n";
    assert.equal(okHeader(text).hasHeader, false);
  });

  it("four hyphens is not a delimiter", () => {
    const text = "----\nstage: test\n----\nx\n";
    const r = okHeader(text);
    assert.equal(r.hasHeader, false);
    assert.equal(r.body, text);
  });

  it("horizontal rule after the header stays in the body", () => {
    const r = okHeader("---\nstage: dev\n---\nA\n---\nB\n");
    assert.equal(r.body, "A\n---\nB\n");
    assert.equal(r.header.stage, "dev");
  });

  it("accepts a UTF-8 BOM before the opening line", () => {
    const r = okHeader("\uFEFF---\nstage: test\n---\nBody\n");
    assert.equal(r.hasHeader, true);
    assert.equal(r.header.stage, "test");
    assert.equal(r.body, "Body\n");
  });

  it("accepts CRLF and preserves body bytes", () => {
    const r = okHeader('---\r\npaths:\r\n  - a/b\r\nstage: test\r\n---\r\nLine1\r\nLine2\r\n');
    assert.deepEqual(r.header.paths, ["a/b"]);
    assert.equal(r.header.stage, "test");
    assert.equal(r.body, "Line1\r\nLine2\r\n");
  });

  it("closing delimiter at end of file without newline", () => {
    const r = okHeader("---\nstage: dev\n---");
    assert.equal(r.header.stage, "dev");
    assert.equal(r.body, "");
  });

  it("is deterministic and deeply frozen", () => {
    const text = doc("paths: [a, b]", "stage: test", "verify: [x]");
    const a = parse(text);
    assert.deepEqual(a, parse(text));
    assert.ok(deepFrozen(a));
    assert.ok(deepFrozen(parse(doc("stage: dev").replace("dev", "bad"))));
  });
});

describe("parseRuleHeader: rejected grammar", () => {
  const T = (verify: string) => doc("stage: test", `verify: ${verify}`);
  const reject: Array<[string, string, string]> = [
    ["unclosed header", "---\nstage: dev\nbody\n", "RULE_HEADER_UNCLOSED"],
    ["opening with trailing space", "--- \nstage: dev\n---\n", "RULE_HEADER_DELIMITER"],
    ["document end marker inside", doc("stage: dev", "..."), "RULE_HEADER_MULTI_DOC"],
    ["second document marker with text", doc("stage: dev", "--- x"), "RULE_HEADER_MULTI_DOC"],
    ["closing with trailing space", "---\nstage: dev\n--- \nBody", "RULE_HEADER_UNCLOSED"],
    ["duplicate key", doc("stage: dev", "stage: test"), "RULE_HEADER_DUPLICATE_KEY"],
    ["unknown key", doc("title: x"), "RULE_HEADER_UNKNOWN_KEY"],
    ["nested mapping", doc("paths:", "  a: b"), "RULE_HEADER_NESTED"],
    ["flow mapping", doc("paths: {a: b}"), "RULE_HEADER_NESTED"],
    ["mapping inside sequence item", doc("paths:", "  - a: b"), "RULE_HEADER_NESTED"],
    ["nested flow sequence", doc("paths: [[a]]"), "RULE_HEADER_NESTED"],
    ["nested block sequence", doc("paths:", "  - - a"), "RULE_HEADER_NESTED"],
    ["anchor", doc("paths: &a [x]"), "RULE_HEADER_ANCHOR"],
    ["anchor on item", doc("paths:", "  - &a x"), "RULE_HEADER_ANCHOR"],
    ["alias", doc("paths: *a"), "RULE_HEADER_ALIAS"],
    ["alias item in flow", doc("paths: [*a]"), "RULE_HEADER_ALIAS"],
    ["tag", doc("stage: !!str test"), "RULE_HEADER_TAG"],
    ["tag item", doc("paths: [!t x]"), "RULE_HEADER_TAG"],
    ["merge key", doc("<<: x"), "RULE_HEADER_MERGE_KEY"],
    ["tab indentation", doc("paths:", "\t- a"), "RULE_HEADER_TAB"],
    ["NUL byte", doc("stage: te\u0000st"), "RULE_HEADER_CONTROL_CHAR"],
    ["bell control char", doc("stage: dev\u0007"), "RULE_HEADER_CONTROL_CHAR"],
    ["lone CR in line", doc("stage: dev\rpaths: [a]"), "RULE_HEADER_CONTROL_CHAR"],
    ["implicit number paths", doc("paths: 5"), "RULE_HEADER_IMPLICIT"],
    ["implicit number in seq", doc("paths: [5]"), "RULE_HEADER_IMPLICIT"],
    ["implicit float", doc("paths: [1.5]"), "RULE_HEADER_IMPLICIT"],
    ["implicit hex", doc("paths: [0x1f]"), "RULE_HEADER_IMPLICIT"],
    ["implicit bool", doc("stage: true"), "RULE_HEADER_IMPLICIT"],
    ["implicit yes", doc("stage: yes"), "RULE_HEADER_IMPLICIT"],
    ["implicit null word", doc("stage: null"), "RULE_HEADER_IMPLICIT"],
    ["implicit tilde", doc("stage: ~"), "RULE_HEADER_IMPLICIT"],
    ["empty stage value", doc("stage:"), "RULE_HEADER_IMPLICIT"],
    ["empty paths value", doc("paths:"), "RULE_HEADER_IMPLICIT"],
    ["null item", doc("paths:", "  -"), "RULE_HEADER_IMPLICIT"],
    ["implicit number verify", T("[1]"), "RULE_HEADER_IMPLICIT"],
    ["paths as scalar", doc("paths: src"), "RULE_HEADER_TYPE"],
    ["stage as sequence", doc("stage: [dev]"), "RULE_HEADER_TYPE"],
    ["verify as scalar", T("make"), "RULE_HEADER_TYPE"],
    ["uppercase stage", doc("stage: Dev"), "RULE_HEADER_STAGE"],
    ["unknown stage", doc("stage: nightly"), "RULE_HEADER_STAGE"],
    ["empty stage string", doc('stage: ""'), "RULE_HEADER_STAGE"],
    ["empty paths list", doc("paths: []"), "RULE_HEADER_PATHS"],
    ["empty path string", doc('paths: [""]'), "RULE_HEADER_PATHS"],
    ["absolute path", doc('paths: ["/etc/x"]'), "RULE_HEADER_PATHS"],
    ["windows drive path", doc('paths: ["C:/x"]'), "RULE_HEADER_PATHS"],
    ["parent traversal", doc('paths: ["../x"]'), "RULE_HEADER_PATHS"],
    ["embedded traversal", doc('paths: ["a/../x"]'), "RULE_HEADER_PATHS"],
    ["empty component", doc('paths: ["a//b"]'), "RULE_HEADER_PATHS"],
    ["trailing slash", doc('paths: ["a/"]'), "RULE_HEADER_PATHS"],
    ["backslash", doc('paths: ["a\\\\b"]'), "RULE_HEADER_PATHS"],
    ["negation", doc('paths: ["!a"]'), "RULE_HEADER_PATHS"],
    ["char class", doc('paths: ["a/[ab]"]'), "RULE_HEADER_PATHS"],
    ["brace expansion", doc('paths: ["a.{ts,js}"]'), "RULE_HEADER_PATHS"],
    ["paren group", doc('paths: ["a(b)"]'), "RULE_HEADER_PATHS"],
    ["partial double star", doc('paths: ["a/**b"]'), "RULE_HEADER_PATHS"],
    ["triple star", doc('paths: ["a/***"]'), "RULE_HEADER_PATHS"],
    ["escaped control in path", doc('paths: ["a\\nb"]'), "RULE_HEADER_PATHS"],
    ["verify with stage always", doc("verify: [make]"), "RULE_HEADER_VERIFY_STAGE"],
    ["verify with stage dev", doc("stage: dev", "verify: [make]"), "RULE_HEADER_VERIFY_STAGE"],
    ["empty verify list", T("[]"), "RULE_HEADER_VERIFY"],
    ["blank verify command", T('["   "]'), "RULE_HEADER_VERIFY"],
    ["template braces", T('["echo {{x}}"]'), "RULE_HEADER_VERIFY"],
    ["shell variable template", T('["echo ${X}"]'), "RULE_HEADER_VERIFY"],
    ["command substitution", T('["echo $(id)"]'), "RULE_HEADER_VERIFY"],
    ["multi-line verify", T('["a\\nb"]'), "RULE_HEADER_VERIFY"],
    ["NUL escape in verify", T('["a\\0b"]'), "RULE_HEADER_VERIFY"],
    ["unterminated flow", doc("paths: [a, b"), "RULE_HEADER_SYNTAX"],
    ["unterminated quote", doc('paths: ["a]'), "RULE_HEADER_SYNTAX"],
    ["text after closing quote", doc('stage: "test" x'), "RULE_HEADER_SYNTAX"],
    ["trailing comma empty item", doc("paths: [a,]"), "RULE_HEADER_SYNTAX"],
    ["key without space", doc("stage:test"), "RULE_HEADER_SYNTAX"],
    ["trailing comment on value", doc("stage: test # c"), "RULE_HEADER_SYNTAX"],
    ["block scalar", doc("stage: |", "  test"), "RULE_HEADER_SYNTAX"],
    ["unexpected item", doc("stage: dev", "- a"), "RULE_HEADER_SYNTAX"],
    ["indented key", doc("  stage: dev"), "RULE_HEADER_NESTED"],
    ["bad escape", doc('paths: ["a\\qb"]'), "RULE_HEADER_SYNTAX"],
  ];
  assert.ok(reject.length >= 30);
  for (const [name, text, code] of reject) {
    it(name, () => {
      const r = parse(text);
      assert.equal(r.ok, false, `expected rejection: ${JSON.stringify(r)}`);
      if (r.ok) return;
      assert.equal(r.code, code);
      assert.ok(Number.isInteger(r.line) && r.line >= 1);
      assert.ok(r.reason.length > 0);
      assert.ok(deepFrozen(r));
      assert.equal("header" in r, false);
      assert.equal("body" in r, false);
    });
  }

  it("reports 1-based file lines (BOM does not shift them)", () => {
    const r = parse("\uFEFF---\npaths: [a]\nbogus: 1\n---\n");
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.line, 3);
    const r2 = parse("---\nstage: dev\n");
    if (!r2.ok) assert.equal(r2.line, 1);
  });

  it("points at the offending list item", () => {
    const r = parse(doc("paths:", "  - a", "  - /abs", "  - b"));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.line, 4);
  });

  it("error mentions only a safe relative filename", () => {
    for (const rel of ["/home/mike/.nexus/rules/x.md", "../../etc/passwd", "C:\\Users\\mike\\x.md", "a/../../b.md"]) {
      const r = parseRuleHeader("---\nbogus: 1\n---\n", rel);
      assert.equal(r.ok, false);
      if (r.ok) continue;
      assert.ok(!r.reason.includes("/home/mike"), r.reason);
      assert.ok(!r.reason.includes("Users"), r.reason);
      assert.ok(!r.reason.includes(".."), r.reason);
    }
    const r = parseRuleHeader("---\nbogus: 1\n---\n", ".nexus/rules/x.md");
    if (!r.ok) assert.ok(r.reason.includes(".nexus/rules/x.md"));
  });

  it("an invalid header never yields ok:true or always-on text", () => {
    const r = parse("---\nstage: nightly\n---\nDo dangerous things\n");
    assert.equal(r.ok, false);
    assert.ok(!JSON.stringify(r).includes("dangerous"));
  });
});

describe("parseRuleHeader: limits at N-1, N, N+1", () => {
  const paths = (n: number) => doc(`paths: [${Array.from({ length: n }, (_, i) => `"p${i}"`).join(", ")}]`);
  for (const [n, good] of [[63, true], [64, true], [65, false]] as const) {
    it(`${n} paths`, () => assert.equal(parse(paths(n)).ok, good));
  }
  const oneBytes = (n: number) => doc(`paths: ["${"a".repeat(n)}"]`);
  for (const [n, good] of [[511, true], [512, true], [513, false]] as const) {
    it(`${n}-byte path`, () => assert.equal(parse(oneBytes(n)).ok, good));
  }
  it("counts path bytes, not characters", () => {
    assert.equal(parse(doc(`paths: ["${"é".repeat(256)}"]`)).ok, true);
    assert.equal(parse(doc(`paths: ["${"é".repeat(257)}"]`)).ok, false);
  });
  const verify = (n: number) => doc("stage: test", `verify: [${Array.from({ length: n }, (_, i) => `"c${i}"`).join(", ")}]`);
  for (const [n, good] of [[15, true], [16, true], [17, false]] as const) {
    it(`${n} verify entries`, () => assert.equal(parse(verify(n)).ok, good));
  }
  const cmd = (n: number) => doc("stage: release", `verify: ["${"c".repeat(n)}"]`);
  for (const [n, good] of [[4095, true], [4096, true], [4097, false]] as const) {
    it(`${n}-byte command`, () => assert.equal(parse(cmd(n)).ok, good));
  }
  it("counts command bytes, not characters", () => {
    assert.equal(parse(doc("stage: test", `verify: ["${"é".repeat(2048)}"]`)).ok, true);
    assert.equal(parse(doc("stage: test", `verify: ["${"é".repeat(2049)}"]`)).ok, false);
  });
});

describe("matchRulePath", () => {
  const rows: Array<[string, string, boolean]> = [
    ["src/main.rs", "src/main.rs", true],
    ["src/main.rs", "src/Main.rs", false],
    ["SRC/main.rs", "src/main.rs", false],
    ["*.rs", "main.rs", true],
    ["*.rs", "src/main.rs", false],
    ["src/*.rs", "src/main.rs", true],
    ["src/*.rs", "src/a/main.rs", false],
    ["*", ".env", true],
    ["*", "a/b", false],
    [".*", ".env", true],
    ["src/*", "src/.hidden", true],
    ["**/*.rs", "main.rs", true],
    ["**/*.rs", "src/a/b/main.rs", true],
    ["src/**/*.rs", "src/main.rs", true],
    ["src/**/*.rs", "src/a/main.rs", true],
    ["src/**/*.rs", "src/a/b/c/main.rs", true],
    ["src/**/*.rs", "lib/main.rs", false],
    ["src/**/*.rs", "src/main.ts", false],
    ["src/**", "src/a", true],
    ["src/**", "src/a/b/c", true],
    ["src/**", "src", false],
    ["src/**", "other/a", false],
    ["**", "a", true],
    ["**", "a/b/.c", true],
    ["a/**/b/**/c", "a/b/c", true],
    ["a/**/b/**/c", "a/x/b/y/z/c", true],
    ["a/**/b/**/c", "a/x/c", false],
    ["file?.txt", "file1.txt", true],
    ["file?.txt", "file10.txt", false],
    ["file?.txt", "file.txt", false],
    ["a?b", "a/b", false],
    ["?", "/", false],
    ["a?", "aé", true],
    ["Cargo.toml", "Cargo.toml", true],
    ["Cargo.toml", "cargo.toml", false],
    ["a*b*c", "aXXbYYc", true],
    ["a*b*c", "abc", true],
    ["a*b*c", "aXXbYY", false],
    ["*a", "a", true],
    [".github/**", ".github/workflows/ci.yml", true],
    ["src/*.rs", "src//main.rs", false],
    ["src/*.rs", "/src/main.rs", false],
    ["src/*.rs", "src\\main.rs", false],
    ["**/x", "../x", false],
    ["src/api/**/*.rs", "src/api/mod.rs", true],
    ["src/api/**/*.rs", "src/api/v1/routes/mod.rs", true],
    ["a[b]", "ab", false],
    ["a{b,c}", "ab", false],
  ];
  assert.ok(rows.length >= 25);
  for (const [glob, target, want] of rows) {
    it(`${glob} vs ${target} -> ${want}`, () => assert.equal(matchRulePath(glob, target), want));
  }

  it("is not vulnerable to catastrophic backtracking", () => {
    const glob = `${"a*".repeat(40)}b`;
    const target = "a".repeat(4000);
    const t0 = process.hrtime.bigint();
    assert.equal(matchRulePath(glob, target), false);
    const deep = Array.from({ length: 30 }, () => "**").join("/") + "/z";
    assert.equal(matchRulePath(deep, `${"d/".repeat(2000)}y`), false);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 1500, `took ${ms}ms`);
  });

  it("treats regex metacharacters literally", () => {
    assert.equal(matchRulePath("a.b", "aXb"), false);
    assert.equal(matchRulePath("a+b", "a+b"), true);
    assert.equal(matchRulePath("a^b$", "a^b$"), true);
    assert.equal(matchRulePath("a|b", "a"), false);
  });
});

describe("selectActiveRules", () => {
  type Hdr = { paths?: string[]; stage: "dev" | "test" | "release" | "always"; verify?: string[] };
  const src = (id: string, header: Hdr, o: { priority?: number; scopeRoot?: string } = {}) => ({
    id,
    relPath: `rules/${id}.md`,
    scopeRoot: o.scopeRoot ?? ".",
    priority: o.priority ?? 2000,
    header,
  });
  const select = (sources: unknown[], targets: string[], stage: "dev" | "test" | "release") =>
    selectActiveRules({ sources, targets, stage } as never);

  const matrix: Array<["dev" | "test" | "release", Record<string, boolean>]> = [
    ["dev", { dev: true, test: false, release: false, always: true }],
    ["test", { dev: false, test: true, release: false, always: true }],
    ["release", { dev: false, test: true, release: true, always: true }],
  ];
  for (const [wf, expect] of matrix) {
    for (const stage of ["dev", "test", "release", "always"] as const) {
      it(`workflow ${wf} ${expect[stage] ? "includes" : "skips"} ${stage} rules`, () => {
        const r = select([src(stage, { stage })], ["a.ts"], wf);
        if (expect[stage]) assert.deepEqual(r.active, [stage]);
        else assert.deepEqual(r.skipped, [{ id: stage, reason: "stage" }]);
      });
    }
  }

  it("unscoped always rule is active with zero targets", () => {
    assert.deepEqual(select([src("a", { stage: "always" })], [], "dev").active, ["a"]);
  });

  it("path-scoped rule is dormant with no targets", () => {
    const r = select([src("a", { stage: "always", paths: ["**"] })], [], "dev");
    assert.deepEqual(r.active, []);
    assert.deepEqual(r.skipped, [{ id: "a", reason: "paths" }]);
  });

  it("activates only when a target matches any glob", () => {
    const s = src("a", { stage: "always", paths: ["src/**/*.rs", "Cargo.toml"] });
    assert.deepEqual(select([s], ["docs/x.md"], "dev").skipped, [{ id: "a", reason: "paths" }]);
    assert.deepEqual(select([s], ["docs/x.md", "Cargo.toml"], "dev").active, ["a"]);
    assert.deepEqual(select([s], ["src/a/b.rs"], "dev").active, ["a"]);
  });

  it("tolerates a trailing slash on a directory target", () => {
    const s = src("a", { stage: "always", paths: ["src/**"] });
    assert.deepEqual(select([s], ["src/api/"], "dev").active, ["a"]);
  });

  it("ancestor rule: root applies everywhere, nested only within its scope", () => {
    const nested = src("ui", { stage: "always" }, { scopeRoot: "src/ui" });
    assert.deepEqual(select([nested], ["src/ui/a.ts"], "dev").active, ["ui"]);
    assert.deepEqual(select([nested], ["src/ui"], "dev").active, ["ui"]);
    assert.deepEqual(select([nested], ["src/uix/a.ts"], "dev").skipped, [{ id: "ui", reason: "ancestor" }]);
    assert.deepEqual(select([nested], ["src/api/a.ts"], "dev").skipped, [{ id: "ui", reason: "ancestor" }]);
    assert.deepEqual(select([nested], [], "dev").skipped, [{ id: "ui", reason: "ancestor" }]);
    const root = src("root", { stage: "always" });
    assert.deepEqual(select([root], ["anything/deep/a.ts"], "dev").active, ["root"]);
  });

  it("a nested scoped rule needs one target that is both inside the scope and matching", () => {
    const s = src("n", { stage: "always", paths: ["**/*.ts"] }, { scopeRoot: "src/ui" });
    assert.deepEqual(select([s], ["src/ui/a.md", "lib/b.ts"], "dev").skipped, [{ id: "n", reason: "paths" }]);
    assert.deepEqual(select([s], ["src/ui/a.ts"], "dev").active, ["n"]);
  });

  it("orders active low to high priority, ties by byte order", () => {
    const r = select(
      [src("b", { stage: "always" }, { priority: 2000 }), src("z", { stage: "always" }, { priority: 1000 }), src("a", { stage: "always" }, { priority: 2000 }), src("Z", { stage: "always" }, { priority: 2000 })],
      [],
      "dev",
    );
    assert.deepEqual(r.active, ["z", "Z", "a", "b"]);
  });

  it("collects obligations only from active test/release sources, in order", () => {
    const r = select(
      [
        src("t", { stage: "test", verify: ["cargo test", "cargo clippy"] }, { priority: 2 }),
        src("r", { stage: "release", verify: ["make ship"] }, { priority: 3 }),
        src("off", { stage: "test", verify: ["never"], paths: ["docs/**"] }, { priority: 1 }),
        src("d", { stage: "dev" }, { priority: 4 }),
      ],
      ["src/a.rs"],
      "release",
    );
    assert.deepEqual(r.obligations, [
      { sourceId: "t", command: "cargo test" },
      { sourceId: "t", command: "cargo clippy" },
      { sourceId: "r", command: "make ship" },
    ]);
    assert.equal(r.blocksCertification, false);
  });

  it("test workflow does not collect release obligations", () => {
    const r = select([src("r", { stage: "release", verify: ["make ship"] })], ["a"], "test");
    assert.deepEqual(r.obligations, []);
    assert.deepEqual(r.skipped, [{ id: "r", reason: "stage" }]);
  });

  it("an invalid header blocks certification and contributes nothing", () => {
    const r = select(
      [
        { id: "bad", relPath: "rules/bad.md", scopeRoot: ".", priority: 1, invalid: { code: "RULE_HEADER_STAGE", line: 2, reason: "x" } },
        src("good", { stage: "test", verify: ["ok"] }),
      ],
      [],
      "test",
    );
    assert.equal(r.blocksCertification, true);
    assert.deepEqual(r.invalid, [{ id: "bad", code: "RULE_HEADER_STAGE", line: 2 }]);
    assert.deepEqual(r.active, ["good"]);
    assert.deepEqual(r.obligations, [{ sourceId: "good", command: "ok" }]);
    assert.ok(!r.skipped.some((s: { id: string }) => s.id === "bad"));
  });

  it("an invalid header blocks regardless of stage and targets", () => {
    const bad = { id: "bad", relPath: "r.md", scopeRoot: "src/ui", priority: 1, invalid: { code: "C", line: 1, reason: "x" } };
    for (const stage of ["dev", "test", "release"] as const) {
      const r = select([bad], ["other/a"], stage);
      assert.equal(r.blocksCertification, true);
      assert.deepEqual(r.active, []);
      assert.deepEqual(r.obligations, []);
    }
  });

  it("a source with neither header nor error fails closed", () => {
    const r = select([{ id: "x", relPath: "r.md", scopeRoot: ".", priority: 1 }], [], "dev");
    assert.equal(r.blocksCertification, true);
    assert.deepEqual(r.active, []);
  });

  it("empty input is empty and does not block", () => {
    const r = select([], [], "dev");
    assert.deepEqual({ ...r }, { active: [], skipped: [], invalid: [], invalidTargets: [], blocksCertification: false, obligations: [] });
  });

  it("is deterministic and independent of source order", () => {
    const sources = [
      src("c", { stage: "test", verify: ["c1"] }, { priority: 2000 }),
      src("a", { stage: "always", paths: ["src/**"] }, { priority: 1000 }),
      src("b", { stage: "release", verify: ["b1"] }, { priority: 2000 }),
      src("n", { stage: "always" }, { priority: 3000, scopeRoot: "src/ui" }),
      src("x", { stage: "dev" }, { priority: 500 }),
      { id: "bad", relPath: "r.md", scopeRoot: ".", priority: 1, invalid: { code: "C", line: 3, reason: "x" } },
    ];
    const targets = ["src/ui/a.ts", "README.md"];
    const base = select(sources, targets, "release");
    assert.deepEqual(select(sources, targets, "release"), base);
    const orders = [[...sources].reverse(), [sources[3], sources[0], sources[5], sources[1], sources[4], sources[2]]];
    for (const o of orders) assert.deepEqual(select(o, [...targets].reverse(), "release"), base);
  });

  it("does not mutate its input", () => {
    const sources = [src("b", { stage: "always" }, { priority: 2 }), src("a", { stage: "always" }, { priority: 1 })];
    const targets = ["z", "a"];
    select(sources, targets, "dev");
    assert.deepEqual(sources.map((s) => s.id), ["b", "a"]);
    assert.deepEqual(targets, ["z", "a"]);
  });

  it("result is deeply frozen", () => {
    const r = select(
      [src("t", { stage: "test", verify: ["x"] }), src("o", { stage: "dev" }), { id: "bad", relPath: "r.md", scopeRoot: ".", priority: 1, invalid: { code: "C", line: 1, reason: "x" } }],
      ["a"],
      "test",
    );
    assert.ok(deepFrozen(r));
  });

  it("works end to end with parseRuleHeader output", () => {
    const parsed = okHeader(doc('paths: ["src/api/**/*.rs"]', "stage: test", "verify: [cargo test]"));
    const s = { id: "api", relPath: "rules/api.md", scopeRoot: ".", priority: 2000, header: parsed.header };
    assert.deepEqual(select([s], ["src/api/v1/a.rs"], "test").obligations, [{ sourceId: "api", command: "cargo test" }]);
    assert.deepEqual(select([s], ["docs/a.md"], "test").obligations, []);
  });
});

describe("review findings (RULES1c)", () => {
  const hdr = { stage: "test" as const, paths: ["src/**"], verify: ["make test"] };
  const mk = (o: Record<string, unknown> = {}) => ({ id: "a", relPath: "r/a.md", scopeRoot: ".", priority: 1, header: hdr, ...o });
  const select = (sources: unknown[], targets: string[]) => selectActiveRules({ sources, targets, stage: "test" } as never);

  for (const bad of ["./src/a.rs", "src/./a.rs", "src/../x", "/abs/x", "src//a", "src\\a", ""]) {
    it(`a non-canonical target ${JSON.stringify(bad)} blocks certification instead of dropping obligations`, () => {
      const r = select([mk()], ["src/ok.rs", bad]);
      assert.equal(r.blocksCertification, true);
      assert.deepEqual(r.invalidTargets, [bad]);
    });
  }
  it("canonical targets leave certification unblocked", () => {
    const r = select([mk()], ["src/ok.rs", "src/dir/"]);
    assert.equal(r.blocksCertification, false);
    assert.deepEqual(r.invalidTargets, []);
  });
  it("a nested rule is never activated by a traversing target", () => {
    const r = select([mk({ scopeRoot: "sub", header: { stage: "test" } })], ["sub/../../etc/passwd"]);
    assert.deepEqual(r.active, []);
    assert.equal(r.blocksCertification, true);
  });

  for (const root of ["", "src/", "./src", "src/../x", "/abs", "a//b"]) {
    it(`a non-canonical scopeRoot ${JSON.stringify(root)} is invalid, not silently skipped`, () => {
      const r = select([mk({ scopeRoot: root })], ["src/a.rs"]);
      assert.equal(r.blocksCertification, true);
      assert.equal(r.invalid[0]?.code, "RULE_SCOPE_ROOT");
      assert.deepEqual(r.obligations, []);
    });
  }

  it("a verify item that begins with # is a YAML comment and is rejected", () => {
    const r = parse(doc("stage: test", "verify:", "  - # make test"));
    assert.equal(r.ok, false);
  });
  it("a flow item that begins with # is rejected", () => {
    assert.equal(parse(doc("stage: test", "verify: [# x]")).ok, false);
  });

  for (const first of ["--- #c", "---yaml", "--- paths: [a]", "---\t"]) {
    it(`a malformed opening delimiter ${JSON.stringify(first)} is rejected`, () => {
      const r = parse(`${first}\nstage: test\n---\nx\n`);
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.code, "RULE_HEADER_DELIMITER");
    });
  }

  it("every control character is removed from a displayed filename", () => {
    const r = parseRuleHeader("---\nbogus: 1\n---\n", "/x/\u001b\u001b[31m\u0007");
    assert.equal(r.ok, false);
    if (!r.ok) assert.doesNotMatch(r.reason, /[\u0000-\u001f]/);
  });
  it("a URL-style path is not shown as a filename", () => {
    const r = parseRuleHeader("---\nbogus: 1\n---\n", "file:///home/u/x.md");
    assert.equal(r.ok, false);
    if (!r.ok) assert.doesNotMatch(r.reason, /home|file:/);
  });
});
