import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { discoverRuleSources, type RuleFs, type RuleFileStat } from "../src/rules/discovery.js";

const ROOT = "/ws/proj";
const HOME = "/home/op";

type Kind = "file" | "symlink" | "device" | "dir";
interface Entry { kind: Kind; data?: Buffer; ino?: number; denyRead?: boolean; denyStat?: boolean }
interface Mem {
  fs: RuleFs;
  reads: string[];
  entries: Map<string, Entry>;
  setStatDrift(p: string): void;
}

const parent = (p: string): string => p.slice(0, p.lastIndexOf("/")) || "/";

function makeMem(files: Record<string, string | Buffer | Partial<Entry>>, opts: { shuffle?: boolean } = {}): Mem {
  const entries = new Map<string, Entry>();
  let ino = 1;
  const addDirs = (p: string): void => {
    for (let d = parent(p); d !== "/" && !entries.has(d); d = parent(d)) entries.set(d, { kind: "dir", ino: ino++ });
  };
  for (const [p, v] of Object.entries(files)) {
    const e: Entry =
      typeof v === "string" ? { kind: "file", data: Buffer.from(v) }
      : Buffer.isBuffer(v) ? { kind: "file", data: v }
      : { kind: "file", ...v };
    e.ino ??= ino++;
    entries.set(p, e);
    addDirs(p);
  }
  const reads: string[] = [];
  const drift = new Set<string>();
  let flip = 0;
  const statOf = (p: string, e: Entry, drifted = false): RuleFileStat => ({
    dev: 1,
    ino: (e.ino ?? 0) + (drifted ? 1000 : 0),
    size: e.data?.length ?? 0,
    isFile: () => e.kind === "file",
    isDirectory: () => e.kind === "dir",
    isSymbolicLink: () => e.kind === "symlink",
  });
  const err = (code: string): Error => Object.assign(new Error(code), { code });
  const fs: RuleFs = {
    realpath: (p: string) => p,
    lstat(p) {
      const e = entries.get(p);
      if (!e) throw err("ENOENT");
      if (e.denyStat) throw err("EACCES");
      return statOf(p, e);
    },
    readdir(p) {
      reads.push(`readdir:${p}`);
      const e = entries.get(p);
      if (!e || e.kind !== "dir") throw err("ENOENT");
      const names = [...entries.keys()].filter((k) => parent(k) === p).map((k) => k.slice(p.length + 1));
      return opts.shuffle ? names.sort(() => (++flip % 2 ? 1 : -1)).reverse() : names;
    },
    readFile(p) {
      reads.push(p);
      const e = entries.get(p);
      if (!e) throw err("ENOENT");
      if (e.denyRead) throw err("EACCES");
      return { bytes: e.data ?? Buffer.alloc(0), stat: statOf(p, e, drift.has(p)) };
    },
  };
  return { fs, reads, entries, setStatDrift: (p) => void drift.add(p) };
}

const ids = (r: { sources: readonly { id: string }[] }): string[] => r.sources.map((s) => s.id);
const codes = (r: { skipped: readonly { code: string }[] }): string[] => r.skipped.map((s) => s.code);
const base = (mem: Mem, extra: object = {}) => ({ workspaceRoot: ROOT, homeDir: HOME, targets: [], fs: mem.fs, ...extra });

test("legacy default keeps AGENTS, CLAUDE, CODEX, .nexusrules in order with text, bytes and sha256", () => {
  const mem = makeMem({
    [`${ROOT}/.nexusrules`]: "d", [`${ROOT}/CODEX.md`]: "c", [`${ROOT}/CLAUDE.md`]: "b", [`${ROOT}/AGENTS.md`]: "a",
  });
  const r = discoverRuleSources(base(mem));
  assert.deepEqual(ids(r), ["project:AGENTS.md", "project:CLAUDE.md", "project:CODEX.md", "project:.nexusrules"]);
  assert.equal(r.complete, true);
  const first = r.sources[0]!;
  assert.equal(first.text, "a");
  assert.equal(first.bytes, 1);
  assert.equal(first.digest, createHash("sha256").update("a").digest("hex"));
  assert.equal(first.tier, "project");
  assert.equal(first.scopeRoot, ".");
  assert.ok(r.sources.every((s, i, a) => i === 0 || a[i - 1]!.priority < s.priority));
});

test("configured instructionFiles load only the first nonempty primary; empty does not satisfy it", () => {
  const mem = makeMem({ [`${ROOT}/AGENTS.md`]: "  \n\t", [`${ROOT}/CLAUDE.md`]: "x", [`${ROOT}/CODEX.md`]: "y" });
  const r = discoverRuleSources(base(mem, { instructionFiles: ["AGENTS.md", "CLAUDE.md", "CODEX.md"] }));
  assert.deepEqual(ids(r), ["project:CLAUDE.md"]);
  assert.ok(codes(r).includes("RULE_SOURCE_EMPTY"));
  assert.equal(r.complete, true);
});

test("empty files are present-but-empty in legacy mode and are not included", () => {
  const mem = makeMem({ [`${ROOT}/AGENTS.md`]: "", [`${ROOT}/CLAUDE.md`]: "k" });
  const r = discoverRuleSources(base(mem));
  assert.deepEqual(ids(r), ["project:CLAUDE.md"]);
  assert.deepEqual(r.skipped.map((s) => [s.relPath, s.code]), [["AGENTS.md", "RULE_SOURCE_EMPTY"]]);
});

test("invalid instructionFiles fail closed without reading anything", () => {
  const bad: string[][] = [
    [], ["CLAUDE.md"], ["AGENTS.md", "AGENTS.md"], ["AGENTS.md", "a/b.md"], ["AGENTS.md", "*.md"],
    ["AGENTS.md", ".."], ["AGENTS.md", "AGENTS.local.md"], ["AGENTS.md", "x\\y"], ["AGENTS.md", ""],
    ["AGENTS.md", "a".repeat(129)],
    ["AGENTS.md", "b", "c", "d", "e", "f", "g", "h", "i"],
  ];
  for (const instructionFiles of bad) {
    const mem = makeMem({ [`${ROOT}/AGENTS.md`]: "a" });
    const r = discoverRuleSources(base(mem, { instructionFiles }));
    assert.equal(r.complete, false, JSON.stringify(instructionFiles));
    assert.deepEqual(codes(r), ["RULES_CONFIG_INVALID"], JSON.stringify(instructionFiles));
    assert.equal(r.sources.length, 0);
    assert.equal(mem.reads.length, 0);
  }
});

test("global tier: AGENTS.md then rules/*.md, lowercase .md immediate children only", () => {
  const mem = makeMem({
    [`${HOME}/.nexus/rules/b.md`]: "b", [`${HOME}/.nexus/rules/a.md`]: "a", [`${HOME}/.nexus/rules/C.MD`]: "no",
    [`${HOME}/.nexus/rules/n.txt`]: "no", [`${HOME}/.nexus/rules/sub/x.md`]: "no", [`${HOME}/.nexus/AGENTS.md`]: "g",
  });
  const r = discoverRuleSources(base(mem));
  assert.deepEqual(ids(r), ["global:.nexus/AGENTS.md", "global:.nexus/rules/a.md", "global:.nexus/rules/b.md"]);
  assert.ok(r.sources.every((s) => s.tier === "global" && s.scopeRoot === "~"));
});

test("tiers order low to high: global, project, modules, subpath, local", () => {
  const mem = makeMem({
    [`${HOME}/.nexus/AGENTS.md`]: "g",
    [`${ROOT}/AGENTS.md`]: "p", [`${ROOT}/.nexus/rules/10-m.md`]: "m",
    [`${ROOT}/src/AGENTS.md`]: "s", [`${ROOT}/AGENTS.local.md`]: "l",
  });
  const r = discoverRuleSources(base(mem, { targets: ["src/a.ts"], isIgnoredLocal: () => true }));
  assert.deepEqual(ids(r), [
    "global:.nexus/AGENTS.md", "project:AGENTS.md", "project:.nexus/rules/10-m.md", "subpath:src/AGENTS.md", "local:AGENTS.local.md",
  ]);
  assert.ok(r.sources.every((s, i, a) => i === 0 || a[i - 1]!.priority < s.priority));
});

test("subpath inherits outer to nearest, nearest has highest priority; siblings are isolated", () => {
  const mem = makeMem({
    [`${ROOT}/src/AGENTS.md`]: "S", [`${ROOT}/src/api/AGENTS.md`]: "API", [`${ROOT}/src/ui/AGENTS.md`]: "UI",
    [`${ROOT}/src/api/v1/x.rs`]: "",
  });
  const api = discoverRuleSources(base(mem, { targets: ["src/api/router.rs"] }));
  assert.deepEqual(ids(api), ["subpath:src/AGENTS.md", "subpath:src/api/AGENTS.md"]);
  assert.ok(api.sources[0]!.priority < api.sources[1]!.priority);
  const ui = discoverRuleSources(base(mem, { targets: ["src/ui/view.rs"] }));
  assert.deepEqual(ids(ui), ["subpath:src/AGENTS.md", "subpath:src/ui/AGENTS.md"]);
  const deep = discoverRuleSources(base(mem, { targets: ["src/api/v1/x.rs"] }));
  assert.deepEqual(ids(deep), ["subpath:src/AGENTS.md", "subpath:src/api/AGENTS.md"]);
});

test("two targets give distinct scopeRoot and ids and record which target each applies to", () => {
  const mem = makeMem({ [`${ROOT}/src/AGENTS.md`]: "S", [`${ROOT}/src/api/AGENTS.md`]: "API", [`${ROOT}/src/ui/AGENTS.md`]: "UI" });
  const r = discoverRuleSources(base(mem, { targets: ["src/ui/view.rs", "src/api/router.rs", "src/api/router.rs"] }));
  assert.deepEqual(ids(r), ["subpath:src/AGENTS.md", "subpath:src/api/AGENTS.md", "subpath:src/ui/AGENTS.md"]);
  assert.equal(new Set(r.sources.map((s) => s.id)).size, 3);
  assert.deepEqual(r.sources.map((s) => s.scopeRoot), ["src", "src/api", "src/ui"]);
  const byId = Object.fromEntries(r.sources.map((s) => [s.id, s.targets]));
  assert.deepEqual(byId["subpath:src/AGENTS.md"], ["src/api/router.rs", "src/ui/view.rs"]);
  assert.deepEqual(byId["subpath:src/api/AGENTS.md"], ["src/api/router.rs"]);
  assert.deepEqual(byId["subpath:src/ui/AGENTS.md"], ["src/ui/view.rs"]);
  assert.equal(mem.reads.filter((p) => p.endsWith("src/AGENTS.md")).length, 1, "shared ancestor read once");
});

test("never walks above the workspace root; outside or absolute targets are rejected and not read", () => {
  const mem = makeMem({ "/ws/AGENTS.md": "above", [`${ROOT}/AGENTS.md`]: "p", "/etc/AGENTS.md": "e" });
  const r = discoverRuleSources(base(mem, { targets: ["../x.ts", "a/../../y.ts", "/etc/passwd", "ok/../z.ts"] }));
  assert.deepEqual(ids(r), ["project:AGENTS.md"]);
  assert.equal(codes(r).filter((c) => c === "RULE_TARGET_OUTSIDE_ROOT").length, 3);
  assert.equal(r.complete, false);
  assert.ok(mem.reads.every((p) => p.replace("readdir:", "").startsWith(ROOT) || p.replace("readdir:", "").startsWith(HOME)), mem.reads.join(","));
  assert.ok(!JSON.stringify(r).includes("/etc"));
});

test("local override: included only when Git confirms ignored; tracked or unignored skipped with warning", () => {
  const mem = makeMem({ [`${ROOT}/AGENTS.local.md`]: "mine" });
  const yes = discoverRuleSources(base(mem, { isIgnoredLocal: (rel: string) => rel === "AGENTS.local.md" }));
  assert.deepEqual(ids(yes), ["local:AGENTS.local.md"]);
  const no = discoverRuleSources(base(mem, { isIgnoredLocal: () => false }));
  assert.deepEqual(ids(no), []);
  assert.deepEqual(codes(no), ["RULE_LOCAL_NOT_IGNORED"]);
  assert.equal(no.warnings.length, 1);
  assert.equal(mem.reads.filter((p) => p.endsWith("AGENTS.local.md")).length, 1, "skipped copy never read");
  const nogit = discoverRuleSources(base(mem, { isIgnoredLocal: () => undefined }));
  assert.deepEqual(ids(nogit), []);
  assert.deepEqual(codes(nogit), ["RULE_LOCAL_OUTSIDE_GIT"]);
  const optIn = discoverRuleSources(base(mem, { isIgnoredLocal: () => undefined, allowLocalOutsideGit: true }));
  assert.deepEqual(ids(optIn), ["local:AGENTS.local.md"]);
  const noOracle = discoverRuleSources(base(mem, { allowLocalOutsideGit: true }));
  assert.deepEqual(ids(noOracle), ["local:AGENTS.local.md"]);
});

test("ordering is UTF-8 byte order and independent of readdir order, across repeated runs", () => {
  const names = ["z.md", "é.md", "B.md".toLowerCase(), "a-10.md", "a-2.md", "ab.md", "日本.md", "_x.md"];
  const files: Record<string, string> = {};
  for (const n of names) files[`${ROOT}/.nexus/rules/${n}`] = n;
  const expected = [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  for (let i = 0; i < 20; i++) {
    const r = discoverRuleSources(base(makeMem(files, { shuffle: true })));
    assert.deepEqual(r.sources.map((s) => s.relPath), expected.map((n) => `.nexus/rules/${n}`));
  }
  assert.notDeepEqual(expected, [...names].sort((a, b) => a.localeCompare(b)), "guard: differs from locale order");
});

test("ordering follows UTF-8 bytes, not UTF-16 code units, for astral versus high BMP names", () => {
  // U+FF5E sorts after U+1F600 by UTF-16 code unit (0xFF5E > 0xD83D) but before it by UTF-8 byte (EF < F0).
  const names = ["\u{1F600}.md", "\uFF5E.md", "a.md"];
  const files: Record<string, string> = {};
  for (const n of names) files[`${ROOT}/.nexus/rules/${n}`] = n;
  const r = discoverRuleSources(base(makeMem(files, { shuffle: true })));
  assert.deepEqual(r.sources.map((s) => s.relPath), ["a.md", "\uFF5E.md", "\u{1F600}.md"].map((n) => `.nexus/rules/${n}`));
  assert.ok([...names].sort()[1] !== "\uFF5E.md" || [...names].sort()[2] !== "\u{1F600}.md", "guard: default string sort disagrees");
});

test("symlinks, devices and directories named like sources are rejected and never read", () => {
  const mem = makeMem({
    [`${ROOT}/AGENTS.md`]: { kind: "symlink" }, [`${ROOT}/CLAUDE.md`]: { kind: "device" },
    [`${ROOT}/.nexus/rules/a.md`]: { kind: "dir" }, [`${ROOT}/.nexus/rules/b.md`]: "ok",
  });
  const r = discoverRuleSources(base(mem));
  assert.deepEqual(ids(r), ["project:.nexus/rules/b.md"]);
  assert.deepEqual(codes(r).sort(), ["RULE_NOT_REGULAR", "RULE_NOT_REGULAR", "RULE_SYMLINK_REJECTED"]);
  assert.equal(r.complete, false);
  assert.ok(!mem.reads.some((p) => p.endsWith("AGENTS.md") || p.endsWith("CLAUDE.md")));
});

test("file whose identity changes between check and read is rejected", () => {
  const mem = makeMem({ [`${ROOT}/AGENTS.md`]: "a" });
  mem.setStatDrift(`${ROOT}/AGENTS.md`);
  const r = discoverRuleSources(base(mem));
  assert.deepEqual(ids(r), []);
  assert.deepEqual(codes(r), ["RULE_IDENTITY_CHANGED"]);
  assert.equal(r.complete, false);
});

test("a symlinked ancestor directory stops the walk below it", () => {
  const mem = makeMem({ [`${ROOT}/src/AGENTS.md`]: "x", [`${ROOT}/src/api/AGENTS.md`]: "y" });
  mem.entries.set(`${ROOT}/src`, { kind: "symlink", ino: 99 });
  const r = discoverRuleSources(base(mem, { targets: ["src/api/r.rs"] }));
  assert.deepEqual(ids(r), []);
  assert.deepEqual(codes(r), ["RULE_SYMLINK_REJECTED"]);
  assert.equal(r.complete, false);
});

test("limit: more than 256 module files per tier fails closed (no silent truncation)", () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 257; i++) files[`${ROOT}/.nexus/rules/r${String(i).padStart(3, "0")}.md`] = "x";
  const r = discoverRuleSources(base(makeMem(files)));
  assert.equal(r.complete, false);
  assert.deepEqual(codes(r), ["RULES_MODULE_LIMIT"]);
  assert.equal(r.sources.length, 0);
  delete files[`${ROOT}/.nexus/rules/r256.md`];
  const ok = discoverRuleSources(base(makeMem(files)));
  assert.equal(ok.complete, true);
  assert.equal(ok.sources.length, 256);
});

test("limit: more than 64 ancestor levels fails closed; exactly 64 is allowed", () => {
  const deep = (n: number): string => Array.from({ length: n }, (_, i) => `d${i}`).join("/");
  const ok = discoverRuleSources(base(makeMem({ [`${ROOT}/${deep(64)}/AGENTS.md`]: "x" }), { targets: [`${deep(64)}/f.ts`] }));
  assert.equal(ok.complete, true);
  assert.equal(ok.sources.length, 1);
  const over = discoverRuleSources(base(makeMem({ [`${ROOT}/${deep(65)}/f.ts`]: "x" }), { targets: [`${deep(65)}/f.ts`] }));
  assert.equal(over.complete, false);
  assert.deepEqual(codes(over), ["RULES_DEPTH_LIMIT"]);
});

test("limit: 64 KiB per source; oversize skipped with code and incomplete", () => {
  const exact = discoverRuleSources(base(makeMem({ [`${ROOT}/AGENTS.md`]: "a".repeat(65536) })));
  assert.equal(exact.complete, true);
  assert.equal(exact.sources[0]!.bytes, 65536);
  const mem = makeMem({ [`${ROOT}/AGENTS.md`]: "a".repeat(65537), [`${ROOT}/CLAUDE.md`]: "ok" });
  const r = discoverRuleSources(base(mem));
  assert.deepEqual(ids(r), ["project:CLAUDE.md"]);
  assert.deepEqual(codes(r), ["RULE_SOURCE_OVERSIZE"]);
  assert.equal(r.complete, false);
  assert.ok(!mem.reads.some((p) => p.endsWith("AGENTS.md")));
});

test("limit: 4 MiB total reads per resolution; excess sources not read, incomplete", () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 65; i++) files[`${ROOT}/.nexus/rules/r${String(i).padStart(2, "0")}.md`] = "a".repeat(65536);
  const r = discoverRuleSources(base(makeMem(files)));
  assert.equal(r.complete, false);
  assert.equal(r.sources.length, 64);
  assert.deepEqual(codes(r), ["RULES_TOTAL_BYTES_EXCEEDED"]);
  assert.ok(r.sources.reduce((n, s) => n + s.bytes, 0) <= 4 * 1024 * 1024);
});

test("unreadable selected file is distinct from absent and makes inventory incomplete", () => {
  const absent = discoverRuleSources(base(makeMem({})));
  assert.deepEqual(codes(absent), []);
  assert.equal(absent.complete, true);
  const mem = makeMem({ [`${ROOT}/AGENTS.md`]: { kind: "file", data: Buffer.from("a"), denyRead: true } });
  const r = discoverRuleSources(base(mem));
  assert.deepEqual(codes(r), ["RULE_UNREADABLE"]);
  assert.equal(r.complete, false);
  const stat = makeMem({ [`${ROOT}/AGENTS.md`]: { kind: "file", data: Buffer.from("a"), denyStat: true } });
  assert.deepEqual(codes(discoverRuleSources(base(stat))), ["RULE_UNREADABLE"]);
});

test("configured list: unreadable earlier candidate is an error, never a silent fallback", () => {
  const mem = makeMem({
    [`${ROOT}/AGENTS.md`]: { kind: "file", data: Buffer.from("a"), denyRead: true }, [`${ROOT}/CLAUDE.md`]: "fallback",
  });
  const r = discoverRuleSources(base(mem, { instructionFiles: ["AGENTS.md", "CLAUDE.md"] }));
  assert.deepEqual(ids(r), []);
  assert.deepEqual(codes(r), ["RULE_UNREADABLE"]);
  assert.equal(r.complete, false);
});

test("invalid UTF-8 in a selected file is an error", () => {
  const r = discoverRuleSources(base(makeMem({ [`${ROOT}/AGENTS.md`]: Buffer.from([0xff, 0xfe, 0x41]) })));
  assert.deepEqual(codes(r), ["RULE_INVALID_UTF8"]);
  assert.equal(r.complete, false);
});

test("no cross-project leakage and no absolute paths in results", () => {
  const mem = makeMem({
    [`${ROOT}/AGENTS.md`]: "one", "/ws/other/AGENTS.md": "two", [`${HOME}/.nexus/AGENTS.md`]: "g",
    [`${ROOT}/CLAUDE.md`]: { kind: "symlink" },
  });
  const a = discoverRuleSources(base(mem, { targets: ["../other/x"] }));
  const b = discoverRuleSources({ ...base(mem), workspaceRoot: "/ws/other" });
  assert.deepEqual(a.sources.map((s) => s.text), ["g", "one"]);
  assert.deepEqual(b.sources.map((s) => s.text), ["g", "two"]);
  for (const r of [a, b]) {
    const json = JSON.stringify(r);
    for (const abs of [ROOT, HOME, "/ws/other"]) assert.ok(!json.includes(abs), `${abs} leaked`);
  }
});

test("results are deeply immutable and repeatable", () => {
  const mem = makeMem({ [`${ROOT}/AGENTS.md`]: "a", [`${ROOT}/src/AGENTS.md`]: "b" });
  const r = discoverRuleSources(base(mem, { targets: ["src/x.ts"] }));
  assert.ok(Object.isFrozen(r) && Object.isFrozen(r.sources) && Object.isFrozen(r.sources[0]) && Object.isFrozen(r.skipped));
  assert.ok(Object.isFrozen(r.sources[0]!.diagnostics));
  assert.deepEqual(discoverRuleSources(base(mem, { targets: ["src/x.ts"] })), r);
});

test("default node:fs adapter reads a real tree and rejects a real symlink", async () => {
  const fsp = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const tmp = fsp.mkdtempSync(path.join(os.tmpdir(), "rules-disc-"));
  try {
    const root = path.join(tmp, "root");
    const home = path.join(tmp, "home");
    fsp.mkdirSync(path.join(root, "src"), { recursive: true });
    fsp.mkdirSync(home);
    fsp.writeFileSync(path.join(root, "AGENTS.md"), "real");
    fsp.writeFileSync(path.join(tmp, "secret.md"), "secret");
    fsp.symlinkSync(path.join(tmp, "secret.md"), path.join(root, "src", "AGENTS.md"));
    const r = discoverRuleSources({ workspaceRoot: root, homeDir: home, targets: ["src/a.ts"] });
    assert.deepEqual(ids(r), ["project:AGENTS.md"]);
    assert.deepEqual(codes(r), ["RULE_SYMLINK_REJECTED"]);
    assert.ok(!JSON.stringify(r).includes("secret"));
  } finally {
    fsp.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a symlinked ~/.nexus directory is rejected before its AGENTS.md is read", () => {
  const mem = makeMem({ [`${HOME}/.nexus`]: { kind: "symlink" }, [`${HOME}/.nexus/AGENTS.md`]: "global" });
  const r = discoverRuleSources(base(mem));
  assert.deepEqual(ids(r), []);
  assert.ok(codes(r).includes("RULE_SYMLINK_REJECTED"));
  assert.equal(r.complete, false);
  assert.ok(!mem.reads.some((p) => p.endsWith(".nexus/AGENTS.md")));
});

test("a read whose real parent directory leaves the root is refused", () => {
  const mem = makeMem({ [`${ROOT}/src/AGENTS.md`]: "inside" });
  const fs: RuleFs = { ...mem.fs, realpath: (p: string) => (p === `${ROOT}/src` ? "/elsewhere/src" : p) };
  const r = discoverRuleSources({ workspaceRoot: ROOT, homeDir: HOME, targets: ["src/a.ts"], fs });
  assert.deepEqual(ids(r), []);
  assert.ok(codes(r).includes("RULE_PATH_ESCAPE"));
  assert.equal(r.complete, false);
});

test("roots must be absolute, and a throwing git oracle fails closed instead of escaping", () => {
  const rel = discoverRuleSources({ workspaceRoot: "proj", homeDir: HOME, targets: [], fs: makeMem({}).fs });
  assert.ok(codes(rel).includes("RULES_CONFIG_INVALID"));
  assert.equal(rel.complete, false);
  const mem = makeMem({ [`${ROOT}/AGENTS.local.md`]: "local" });
  const r = discoverRuleSources(base(mem, { isIgnoredLocal: () => { throw new Error("git missing"); } }));
  assert.deepEqual(ids(r), []);
  assert.ok(codes(r).includes("RULE_LOCAL_CHECK_FAILED"));
  assert.equal(r.complete, false);
});

test("instruction file names that differ only in case are rejected as duplicates", () => {
  const mem = makeMem({ [`${ROOT}/AGENTS.md`]: "a" });
  const r = discoverRuleSources(base(mem, { instructionFiles: ["AGENTS.md", "agents.md"] }));
  assert.ok(codes(r).includes("RULES_CONFIG_INVALID"));
});

test("a directory target with a trailing slash applies that directory's own AGENTS.md", () => {
  const mem = makeMem({ [`${ROOT}/src/api/AGENTS.md`]: "api" });
  const r = discoverRuleSources({ workspaceRoot: ROOT, homeDir: HOME, targets: ["src/api/"], fs: mem.fs });
  assert.deepEqual(ids(r), ["subpath:src/api/AGENTS.md"]);
});

test("real filesystem: a symlinked ~/.nexus and a symlinked ancestor directory read nothing outside", async () => {
  const fsp = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const tmp = fsp.mkdtempSync(path.join(os.tmpdir(), "rules-disc-dirlink-"));
  try {
    const root = path.join(tmp, "root");
    const home = path.join(tmp, "home");
    const outside = path.join(tmp, "outside");
    for (const d of [root, home, outside]) fsp.mkdirSync(d, { recursive: true });
    fsp.writeFileSync(path.join(outside, "AGENTS.md"), "SECRET");
    fsp.symlinkSync(outside, path.join(home, ".nexus"));
    fsp.symlinkSync(outside, path.join(root, "src"));
    const r = discoverRuleSources({ workspaceRoot: root, homeDir: home, targets: ["src/a.ts"] });
    assert.deepEqual(ids(r), []);
    assert.ok(!JSON.stringify(r).includes("SECRET"));
    assert.equal(r.complete, false);
  } finally {
    fsp.rmSync(tmp, { recursive: true, force: true });
  }
});

test("without a realpath the resolver cannot prove containment and reads nothing", () => {
  const mem = makeMem({ [`${ROOT}/AGENTS.md`]: "a" });
  const { realpath: _unused, ...bare } = mem.fs;
  const r = discoverRuleSources({ workspaceRoot: ROOT, homeDir: HOME, targets: [], fs: bare as RuleFs });
  assert.deepEqual(ids(r), []);
  assert.ok(codes(r).includes("RULE_PATH_ESCAPE"));
  assert.equal(r.complete, false);
});

test("a sibling directory that shares the root's prefix is outside it", () => {
  const mem = makeMem({ [`${ROOT}/src/AGENTS.md`]: "x" });
  const fs: RuleFs = { ...mem.fs, realpath: (p: string) => (p === `${ROOT}/src` ? `${ROOT}-evil/src` : p) };
  const r = discoverRuleSources({ workspaceRoot: ROOT, homeDir: HOME, targets: ["src/a.ts"], fs });
  assert.deepEqual(ids(r), []);
  assert.ok(codes(r).includes("RULE_PATH_ESCAPE"));
});

test("a parent that is swapped for a link during the read is caught after it", () => {
  const mem = makeMem({ [`${ROOT}/src/AGENTS.md`]: "x" });
  let calls = 0;
  const fs: RuleFs = { ...mem.fs, realpath: (p: string) => (p === `${ROOT}/src` && ++calls > 1 ? "/outside/src" : p) };
  const r = discoverRuleSources({ workspaceRoot: ROOT, homeDir: HOME, targets: ["src/a.ts"], fs });
  assert.deepEqual(ids(r), []);
  assert.ok(codes(r).includes("RULE_PATH_ESCAPE"));
  assert.equal(r.complete, false);
});

test("a case variant of the local override name cannot bypass its gate", () => {
  const mem = makeMem({ [`${ROOT}/AGENTS.md`]: "a" });
  const r = discoverRuleSources(base(mem, { instructionFiles: ["AGENTS.md", "agents.local.md"] }));
  assert.ok(codes(r).includes("RULES_CONFIG_INVALID"));
  assert.equal(r.complete, false);
});

test("a realpath failure is reported as unreadable, not as an escape", () => {
  const mem = makeMem({ [`${ROOT}/AGENTS.md`]: "a" });
  const fs: RuleFs = { ...mem.fs, realpath: () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); } };
  const r = discoverRuleSources({ workspaceRoot: ROOT, homeDir: HOME, targets: [], fs });
  assert.ok(codes(r).includes("RULE_UNREADABLE"));
  assert.ok(!codes(r).includes("RULE_PATH_ESCAPE"));
});
