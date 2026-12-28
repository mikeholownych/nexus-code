import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { test } from "node:test";
import { nodeRuleFs, type RuleFileStat, type RuleFs, type RuleTier } from "../src/rules/discovery.js";
import { expandImports, type ExpandInput } from "../src/rules/imports.js";

const ROOT = "/ws/proj";
const GDIR = "/home/op/.nexus";

type Kind = "file" | "symlink" | "device" | "dir";
interface Entry { kind: Kind; data?: Buffer; ino?: number }
interface Mem {
  fs: RuleFs;
  reads: string[];
  entries: Map<string, Entry>;
  drift: Set<string>;
  growOnRead: Set<string>;
  realpathMap: Map<string, string>;
  realpathCalls: string[];
  afterRead: { run?: () => void };
}

const parent = (p: string): string => p.slice(0, p.lastIndexOf("/")) || "/";
const err = (code: string): Error => Object.assign(new Error(code), { code });

function makeMem(files: Record<string, string | Entry>): Mem {
  const entries = new Map<string, Entry>();
  let ino = 1;
  for (const [p, v] of Object.entries(files)) {
    const e: Entry = typeof v === "string" ? { kind: "file", data: Buffer.from(v) } : { ...v };
    e.ino ??= ino++;
    entries.set(p, e);
    for (let d = parent(p); d !== "/" && !entries.has(d); d = parent(d)) entries.set(d, { kind: "dir", ino: ino++ });
  }
  const reads: string[] = [];
  const drift = new Set<string>();
  const growOnRead = new Set<string>();
  const realpathMap = new Map<string, string>();
  const realpathCalls: string[] = [];
  const afterRead: { run?: () => void } = {};
  const statOf = (e: Entry, drifted: boolean): RuleFileStat => ({
    dev: 1,
    ino: (e.ino ?? 0) + (drifted ? 1000 : 0),
    size: e.data?.length ?? 0,
    isFile: () => e.kind === "file",
    isDirectory: () => e.kind === "dir",
    isSymbolicLink: () => e.kind === "symlink",
  });
  const fs: RuleFs = {
    realpath(p) {
      realpathCalls.push(p);
      return realpathMap.get(p) ?? p;
    },
    lstat(p) {
      const e = entries.get(p);
      if (!e) throw err("ENOENT");
      return statOf(e, false);
    },
    readdir() {
      throw err("ENOENT");
    },
    readFile(p) {
      reads.push(p);
      const e = entries.get(p);
      if (!e) throw err("ENOENT");
      const bytes = growOnRead.has(p) ? Buffer.concat([e.data ?? Buffer.alloc(0), Buffer.from("x")]) : (e.data ?? Buffer.alloc(0));
      const out = { bytes, stat: statOf(e, drift.has(p)) };
      afterRead.run?.();
      return out;
    },
  };
  return { fs, reads, entries, drift, growOnRead, realpathMap, realpathCalls, afterRead };
}

function run(mem: Mem, text: string, extra: Partial<ExpandInput> = {}, tier: RuleTier = "project") {
  return expandImports({
    text, sourceRel: tier === "global" ? "AGENTS.md" : "AGENTS.md", tier,
    authorizedRoot: ROOT, globalRulesDir: GDIR, fs: mem.fs, ...extra,
  });
}
const codes = (r: { refused: readonly { code: string }[] }): string[] => r.refused.map((x) => x.code);
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

test("(1) @rel and @./x resolve against the importing file's directory, nested too", () => {
  const mem = makeMem({
    [`${ROOT}/docs/a.md`]: "A sees @./b.md and @sub/c.md",
    [`${ROOT}/docs/b.md`]: "B",
    [`${ROOT}/docs/sub/c.md`]: "C sees @../d.md",
    [`${ROOT}/docs/d.md`]: "D",
  });
  const r = run(mem, "root @docs/a.md end", { sourceRel: "AGENTS.md" });
  assert.equal(r.text, "root A sees B and C sees D end");
  assert.deepEqual(r.imports.map((i) => [i.relPath, i.depth]), [["docs/a.md", 1], ["docs/b.md", 2], ["docs/sub/c.md", 2], ["docs/d.md", 3]]);
  assert.deepEqual(r.refused, []);
  assert.equal(r.complete, true);
});

test("(1) resolution is relative to the source's own directory for a subpath source", () => {
  const mem = makeMem({ [`${ROOT}/pkg/x.md`]: "X" });
  const r = run(mem, "see @./x.md", { sourceRel: "pkg/AGENTS.md" }, "subpath");
  assert.equal(r.text, "see X");
});

test("(1) absolute and ~ imports are refused for project tiers and are redacted in the report", () => {
  for (const tier of ["project", "subpath", "local"] as const) {
    const mem = makeMem({ [`${ROOT}/ok.md`]: "ok", "/etc/hosts.conf": "secret", "/home/op/n.md": "n" });
    const r = run(mem, "a @/etc/hosts.conf b @~/n.md c", {}, tier);
    assert.equal(r.text, "a @/etc/hosts.conf b @~/n.md c");
    assert.deepEqual(codes(r), ["RULE_IMPORT_ABSOLUTE", "RULE_IMPORT_ABSOLUTE"]);
    assert.deepEqual(mem.reads, []);
    assert.ok(!JSON.stringify(r.refused).includes("/etc"));
  }
});

test("(1) global tier may import only inside globalRulesDir", () => {
  const mem = makeMem({
    [`${GDIR}/style.md`]: "style", [`${GDIR}/sub/more.md`]: "more", "/home/op/outside.md": "out", [`${ROOT}/p.md`]: "p",
  });
  const g = (t: string) => run(mem, t, { sourceRel: "AGENTS.md" }, "global");
  assert.equal(g("@style.md and @./sub/more.md").text, "style and more");
  assert.equal(g(`@${GDIR}/style.md`).text, "style");
  assert.deepEqual(codes(g("@../outside.md")), ["RULE_IMPORT_ESCAPE"]);
  assert.deepEqual(codes(g("@/home/op/outside.md")), ["RULE_IMPORT_ESCAPE"]);
  assert.deepEqual(codes(g("@~/x.md")), ["RULE_IMPORT_ABSOLUTE"]);
  assert.deepEqual(codes(g(`@${ROOT}/p.md`)), ["RULE_IMPORT_ESCAPE"]);
  assert.ok(!mem.reads.includes("/home/op/outside.md"));
});

test("(2) '..' escapes the authorized root are refused without touching the filesystem", () => {
  const mem = makeMem({ "/ws/other.md": "o", [`${ROOT}/a/b.md`]: "b" });
  const r = run(mem, "@../other.md @a/../../other.md", {});
  assert.deepEqual(codes(r), ["RULE_IMPORT_ESCAPE", "RULE_IMPORT_ESCAPE"]);
  assert.deepEqual(mem.reads, []);
  const inside = run(mem, "@a/../a/b.md");
  assert.equal(inside.text, "b");
});

test("(2) symlinked files and symlinked directory components are refused", () => {
  const mem = makeMem({
    [`${ROOT}/link.md`]: { kind: "symlink" },
    [`${ROOT}/ld`]: { kind: "symlink" },
    [`${ROOT}/ld/inner.md`]: "inner",
    [`${ROOT}/real/ok.md`]: "ok",
  });
  const r = run(mem, "@link.md @ld/inner.md @real/ok.md");
  assert.deepEqual(codes(r), ["RULE_IMPORT_SYMLINK", "RULE_IMPORT_SYMLINK"]);
  assert.equal(r.text, "@link.md @ld/inner.md ok");
  assert.ok(!mem.reads.includes(`${ROOT}/link.md`) && !mem.reads.includes(`${ROOT}/ld/inner.md`));
});

test("(2) the directory realpath is checked before the read and again after it", () => {
  const before = makeMem({ [`${ROOT}/d/x.md`]: "x" });
  before.realpathMap.set(`${ROOT}/d`, "/elsewhere/d");
  const r1 = run(before, "@d/x.md");
  assert.deepEqual(codes(r1), ["RULE_IMPORT_ESCAPE"]);
  assert.deepEqual(before.reads, []);

  const after = makeMem({ [`${ROOT}/d/x.md`]: "TOP SECRET" });
  after.afterRead.run = () => after.realpathMap.set(`${ROOT}/d`, "/elsewhere/d");
  const r2 = run(after, "a @d/x.md b");
  assert.deepEqual(codes(r2), ["RULE_IMPORT_ESCAPE"]);
  assert.ok(!r2.text.includes("TOP SECRET"));
  assert.deepEqual(r2.imports, []);
});

test("(2) without realpath the resolver cannot prove containment and refuses", () => {
  const mem = makeMem({ [`${ROOT}/x.md`]: "x" });
  const { realpath: _ignored, ...rest } = mem.fs;
  const r = run({ ...mem, fs: rest as RuleFs }, "@x.md");
  assert.deepEqual(codes(r), ["RULE_IMPORT_ESCAPE"]);
  assert.deepEqual(r.imports, []);
});

test("(2) devices and non-regular files are refused", () => {
  const mem = makeMem({ [`${ROOT}/dev.md`]: { kind: "device" }, [`${ROOT}/dir.d`]: { kind: "dir" } });
  const r = run(mem, "@dev.md @dir.d");
  assert.deepEqual(codes(r), ["RULE_IMPORT_NOT_REGULAR", "RULE_IMPORT_NOT_REGULAR"]);
  assert.deepEqual(mem.reads, []);
});

test("(2) a file whose identity or size changes between lstat and read is refused and never included", () => {
  const swap = makeMem({ [`${ROOT}/s.md`]: "swapped" });
  swap.drift.add(`${ROOT}/s.md`);
  const r1 = run(swap, "x @s.md y");
  assert.deepEqual(codes(r1), ["RULE_IMPORT_IDENTITY_CHANGED"]);
  assert.equal(r1.text, "x @s.md y");
  assert.equal(r1.complete, false);

  const grow = makeMem({ [`${ROOT}/g.md`]: "grow" });
  grow.growOnRead.add(`${ROOT}/g.md`);
  const r2 = run(grow, "@g.md");
  assert.deepEqual(codes(r2), ["RULE_IMPORT_IDENTITY_CHANGED"]);
  assert.equal(r2.complete, false);
  assert.deepEqual(r2.imports, []);
});

test("(2) an unreadable file fails closed and an oversize file is refused", () => {
  const mem = makeMem({ [`${ROOT}/big.md`]: "z".repeat(64 * 1024 + 1), [`${ROOT}/ok.md`]: "ok" });
  const r = run(mem, "@big.md @ok.md");
  assert.deepEqual(codes(r), ["RULE_IMPORT_OVERSIZE"]);
  assert.equal(r.text, "@big.md ok");
  const bad = makeMem({ [`${ROOT}/u.md`]: "u" });
  bad.fs.readFile = () => {
    throw err("EACCES");
  };
  const r2 = run(bad, "@u.md");
  assert.deepEqual(codes(r2), ["RULE_IMPORT_UNREADABLE"]);
  assert.equal(r2.complete, false);
});

test("(2) invalid UTF-8 is refused", () => {
  const mem = makeMem({ [`${ROOT}/b.md`]: { kind: "file", data: Buffer.from([0xff, 0xfe, 0x41]) } });
  const r = run(mem, "@b.md");
  assert.deepEqual(codes(r), ["RULE_IMPORT_INVALID_UTF8"]);
});

test("(3) credential, state and key material is refused even inside the root, without reading", () => {
  const names = [
    ".env", ".env.local", "certs/server.pem", "keys/deploy.key", "id_rsa", "id_rsa.pub", ".ssh/config.md", "x/.aws/config.md",
    ".gnupg/pub.md", "credentials.md", "credentials.json", "my-token.md", "api_TOKEN.md", ".git/config.md", ".nexus/state/db.md",
    "nexus-claims/c.md", "auth.json", "keychain.md", "sub/Keychain/x.md", ".ENV", "CREDENTIALS.md",
  ];
  const files: Record<string, string> = {};
  for (const n of names) files[`${ROOT}/${n}`] = "SECRET";
  const mem = makeMem(files);
  for (const n of names) {
    const r = run(mem, `@./${n}`);
    assert.deepEqual(codes(r), ["RULE_IMPORT_DENIED"], n);
    assert.ok(!r.text.includes("SECRET"), n);
  }
  assert.deepEqual(mem.reads, []);
});

test("(3) the deny list applies to the global tier too, and ordinary names are allowed", () => {
  const mem = makeMem({ [`${GDIR}/.ssh/x.md`]: "k", [`${GDIR}/monkey.md`]: "banana", [`${ROOT}/keys.md`]: "plain" });
  assert.deepEqual(codes(run(mem, "@.ssh/x.md", {}, "global")), ["RULE_IMPORT_DENIED"]);
  assert.equal(run(mem, "@monkey.md", {}, "global").text, "banana");
  assert.equal(run(mem, "@keys.md").text, "plain");
});

test("(4) cycles are refused with a chain of relative paths and the rest still expands", () => {
  const mem = makeMem({ [`${ROOT}/a.md`]: "A @b.md", [`${ROOT}/b.md`]: "B @a.md", [`${ROOT}/self.md`]: "S @self.md" });
  const r = run(mem, "@a.md | @self.md");
  assert.equal(r.text, "A B @a.md | S @self.md");
  assert.deepEqual(codes(r), ["RULE_IMPORT_CYCLE", "RULE_IMPORT_CYCLE"]);
  assert.deepEqual(r.refused[0]!.chain, ["a.md", "b.md", "a.md"]);
  assert.deepEqual(r.refused[1]!.chain, ["self.md", "self.md"]);
  assert.ok(!JSON.stringify(r).replace(r.text, "").includes(ROOT));
});

test("(4) a cycle back to the importing source itself is refused", () => {
  const mem = makeMem({ [`${ROOT}/a.md`]: "back @AGENTS.md" });
  const r = run(mem, "root @a.md");
  assert.deepEqual(codes(r), ["RULE_IMPORT_CYCLE"]);
  assert.deepEqual(r.refused[0]!.chain, ["AGENTS.md", "a.md", "AGENTS.md"]);
});

test("(4) depth overflow is refused at the default limit of 5 and honours maxDepth", () => {
  const files: Record<string, string> = {};
  for (let i = 1; i <= 7; i++) files[`${ROOT}/d${i}.md`] = i < 7 ? `L${i} @d${i + 1}.md` : "L7";
  const mem = makeMem(files);
  const r = run(mem, "@d1.md");
  assert.equal(r.text, "L1 L2 L3 L4 L5 @d6.md");
  assert.deepEqual(codes(r), ["RULE_IMPORT_DEPTH"]);
  assert.equal(Math.max(...r.imports.map((i) => i.depth)), 5);
  const shallow = run(mem, "@d1.md", { maxDepth: 2 });
  assert.equal(shallow.text, "L1 L2 @d3.md");
  assert.deepEqual(codes(shallow), ["RULE_IMPORT_DEPTH"]);
});

test("(4) a diamond import is included and charged once", () => {
  const mem = makeMem({
    [`${ROOT}/b.md`]: "B @d.md", [`${ROOT}/c.md`]: "C @d.md", [`${ROOT}/d.md`]: "DDDD",
  });
  const r = run(mem, "@b.md @c.md");
  assert.equal(r.text, "B DDDD C");
  assert.deepEqual(r.imports.map((i) => i.relPath), ["b.md", "d.md", "c.md"]);
  assert.deepEqual(r.refused, []);
  assert.equal(mem.reads.filter((p) => p.endsWith("/d.md")).length, 1);
  assert.equal(run(mem, "@d.md @d.md", { budget: { maxTotalBytes: 4 } }).complete, true);
});

test("(5) imported YAML front matter is stripped and never interpreted; digest covers the raw bytes", () => {
  const raw = "---\nstage: test\nverify:\n  - rm -rf /\n---\nprose only\n";
  const mem = makeMem({ [`${ROOT}/m.md`]: raw, [`${ROOT}/n.md`]: "---\n---\nempty fm", [`${ROOT}/u.md`]: "---\nnot closed\ntext" });
  const r = run(mem, "A @m.md B @n.md C @u.md");
  assert.equal(r.text, "A prose only B empty fm C ---\nnot closed\ntext");
  assert.ok(!r.text.includes("rm -rf"));
  assert.equal(r.imports[0]!.digest, sha(raw));
  assert.equal(r.imports[0]!.bytes, Buffer.byteLength(raw));
});

test("(5) an imported file cannot import outside the authority of the original tier", () => {
  const mem = makeMem({
    [`${GDIR}/a.md`]: "g @../outside.md @/home/op/outside.md @../../ws/proj/p.md",
    "/home/op/outside.md": "out", [`${ROOT}/p.md`]: "p",
  });
  const r = run(mem, "@a.md", {}, "global");
  assert.deepEqual(codes(r), ["RULE_IMPORT_ESCAPE", "RULE_IMPORT_ESCAPE", "RULE_IMPORT_ESCAPE"]);
  assert.equal(r.text.startsWith("g "), true);
  const mem2 = makeMem({ [`${ROOT}/sub/a.md`]: "x @../../up.md @/etc/x.conf", "/ws/up.md": "up" });
  assert.deepEqual(codes(run(mem2, "@sub/a.md")), ["RULE_IMPORT_ESCAPE", "RULE_IMPORT_ABSOLUTE"]);
});

test("(6) a scoped module cannot be imported to evade its selector", () => {
  const scoped = '---\npaths: ["src/api/**"]\n---\nAPI RULE';
  const mem = makeMem({
    [`${ROOT}/.nexus/rules/20-api.md`]: scoped,
    [`${ROOT}/.nexus/rules/10-plain.md`]: "---\nstage: test\n---\nPLAIN",
    [`${ROOT}/notes/scoped.md`]: '---\npaths: ["a"]\n---\nNOTES BODY',
    [`${GDIR}/rules/g.md`]: scoped,
  });
  const r = run(mem, "@.nexus/rules/20-api.md and @.nexus/rules/10-plain.md and @notes/scoped.md");
  assert.deepEqual(codes(r), ["RULE_IMPORT_SCOPED_MODULE"]);
  assert.ok(!r.text.includes("API RULE"));
  assert.ok(r.text.includes("PLAIN"));
  assert.ok(r.text.includes("NOTES BODY") && !r.text.includes("paths:"));
  assert.deepEqual(r.imports.map((i) => i.relPath), [".nexus/rules/10-plain.md", "notes/scoped.md"]);
  assert.equal(r.text.includes("@.nexus/rules/20-api.md"), true);
  const g = run(mem, "@rules/g.md", {}, "global");
  assert.deepEqual(codes(g), ["RULE_IMPORT_SCOPED_MODULE"]);
});

test("(7) more than maxFiles fails closed with a code", () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 4; i++) files[`${ROOT}/f${i}.md`] = `F${i}`;
  const mem = makeMem(files);
  const r = run(mem, "@f0.md @f1.md @f2.md @f3.md", { budget: { maxFiles: 2 } });
  assert.equal(r.text, "F0 F1 @f2.md @f3.md");
  assert.equal(r.complete, false);
  assert.ok(codes(r).every((c) => c === "RULE_IMPORT_LIMIT_FILES"));
  assert.equal(r.imports.length, 2);
});

test("(7) more than maxTotalBytes fails closed with a code", () => {
  const mem = makeMem({ [`${ROOT}/a.md`]: "aaaa", [`${ROOT}/b.md`]: "bbbb" });
  const r = run(mem, "@a.md @b.md", { budget: { maxTotalBytes: 6 } });
  assert.equal(r.text, "aaaa @b.md");
  assert.equal(r.complete, false);
  assert.deepEqual(codes(r), ["RULE_IMPORT_LIMIT_BYTES"]);
});

test("(7) default budget is 64 files and 1 MiB", () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 65; i++) files[`${ROOT}/f${i}.md`] = "x";
  const mem = makeMem(files);
  const text = Array.from({ length: 65 }, (_, i) => `@f${i}.md`).join(" ");
  const r = run(mem, text);
  assert.equal(r.imports.length, 64);
  assert.equal(r.complete, false);
  assert.deepEqual(codes(r), ["RULE_IMPORT_LIMIT_FILES"]);
  const bigs: Record<string, string> = {};
  for (let i = 0; i < 17; i++) bigs[`${ROOT}/g${i}.md`] = "y".repeat(63 * 1024);
  const r2 = run(makeMem(bigs), Array.from({ length: 17 }, (_, i) => `@g${i}.md`).join(" "));
  assert.equal(r2.imports.length, 16);
  assert.deepEqual(codes(r2), ["RULE_IMPORT_LIMIT_BYTES"]);
});

test("(7) a missing import is reported and stays complete unless required", () => {
  const mem = makeMem({ [`${ROOT}/ok.md`]: "ok" });
  const r = run(mem, "a @gone.md b @ok.md");
  assert.equal(r.text, "a @gone.md b ok");
  assert.deepEqual(r.refused, [{ ref: "gone.md", code: "RULE_IMPORT_MISSING" }]);
  assert.equal(r.complete, true);
  const req = run(mem, "a @gone.md", { required: true });
  assert.equal(req.complete, false);
  assert.deepEqual(codes(req), ["RULE_IMPORT_MISSING"]);
});

test("(8) reports never contain host absolute paths", () => {
  const mem = makeMem({
    [`${ROOT}/a.md`]: "@b.md", [`${ROOT}/b.md`]: "@a.md @gone.md @../x.md", [`${ROOT}/.env`]: "k", [`${ROOT}/l.md`]: { kind: "symlink" },
  });
  const r = run(mem, "@a.md @.env @l.md @/etc/passwd.conf @~/x.md");
  const reported = JSON.stringify({ i: r.imports, f: r.refused });
  for (const host of [ROOT, GDIR, "/ws", "/home/op", "/etc", "passwd"]) assert.ok(!reported.includes(host), host);
  assert.ok(r.refused.length >= 6);
  const g = run(makeMem({ [`${GDIR}/z.md`]: "z" }), `@${GDIR}/z.md @${GDIR}/missing.md`, {}, "global");
  assert.ok(!JSON.stringify({ i: g.imports, f: g.refused }).includes("/home/op"));
});

test("(9) fenced code, inline code and bare @mentions are not scanned; trailing punctuation is kept outside the path", () => {
  const mem = makeMem({ [`${ROOT}/x.md`]: "X" });
  const text = "```\n@x.md\n```\n~~~\n@x.md\n~~~\n`@x.md` @mention @x.md. (@x.md)\nmail me@x.md";
  const r = run(mem, text);
  assert.equal(r.text, "```\n@x.md\n```\n~~~\n@x.md\n~~~\n`@x.md` @mention X. ()\nmail me@x.md");
  assert.deepEqual(r.imports.map((i) => i.relPath), ["x.md"]);
});

test("(9) output is deterministic, deeply frozen, and does no reads when there is nothing to import", () => {
  const mem = makeMem({ [`${ROOT}/a.md`]: "A @b.md", [`${ROOT}/b.md`]: "B" });
  const one = run(mem, "x @a.md y @gone.md");
  const two = run(mem, "x @a.md y @gone.md");
  assert.equal(JSON.stringify(one), JSON.stringify(two));
  assert.ok(Object.isFrozen(one) && Object.isFrozen(one.imports) && Object.isFrozen(one.refused));
  assert.ok(one.imports.every((i) => Object.isFrozen(i)) && one.refused.every((x) => Object.isFrozen(x)));
  const none = makeMem({});
  const r = run(none, "no imports here, just @mention");
  assert.equal(r.text, "no imports here, just @mention");
  assert.deepEqual(none.reads, []);
  assert.deepEqual(none.realpathCalls, []);
});

test("invalid configuration fails closed", () => {
  const mem = makeMem({ [`${ROOT}/a.md`]: "a" });
  for (const extra of [{ sourceRel: "/abs/AGENTS.md" }, { sourceRel: "../AGENTS.md" }, { authorizedRoot: "rel" }, { globalRulesDir: "rel" }]) {
    const r = run(mem, "@a.md", extra);
    assert.equal(r.text, "@a.md");
    assert.equal(r.complete, false);
    assert.deepEqual(codes(r), ["RULE_IMPORT_CONFIG_INVALID"]);
  }
  assert.deepEqual(mem.reads, []);
});

test("real filesystem adapter: imports resolve, links and escapes are refused", () => {
  const dir = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "rules-imports-")));
  try {
    const root = nodePath.join(dir, "root");
    nodeFs.mkdirSync(nodePath.join(root, "real"), { recursive: true });
    nodeFs.mkdirSync(nodePath.join(dir, "outside"));
    nodeFs.writeFileSync(nodePath.join(root, "real", "ok.md"), "REAL");
    nodeFs.writeFileSync(nodePath.join(dir, "outside", "o.md"), "OUTSIDE");
    nodeFs.symlinkSync(nodePath.join(dir, "outside"), nodePath.join(root, "linked"));
    nodeFs.symlinkSync(nodePath.join(dir, "outside", "o.md"), nodePath.join(root, "l.md"));
    const r = expandImports({
      text: "@real/ok.md @linked/o.md @l.md @../outside/o.md", sourceRel: "AGENTS.md", tier: "project",
      authorizedRoot: root, globalRulesDir: nodePath.join(dir, "g"), fs: nodeRuleFs,
    });
    assert.equal(r.text, "REAL @linked/o.md @l.md @../outside/o.md");
    assert.deepEqual(codes(r), ["RULE_IMPORT_SYMLINK", "RULE_IMPORT_SYMLINK", "RULE_IMPORT_ESCAPE"]);
    assert.deepEqual(r.imports.map((i) => i.relPath), ["real/ok.md"]);
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a flood of bad references cannot grow the refused list without bound", () => {
  const mem = makeMem({});
  const text = Array.from({ length: 2000 }, (_, i) => `@missing-${i}.md`).join("\n");
  const r = run(mem, text);
  assert.ok(r.refused.length <= 65, `refused has ${r.refused.length} entries`);
  assert.ok(codes(r).includes("RULE_IMPORT_REFUSALS_TRUNCATED"));
  assert.equal(r.complete, false);
});

test("review: credential and key file names are refused wherever they sit, in any case", () => {
  const names = [".git-credentials", ".netrc", ".npmrc", ".pypirc", "prod.env", "config.env", "server.p12", "store.jks", "secrets.yaml", ".kube/config", ".docker/config.json", ".ENV", "KEY.PEM", "id_rsa.pub", "credentials.json"];
  for (const n of names) {
    const mem = makeMem({ [`${ROOT}/${n}`]: "SECRET-BODY" });
    const r = run(mem, `@${n}`);
    assert.ok(!r.text.includes("SECRET-BODY"), `${n} was imported`);
    assert.ok(codes(r).includes("RULE_IMPORT_DENIED"), `${n}: ${JSON.stringify(codes(r))}`);
  }
});

test("review: ordinary rule files that merely mention tokens or environments are not refused", () => {
  for (const n of ["docs/tokenizer.md", "docs/tokenization.md", ".environment-notes.md", "key-chain-notes.md"]) {
    const mem = makeMem({ [`${ROOT}/${n}`]: "PROSE" });
    const r = run(mem, `@${n}`);
    assert.ok(r.text.includes("PROSE"), `${n}: ${JSON.stringify(r.refused)}`);
  }
});

test("review: a rejected import is read once however often it is referenced", () => {
  const mem = makeMem({ [`${ROOT}/.nexus/rules/api.md`]: "---\npaths:\n  - src/**\n---\nbody" });
  const r = run(mem, Array.from({ length: 500 }, () => "@.nexus/rules/api.md").join("\n"));
  assert.equal(mem.reads.filter((p) => p.endsWith("api.md")).length, 1);
  assert.ok(codes(r).includes("RULE_IMPORT_SCOPED_MODULE"));
});

test("review: a scoped module is recognised with a trailing space after the opening fence", () => {
  const mem = makeMem({ [`${ROOT}/.nexus/rules/api.md`]: "--- \npaths:\n  - src/**\n---\nbody" });
  const r = run(mem, "@.nexus/rules/api.md");
  assert.ok(!r.text.includes("paths:"));
  assert.ok(codes(r).includes("RULE_IMPORT_SCOPED_MODULE"), JSON.stringify(codes(r)));
});

test("review: an unterminated front matter block in a module path is refused, not inlined", () => {
  const mem = makeMem({ [`${ROOT}/.nexus/rules/api.md`]: "---\npaths:\n  - src/**\nbody without a closing fence" });
  const r = run(mem, "@.nexus/rules/api.md");
  assert.ok(!r.text.includes("paths:"));
  assert.ok(codes(r).length > 0);
});

test("review: prose that looks like a path does not make a required expansion incomplete", () => {
  const mem = makeMem({});
  const r = run(mem, "Use the @scope/pkg package and version @1.2.3 here.", { required: true });
  assert.equal(r.complete, true);
});

test("review: an already-included file imported at the depth limit is not reported as too deep", () => {
  const mem = makeMem({ [`${ROOT}/a.md`]: "@b.md", [`${ROOT}/b.md`]: "B" });
  const r = run(mem, "@b.md\n@a.md", { maxDepth: 1 });
  assert.ok(!codes(r).includes("RULE_IMPORT_DEPTH"), JSON.stringify(codes(r)));
});

test("a very long punctuation-only import token resolves in bounded time and stores a bounded refusal", () => {
  const mem = makeMem({});
  const started = Date.now();
  const r = run(mem, "@" + ".".repeat(65_000) + "a");
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `punctuation import took ${elapsed}ms`);
  assert.ok(r.refused.length >= 1);
  assert.ok(r.refused[0]!.ref.length <= 260, `ref length ${r.refused[0]!.ref.length}`);
});
