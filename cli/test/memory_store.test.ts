import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { flockSync } from "fs-ext-extra-prebuilt";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { decodeMemory, encodeMemory, type MemoryFact, type SessionDigest, type WorkingState } from "../src/core/memory_schema.js";
import {
  MEMORY_LIMITS,
  MemoryStoreError,
  addMemoryFact,
  deleteMemoryFact,
  deleteMemoryFactDetailed,
  loadMemoryState,
  memoryPaths,
  previewMemoryDelete,
  previewMemoryPin,
  pruneMemoryFacts,
  saveSessionDigest,
  saveWorkingState,
  setMemoryPin,
  storeDestinationIdentity,
} from "../src/core/memory_store.js";

type MutableFs = { renameSync: typeof fs.renameSync; unlinkSync: typeof fs.unlinkSync; openSync: typeof fs.openSync; fsyncSync: typeof fs.fsyncSync };
const mutableFs = fs as unknown as MutableFs;
function digestOf(bytes: Buffer | null): string {
  return bytes === null ? "absent" : createHash("sha256").update(bytes).digest("hex");
}

function boundDigest(paths: ReturnType<typeof memoryPaths>, digest: SessionDigest): SessionDigest {
  return { ...digest, store_id: storeDestinationIdentity(paths, "project") };
}

function fixture(): { root: string; home: string; workspace: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-memory-store-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  return { root, home, workspace, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const NOW = new Date("2026-12-20T12:00:00.000Z");

test("operator and project fact stores are canonical, bounded, persistent and trust-gated", () => {
  const f = fixture();
  try {
    const global = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "global", category: "invariant", statement: " Always   run make build ", now: NOW });
    assert.equal(global.status, "added");
    assert.equal(global.fact.statement, "Always run make build");
    const paths = memoryPaths(f.workspace, f.home);
    const userBytes = fs.readFileSync(paths.userFacts);
    assert.deepEqual(decodeMemory("user", userBytes), [global.fact]);
    assert.ok(userBytes.length <= MEMORY_LIMITS.userBytes);
    const duplicate = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "global", category: "invariant", statement: "always run make build", now: NOW });
    assert.equal(duplicate.status, "duplicate");
    assert.equal(duplicate.fact.id, global.fact.id);

    const project = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "architecture", statement: "core/src/lib.rs owns the shared engine", now: NOW });
    assert.equal(project.status, "added");
    assert.match(project.warnings.join(" "), /MEMORY_IGNORE_UNSAFE/);
    const projectBytes = fs.readFileSync(paths.projectFacts);
    assert.deepEqual(decodeMemory("project", projectBytes), [project.fact]);
    assert.ok(projectBytes.length <= MEMORY_LIMITS.projectBytes);

    const trusted = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.deepEqual(trusted.userFacts.map((fact) => fact.id), [global.fact.id]);
    assert.deepEqual(trusted.projectFacts.map((fact) => fact.id), [project.fact.id]);
    const untrusted = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: false });
    assert.equal(untrusted.userFacts.length, 1);
    assert.equal(untrusted.projectFacts.length, 0);
    assert.throws(() => addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: false, category: "invariant", statement: "Must never load", now: NOW }), /MEMORY_UNTRUSTED/);
  } finally {
    f.cleanup();
  }
});

test("supersede preserves pins, archives displaced records, and delete purges matching archive entries", () => {
  const f = fixture();
  try {
    const first = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Run npm test before commit", pinned: true, now: NOW });
    const next = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Run npm run test:unit before commit", supersedes: first.fact.id, now: NOW });
    assert.equal(next.status, "added");
    assert.equal(next.fact.pinned, true);
    assert.equal(next.fact.supersedes, first.fact.id);
    const paths = memoryPaths(f.workspace, f.home);
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.deepEqual(loaded.projectFacts.map((fact) => fact.id), [next.fact.id]);
    const archive = fs.readFileSync(paths.projectArchive);
    assert.equal(archive[0], "{".charCodeAt(0), "the first supersession must not publish a leading blank JSONL record");
    assert.deepEqual(archive.toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line).id), [first.fact.id]);
    const removed = deleteMemoryFact({ workspace: f.workspace, homeDir: f.home, trusted: true, id: next.fact.id });
    assert.equal(removed.id, next.fact.id);
    assert.deepEqual(decodeMemory("project", fs.readFileSync(paths.projectFacts)), []);
    assert.doesNotMatch(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(next.fact.id));
    assert.throws(() => addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Replace missing", supersedes: "missing-id", now: NOW }), /MEMORY_SUPERSEDES_MISSING/);
  } finally {
    f.cleanup();
  }
});

test("archive deletion preserves every surviving byte and delimiter", () => {
  const f = fixture();
  try {
    const added = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Archive byte preservation target", now: NOW });
    const paths = memoryPaths(f.workspace, f.home);
    const prefix = Buffer.concat([Buffer.from('{"id":"unrelated"}\r\n\n', "utf8"), Buffer.from([0xff, 0x0a])]);
    fs.writeFileSync(paths.projectArchive, Buffer.concat([prefix, Buffer.from(JSON.stringify(added.fact), "utf8")]), { mode: 0o600 });

    deleteMemoryFact({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id });
    assert.deepEqual(fs.readFileSync(paths.projectArchive), prefix);
  } finally {
    f.cleanup();
  }
});

test("pin caps reject displacement while unpinned project overflow evicts by score and never pinned facts", () => {
  const f = fixture();
  try {
    let pinFailure: unknown;
    for (let i = 0; i < 20; i++) {
      try {
        addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "global", category: "invariant", statement: `Pinned operator invariant number ${i} ${"x".repeat(180)}`, pinned: true, now: NOW });
      } catch (error) {
        pinFailure = error;
        break;
      }
    }
    assert.ok(pinFailure instanceof MemoryStoreError && pinFailure.code === "MEMORY_PIN_FULL");

    const pinned = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Pinned project invariant stays", pinned: true, confidence: 0.5, now: NOW });
    let evictedTotal = 0;
    for (let i = 0; i < 30; i++) {
      const added = addMemoryFact({
        workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, confidence: 0.5,
        category: "invariant", statement: `Unpinned low-rank convention ${i} ${"y".repeat(80)}`, now: NOW,
      });
      evictedTotal += added.evicted.length;
      if (added.evicted.length > 0) {
        assert.ok(fs.readFileSync(memoryPaths(f.workspace, f.home).projectFacts).length <= MEMORY_LIMITS.projectEvictTargetBytes, "overflow eviction continues to the 0.85 retention target");
      }
    }
    for (let i = 0; i < 12; i++) {
      const added = addMemoryFact({
        workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
        category: "invariant", statement: `Unpinned high-rank convention ${i} ${"z".repeat(260)}`, now: NOW,
      });
      evictedTotal += added.evicted.length;
      if (added.evicted.length > 0) {
        assert.ok(fs.readFileSync(memoryPaths(f.workspace, f.home).projectFacts).length <= MEMORY_LIMITS.projectEvictTargetBytes, "overflow eviction continues to the 0.85 retention target");
      }
    }
    assert.ok(evictedTotal > 0, "project store evicted lower-ranked unpinned facts");
    const paths = memoryPaths(f.workspace, f.home);
    const bytes = fs.readFileSync(paths.projectFacts);
    assert.ok(bytes.length <= MEMORY_LIMITS.projectBytes);
    const facts = decodeMemory("project", bytes);
    assert.ok(facts.some((fact) => fact.id === pinned.fact.id && fact.pinned), "pinned fact survives eviction");
    assert.ok(facts.every((fact) => !fact.pinned || fact.id === pinned.fact.id));
  } finally {
    f.cleanup();
  }
});

test("invalid, secret, malformed and oversized input fails closed without changing stored files", () => {
  const f = fixture();
  try {
    const bad = [
      { category: "invariant", statement: "Use Bearer abcdefghijklmnopqrstuvwxyz012345", error: /MEMORY_SECRET/ },
      { category: "invariant", statement: "Control \u0000 here", error: /MEMORY_STATEMENT_INVALID/ },
      { category: "invariant", statement: "z".repeat(401), error: /MEMORY_STATEMENT_OVERSIZE/ },
      { category: "invariant", statement: "Traceback (most recent call last):\n  File \"x.py\", line 1", error: /raw stack traces/ },
      { category: "invariant", statement: "Error: short trace\n    at run (/tmp/x.js:12:4)", error: /raw stack traces/ },
      { category: "build_env", statement: "The build environment is nice", error: /concrete repository path/ },
      { category: "invariant", statement: "Valid scope", scopePaths: ["../escape"], error: /MEMORY_SCOPE_INVALID/ },
      { category: "invariant", statement: "Valid scope", scopePaths: ["/absolute"], error: /MEMORY_SCOPE_INVALID/ },
    ] as const;
    for (const item of bad) {
      assert.throws(() => addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: item.category, statement: item.statement, ...(("scopePaths" in item) ? { scopePaths: item.scopePaths } : {}), now: NOW }), item.error);
    }
    const paths = memoryPaths(f.workspace, f.home);
    assert.equal(fs.existsSync(paths.projectFacts), false, "refused writes leave the store absent");
    const scoped = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "global", category: "invariant", statement: "Scoped fact", scopePaths: ["src/**", "Cargo.toml", "src/**"], now: NOW });
    assert.deepEqual(scoped.fact.scope_paths, ["Cargo.toml", "src/**"]);

    // A valid file containing a secret record is quarantined logically and never admitted or rewritten.
    const secretFact: MemoryFact = {
      id: "a".repeat(32), category: "invariant", scope_paths: [], statement: "Bearer abcdefghijklmnopqrstuvwxyz012345",
      source: "user_explicit", confidence: 1, pinned: false, tokens: 5, created_at: "2026-12-20T12:00:00.000Z",
      last_used_at: "2026-12-20T12:00:00.000Z", use_count: 0, supersedes: null,
    };
    const secretBytes = encodeMemory("project", [secretFact]);
    fs.mkdirSync(path.dirname(paths.projectFacts), { recursive: true });
    fs.writeFileSync(paths.projectFacts, secretBytes, { mode: 0o600 });
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(loaded.projectFacts.length, 0);
    assert.ok(loaded.diagnostics.some((item) => item.code === "MEMORY_SECRET"));
    assert.deepEqual(fs.readFileSync(paths.projectFacts), secretBytes);
    assert.throws(() => addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Another fact", now: NOW }), /MEMORY_STORE_INVALID/);
    assert.deepEqual(fs.readFileSync(paths.projectFacts), secretBytes);

    // Oversized or malformed files are bounded diagnostics and block writes.
    fs.writeFileSync(paths.projectFacts, Buffer.alloc(MEMORY_LIMITS.projectBytes + 1, 0x20), { mode: 0o600 });
    const oversize = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.ok(oversize.blocked.project);
    assert.ok(oversize.diagnostics.some((item) => item.code === "MEMORY_FILE_INVALID"));
  } finally {
    f.cleanup();
  }
});

test("prune previews and removes stale unpinned environment facts without touching fresh or pinned entries", () => {
  const f = fixture();
  try {
    const old = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "build_env", statement: "npm test builds cli/package.json", now: new Date("2026-01-01T00:00:00.000Z") });
    const pinnedOld = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "build_env", statement: "cargo test builds core/Cargo.toml", pinned: true, now: new Date("2026-01-01T00:00:00.000Z") });
    const fresh = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "build_env", statement: "pnpm build uses cli/package.json", now: NOW });
    const paths = memoryPaths(f.workspace, f.home);
    const before = fs.readFileSync(paths.projectFacts);
    const preview = pruneMemoryFacts({ workspace: f.workspace, homeDir: f.home, trusted: true, dryRun: true, now: NOW });
    assert.deepEqual(preview.candidates.map((fact) => fact.id), [old.fact.id]);
    assert.deepEqual(fs.readFileSync(paths.projectFacts), before);
    const applied = pruneMemoryFacts({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
    assert.deepEqual(applied.removed.map((fact) => fact.id), [old.fact.id]);
    const remaining = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts;
    assert.deepEqual(remaining.map((fact) => fact.id).sort(), [pinnedOld.fact.id, fresh.fact.id].sort());
  } finally {
    f.cleanup();
  }
});

test("prune keeps a fresh duplicate when a stale equivalent has a higher score", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    for (const staleUses of [30, 0]) {
      const base: MemoryFact = {
        id: "a".repeat(32), category: "build_env", scope_paths: [], statement: "pnpm build uses cli/package.json",
        source: "user_explicit", confidence: 0.5, pinned: false, tokens: 20, created_at: "2026-11-19T00:00:00.000Z",
        last_used_at: "2026-11-19T00:00:00.000Z", use_count: staleUses, supersedes: null,
      };
      const fresh: MemoryFact = {
        ...base, id: "b".repeat(32), created_at: "2026-12-20T11:00:00.000Z", last_used_at: "2026-12-20T11:00:00.000Z", use_count: 0,
      };
      const pinned: MemoryFact = {
        ...base, id: "c".repeat(32), category: "invariant", statement: "PINNED-PRUNE-CONTROL", pinned: true,
      };
      fs.mkdirSync(path.dirname(paths.projectFacts), { recursive: true });
      fs.writeFileSync(paths.projectFacts, encodeMemory("project", [base, fresh, pinned]), { mode: 0o600 });
      const preview = pruneMemoryFacts({ workspace: f.workspace, homeDir: f.home, trusted: true, dryRun: true, now: NOW });
      assert.deepEqual(preview.candidates.map((fact) => fact.id), [base.id], `staleUses=${staleUses}: only the stale equivalent is a prune candidate`);
      assert.deepEqual(preview.retainedPins.map((fact) => fact.id), [pinned.id]);
      const applied = pruneMemoryFacts({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
      assert.deepEqual(applied.removed.map((fact) => fact.id), [base.id]);
      const remaining = decodeMemory("project", fs.readFileSync(paths.projectFacts));
      assert.deepEqual(remaining.map((fact) => fact.id).sort(), [fresh.id, pinned.id].sort(), `staleUses=${staleUses}: fresh duplicate and pinned control survive reload`);
    }
  } finally {
    f.cleanup();
  }
});

test("opposite signed literals and comparison/negation operators conflict and survive prune", () => {
  const f = fixture();
  try {
    const pairs = [
      ["Set retry offset to -1", "Set retry offset to 1"],
      ["Require attempts < 10", "Require attempts > 10"],
      ["Continue if isReady()", "Continue if !isReady()"],
      ["Require rows > 0 and errors == 0", "Require rows == 0 and errors > 0"],
      ["Set x to 1 and y to -1", "Set x to -1 and y to 1"],
      ["Continue if canProceed()", "Continue if ! canProceed()"],
      ["Continue if isActive()", "Continue if !(isActive())"],
      ["Continue if !ready && healthy", "Continue if ready && !healthy"],
      ["Continue if !loaded && valid", "Continue if !(loaded && valid)"],
      ["Continue if !(ready() && healthy)", "Continue if !(ready()) && healthy"],
      ["Continue if !cached && fresh", "Continue if !cached || fresh"],
      ["When reviewing the production deployment carefully, continue only if !state.ready", "When reviewing the production deployment carefully, continue only if !state.active"],
      ["Do not edit src/.", "Do not edit src/.."],
      ["Read src/report. only", "Read src/report only"],
    ];
    for (const [first, second] of pairs) {
      const probe = fixture();
      try {
        const probeOptions = { workspace: probe.workspace, homeDir: probe.home, trusted: true, now: NOW };
        const added = addMemoryFact({ ...probeOptions, tier: "project", category: "invariant", statement: first });
        assert.equal(added.status, "added", `control added: ${first}`);
        const exact = addMemoryFact({ ...probeOptions, tier: "project", category: "invariant", statement: first });
        assert.equal(exact.status, "duplicate", `identical rule deduplicates: ${first}`);
        assert.equal(exact.fact.id, added.fact.id);
        assert.throws(() => addMemoryFact({ ...probeOptions, tier: "project", category: "invariant", statement: second }), /MEMORY_CONFLICT/, `${first} vs ${second}`);
      } finally {
        probe.cleanup();
      }
    }
    const paths = memoryPaths(f.workspace, f.home);
    const template = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Template control fact", now: NOW }).fact;
    const make = (statement: string, id: string): MemoryFact => ({ ...template, id, statement });
    const ambiguous = pairs.flatMap(([first, second], index) => [
      make(first, `${index}`.padStart(32, "a")),
      make(second, `${index}`.padStart(32, "b")),
    ]);
    const dupA = make("Run make build always", "c".repeat(32));
    const dupB = make("run make build always", "d".repeat(32));
    const negA = make("Continue if !enabled && stable", "e".repeat(32));
    const negB = make("Continue if !enabled && stable", "f".repeat(32));
    fs.mkdirSync(path.dirname(paths.projectFacts), { recursive: true });
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", [...ambiguous, dupA, dupB, negA, negB]), { mode: 0o600 });
    const preview = pruneMemoryFacts({ workspace: f.workspace, homeDir: f.home, trusted: true, dryRun: true, now: NOW });
    const candidateIds = preview.candidates.map((fact) => fact.id);
    for (const fact of ambiguous) assert.ok(!candidateIds.includes(fact.id), `opposite statement survives prune preview: ${fact.statement}`);
    assert.equal(candidateIds.filter((id) => id === dupA.id || id === dupB.id).length, 1, "true prose duplicate remains a prune candidate");
    assert.equal(candidateIds.filter((id) => id === negA.id || id === negB.id).length, 1, "identical negated rule duplicate remains a prune candidate");
    const applied = pruneMemoryFacts({ workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW });
    const remainingIds = decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => fact.id);
    for (const fact of ambiguous) assert.ok(remainingIds.includes(fact.id), `opposite statement survives confirmed prune: ${fact.statement}`);
    assert.equal(remainingIds.filter((id) => id === dupA.id || id === dupB.id).length, 1, "one prose duplicate survives confirmed prune");
    assert.equal(remainingIds.filter((id) => id === negA.id || id === negB.id).length, 1, "one identical negated rule survives confirmed prune");
    assert.deepEqual(applied.removed.map((fact) => fact.id), candidateIds);
  } finally {
    f.cleanup();
  }
});

test("hidden bidi and tag characters are rejected in memory records while legitimate Unicode is preserved", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    for (const hidden of ["\u202e", "\u{E0041}", "\u200b"]) {
      assert.throws(() => addMemoryFact({
        workspace: f.workspace, homeDir: f.home, tier: "global", trusted: false,
        category: "invariant", statement: `Hidden ${hidden} formatting text`, now: NOW,
      }), /MEMORY_STATEMENT_INVALID|MEMORY_INVALID/);
    }
    assert.equal(fs.existsSync(paths.userFacts), false, "rejected statements publish no memory file");
    const good = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "global", trusted: false,
      category: "invariant", statement: "Café 中文 🚀 guidance stays readable", now: NOW,
    });
    assert.equal(good.status, "added");
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: false }).userFacts[0]?.statement, "Café 中文 🚀 guidance stays readable");
    const raw = JSON.stringify({ ...good.fact, statement: "Existing \u202e hidden fact" }) + "\n";
    fs.writeFileSync(paths.userFacts, raw, { mode: 0o600 });
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: false });
    assert.equal(loaded.userFacts.length, 0, "existing records with hidden formatting are quarantined from admission");
    assert.equal(loaded.blocked.user, true);
    assert.ok(loaded.diagnostics.some((item) => item.code === "MEMORY_INVALID"));
    assert.equal(fs.readFileSync(paths.userFacts, "utf8"), raw, "quarantined source bytes are left unchanged");
  } finally {
    f.cleanup();
  }
});

test("working state and session digests use the strict bounded codec and redaction gate", () => {
  const f = fixture();
  try {
    const working: WorkingState = {
      session_id: "session-a", active_goal: "Build memory controls", modified_files: ["cli/src/memory_command.ts"],
      verified_invariants: ["check-1"], failed_attempts: ["first attempt failed"], next_step: "Run tests", tokens: 42,
    };
    saveWorkingState({ workspace: f.workspace, homeDir: f.home, trusted: true, state: working });
    const digest: SessionDigest = {
      session_id: "session-a", timestamp: "2026-12-20T12:00:00.000Z", branch: "feat/memory",
      summary: "Added memory operator controls", touched_paths: ["cli/src/memory_command.ts"], promoted_fact_ids: ["fact-1"], tokens: 55,
    };
    saveSessionDigest({ workspace: f.workspace, homeDir: f.home, trusted: true, digest });
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true, sessionId: "session-a" });
    assert.deepEqual(loaded.working, working);
    assert.deepEqual(loaded.digests, [boundDigest(memoryPaths(f.workspace, f.home), digest)]);
    assert.throws(() => saveWorkingState({ workspace: f.workspace, homeDir: f.home, trusted: true, state: { ...working, next_step: "Bearer abcdefghijklmnopqrstuvwxyz012345" } }), /MEMORY_SECRET/);
    assert.throws(() => saveSessionDigest({ workspace: f.workspace, homeDir: f.home, trusted: true, digest: { ...digest, summary: "s".repeat(MEMORY_LIMITS.projectBytes + 1) } }), /memory|oversize|invalid/i);
    const paths = memoryPaths(f.workspace, f.home);
    const unsafe = Buffer.from(JSON.stringify({ ...working, next_step: "Bearer abcdefghijklmnopqrstuvwxyz012345" }) + "\n");
    fs.writeFileSync(paths.working, unsafe, { mode: 0o600 });
    const secretQuarantine = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true, sessionId: "session-a" });
    assert.equal(secretQuarantine.working, null);
    assert.ok(secretQuarantine.diagnostics.some((item) => item.code === "MEMORY_SECRET"));
    assert.deepEqual(fs.readFileSync(paths.working), unsafe);
    const malformed = Buffer.from("not json\n");
    fs.writeFileSync(paths.working, malformed, { mode: 0o600 });
    const quarantined = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true, sessionId: "session-a" });
    assert.equal(quarantined.working, null);
    assert.ok(quarantined.diagnostics.some((item) => item.code === "MEMORY_INVALID"));
    assert.deepEqual(fs.readFileSync(paths.working), malformed);
  } finally {
    f.cleanup();
  }
});

test("pin and unpin update stored facts and unknown IDs report MEMORY_NOT_FOUND", () => {
  const f = fixture();
  try {
    const added = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Pin me", now: NOW });
    const pinned = setMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id, pinned: true });
    assert.equal(pinned.pinned, true);
    const unpinned = setMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id, pinned: false });
    assert.equal(unpinned.pinned, false);
    assert.throws(() => setMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, id: "missing-id", pinned: true }), /MEMORY_NOT_FOUND/);
    assert.throws(() => deleteMemoryFact({ workspace: f.workspace, homeDir: f.home, trusted: true, id: "missing-id" }), /MEMORY_NOT_FOUND/);
  } finally {
    f.cleanup();
  }
});

test("session directory containment is checked before enumeration and unresolved ancestors are refused on write", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const outside = path.join(f.root, "outside-sessions");
    fs.mkdirSync(outside, { recursive: true });
    const digest: SessionDigest = {
      session_id: "outside-session", timestamp: "2026-12-20T12:00:00.000Z", branch: "main",
      summary: "OUTSIDE-SESSION-SECRET", touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 12,
    };
    fs.writeFileSync(path.join(outside, "outside.json"), encodeMemory("digest", boundDigest(memoryPaths(f.workspace, f.home), digest)), { mode: 0o600 });
    fs.mkdirSync(path.dirname(paths.sessionsDir), { recursive: true });
    fs.symlinkSync(outside, paths.sessionsDir);
    const linked = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(linked.digests.length, 0);
    assert.ok(linked.diagnostics.some((item) => item.code === "MEMORY_PATH_ESCAPE"));
    assert.ok(!JSON.stringify(linked).includes("OUTSIDE-SESSION-SECRET"));

    const escapedWorkspace = path.join(f.root, "workspace-escape");
    const escapedHome = path.join(f.root, "home-escape");
    const escapedTarget = path.join(f.root, "outside-root");
    fs.mkdirSync(escapedWorkspace, { recursive: true });
    fs.mkdirSync(escapedHome, { recursive: true });
    fs.mkdirSync(escapedTarget, { recursive: true });
    fs.symlinkSync(escapedTarget, path.join(escapedWorkspace, ".nexus"));
    assert.throws(() => addMemoryFact({ workspace: escapedWorkspace, homeDir: escapedHome, tier: "project", trusted: true, category: "invariant", statement: "Must not escape", now: NOW }), /MEMORY_PATH_ESCAPE/);
    assert.equal(fs.existsSync(path.join(escapedTarget, "memory", "facts.jsonl")), false);
  } finally {
    f.cleanup();
  }
});

test("a copied canonical session digest is not admitted by another trusted workspace", () => {
  const source = fixture();
  const target = fixture();
  try {
    const digest: SessionDigest = {
      session_id: "copied-session", timestamp: "2026-12-20T12:00:00.000Z", branch: "main",
      summary: "source workspace summary", touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 12,
    };
    saveSessionDigest({ workspace: source.workspace, homeDir: source.home, trusted: true, digest });
    const sourcePath = path.join(memoryPaths(source.workspace, source.home).sessionsDir, "copied-session.json");
    const targetPaths = memoryPaths(target.workspace, target.home);
    fs.mkdirSync(targetPaths.sessionsDir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(sourcePath, path.join(targetPaths.sessionsDir, "copied-session.json"));

    const loaded = loadMemoryState({ workspace: target.workspace, homeDir: target.home, trusted: true });
    assert.deepEqual(loaded.digests, []);
    assert.doesNotMatch(JSON.stringify(loaded), /source workspace summary/);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

test("session digest retention prioritizes timestamps rather than filenames and prunes on write", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    const makeDigest = (sessionId: string, timestamp: string): SessionDigest => ({
      session_id: sessionId, timestamp, branch: "main", summary: `summary-${sessionId}`,
      touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 10,
    });
    const backupPath = path.join(paths.sessionsDir, "backup-copy.json");
    fs.writeFileSync(backupPath, encodeMemory("digest", boundDigest(paths, makeDigest("backup-session", "2026-12-30T00:00:00.000Z"))), { mode: 0o600 });
    const duplicateCopyPath = path.join(paths.sessionsDir, "copy-of-new.json");
    fs.writeFileSync(duplicateCopyPath, encodeMemory("digest", boundDigest(paths, makeDigest("zzzz-new-session", "2026-12-10T00:00:00.000Z"))), { mode: 0o600 });
    for (let i = 0; i < 11; i++) {
      const sessionId = i === 0 ? "aaaa-old-session" : i === 10 ? "zzzz-new-session" : `session-${String(i).padStart(2, "0")}`;
      const timestamp = new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 86_400_000).toISOString();
      const digest = makeDigest(sessionId, timestamp);
      fs.writeFileSync(path.join(paths.sessionsDir, `${sessionId}.json`), encodeMemory("digest", boundDigest(paths, digest)), { mode: 0o600 });
    }
    // Newest timestamp has the lexically last canonical name; ascending filename retention would drop it.
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(loaded.digests.length, 10);
    assert.equal(loaded.digests[0]?.session_id, "zzzz-new-session", "newest timestamp survives despite lexical name order");
    assert.ok(!loaded.digests.some((item) => item.session_id === "aaaa-old-session"), "oldest timestamp is excluded beyond retention");
    assert.ok(!loaded.digests.some((item) => item.session_id === "backup-session"), "non-canonical backup filename is not recalled");
    assert.equal(loaded.digests.filter((item) => item.session_id === "zzzz-new-session").length, 1, "duplicate copy with a non-canonical filename does not occupy a recall slot");
    saveSessionDigest({ workspace: f.workspace, homeDir: f.home, trusted: true, digest: makeDigest("newest-session", "2026-12-20T12:00:00.000Z") });
    const files = fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json"));
    assert.equal(files.filter((name) => name !== "backup-copy.json" && name !== "copy-of-new.json").length, 10);
    assert.ok(files.includes("newest-session.json"));
    assert.ok(!files.includes("aaaa-old-session.json"));
    assert.ok(fs.existsSync(backupPath), "non-canonical private backup is preserved by retention");
    assert.ok(fs.existsSync(duplicateCopyPath), "duplicate non-canonical copy is preserved by retention");
  } finally {
    f.cleanup();
  }
});

test("saving a session digest refuses to overwrite a destination holding a different session", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    const destination = path.join(paths.sessionsDir, "incoming-session.json");
    const foreign = { session_id: "different-session", timestamp: "2026-12-20T12:00:00.000Z", branch: "main", summary: "FOREIGN", touched_paths: [], promoted_fact_ids: [], tokens: 5 };
    const foreignBytes = encodeMemory("digest", boundDigest(paths, foreign));
    fs.writeFileSync(destination, foreignBytes, { mode: 0o600 });
    assert.throws(() => saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: { session_id: "incoming-session", timestamp: "2026-12-20T12:00:00.000Z", branch: "main", summary: "INCOMING", touched_paths: [], promoted_fact_ids: [], tokens: 5 },
    }), /MEMORY_DIGEST_CONFLICT/);
    assert.deepEqual(fs.readFileSync(destination), foreignBytes, "unrelated session digest bytes are preserved");
    // Replacing a destination that holds the same session ID remains allowed.
    const ownDestination = path.join(paths.sessionsDir, "same-session.json");
    fs.writeFileSync(ownDestination, encodeMemory("digest", boundDigest(paths, { session_id: "same-session", timestamp: "2026-12-19T12:00:00.000Z", branch: "main", summary: "OLD", touched_paths: [], promoted_fact_ids: [], tokens: 5 })), { mode: 0o600 });
    const updated = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: { session_id: "same-session", timestamp: "2026-12-20T12:00:00.000Z", branch: "main", summary: "UPDATED", touched_paths: [], promoted_fact_ids: [], tokens: 5 },
    });
    assert.equal(updated.incomplete, false);
    assert.equal(decodeMemory("digest", fs.readFileSync(ownDestination)).summary, "UPDATED");
  } finally {
    f.cleanup();
  }
});

test("store fact mutation APIs reject ambiguous bare IDs across tiers and accept qualified targets", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "global", trusted: true, category: "invariant", statement: "STORE-AMBIGUOUS-GLOBAL", now: NOW });
    addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "STORE-AMBIGUOUS-PROJECT", now: NOW });
    const globalFact = decodeMemory("user", fs.readFileSync(paths.userFacts)).map((fact) => ({ ...fact, id: "shared-target" }));
    const projectFact = decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => ({ ...fact, id: "shared-target" }));
    fs.writeFileSync(paths.userFacts, encodeMemory("user", globalFact), { mode: 0o600 });
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", projectFact), { mode: 0o600 });
    assert.throws(() => previewMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, id: "shared-target", pinned: true }), /MEMORY_TARGET_AMBIGUOUS/);
    assert.throws(() => setMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, id: "shared-target", pinned: true }), /MEMORY_TARGET_AMBIGUOUS/);
    assert.throws(() => previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, id: "shared-target" }), /MEMORY_TARGET_AMBIGUOUS/);
    assert.throws(() => deleteMemoryFactDetailed({ workspace: f.workspace, homeDir: f.home, trusted: true, id: "shared-target" }), /MEMORY_TARGET_AMBIGUOUS/);
    const preview = previewMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, tier: "project", id: "shared-target", pinned: true });
    assert.equal(preview.tier, "project");
    setMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, tier: "project", id: "shared-target", pinned: true, expectedRevision: preview.revision });
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(loaded.userFacts[0]?.pinned, false, "qualified project pin leaves the global fact untouched");
    assert.equal(loaded.projectFacts[0]?.pinned, true);
    const deletion = previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, tier: "project", id: "shared-target" });
    assert.equal(deletion.tier, "project");
    deleteMemoryFactDetailed({ workspace: f.workspace, homeDir: f.home, trusted: true, tier: "project", id: "shared-target", expectedRevision: deletion.revision });
    const remaining = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(remaining.userFacts.length, 1, "qualified project deletion leaves the global fact in place");
    assert.equal(remaining.projectFacts.length, 0);
    assert.equal(deleteMemoryFact({ workspace: f.workspace, homeDir: f.home, trusted: true, id: "shared-target" }).id, "shared-target");
  } finally {
    f.cleanup();
  }
});

test("preview revisions bind the canonical destination across distinct stores with identical contents", () => {
  const a = fixture();
  const b = fixture();
  try {
    const addPreviewA = addMemoryFact({
      workspace: a.workspace, homeDir: a.home, tier: "project", trusted: true,
      category: "invariant", statement: "DESTINATION-BOUND-PROJECT-FACT", now: NOW, dryRun: true,
    });
    const addPreviewB = addMemoryFact({
      workspace: b.workspace, homeDir: b.home, tier: "project", trusted: true,
      category: "invariant", statement: "DESTINATION-BOUND-PROJECT-FACT", now: NOW, dryRun: true,
    });
    assert.notEqual(addPreviewA.revision, addPreviewB.revision, "empty project stores in distinct worktrees have distinct add revisions");
    assert.throws(() => addMemoryFact({
      workspace: b.workspace, homeDir: b.home, tier: "project", trusted: true,
      category: "invariant", statement: "DESTINATION-BOUND-PROJECT-FACT", now: NOW, expectedRevision: addPreviewA.revision,
    }), /MEMORY_REVISION_CONFLICT/);
    assert.equal(fs.existsSync(memoryPaths(b.workspace, b.home).projectFacts), false, "cross-store confirmation leaves the other store unchanged");

    const added = addMemoryFact({
      workspace: a.workspace, homeDir: a.home, tier: "project", trusted: true,
      category: "invariant", statement: "DESTINATION-BOUND-PROJECT-FACT", now: NOW,
    });
    const pathsA = memoryPaths(a.workspace, a.home);
    const pathsB = memoryPaths(b.workspace, b.home);
    const copyProjectStore = (): void => {
      fs.mkdirSync(path.dirname(pathsB.projectFacts), { recursive: true });
      fs.writeFileSync(pathsB.projectFacts, fs.readFileSync(pathsA.projectFacts), { mode: 0o600 });
    };
    copyProjectStore();

    const pinA = previewMemoryPin({ workspace: a.workspace, homeDir: a.home, trusted: true, tier: "project", id: added.fact.id, pinned: true });
    const pinB = previewMemoryPin({ workspace: b.workspace, homeDir: b.home, trusted: true, tier: "project", id: added.fact.id, pinned: true });
    assert.notEqual(pinA.revision, pinB.revision, "identical fact bytes in distinct stores have distinct pin revisions");
    assert.throws(() => setMemoryPin({
      workspace: b.workspace, homeDir: b.home, trusted: true, tier: "project", id: added.fact.id, pinned: true, expectedRevision: pinA.revision,
    }), /MEMORY_REVISION_CONFLICT/);
    assert.equal(decodeMemory("project", fs.readFileSync(pathsB.projectFacts))[0]?.pinned, false);

    const deleteA = previewMemoryDelete({ workspace: a.workspace, homeDir: a.home, trusted: true, tier: "project", id: added.fact.id });
    const deleteB = previewMemoryDelete({ workspace: b.workspace, homeDir: b.home, trusted: true, tier: "project", id: added.fact.id });
    assert.notEqual(deleteA.revision, deleteB.revision, "identical fact bytes in distinct stores have distinct delete revisions");
    assert.throws(() => deleteMemoryFactDetailed({
      workspace: b.workspace, homeDir: b.home, trusted: true, tier: "project", id: added.fact.id, expectedRevision: deleteA.revision,
    }), /MEMORY_REVISION_CONFLICT/);
    assert.equal(decodeMemory("project", fs.readFileSync(pathsB.projectFacts)).length, 1);

    addMemoryFact({
      workspace: a.workspace, homeDir: a.home, tier: "project", trusted: true,
      category: "build_env", statement: "npm test builds cli/package.json", now: new Date("2026-01-01T00:00:00.000Z"),
    });
    copyProjectStore();
    const pruneA = pruneMemoryFacts({ workspace: a.workspace, homeDir: a.home, trusted: true, tier: "project", dryRun: true, now: NOW });
    const pruneB = pruneMemoryFacts({ workspace: b.workspace, homeDir: b.home, trusted: true, tier: "project", dryRun: true, now: NOW });
    assert.notEqual(pruneA.revision, pruneB.revision, "identical stores in distinct worktrees have distinct prune revisions");
    assert.throws(() => pruneMemoryFacts({
      workspace: b.workspace, homeDir: b.home, trusted: true, tier: "project", now: NOW, expectedRevision: pruneA.revision,
    }), /MEMORY_REVISION_CONFLICT/);
    assert.equal(decodeMemory("project", fs.readFileSync(pathsB.projectFacts)).length, 2);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test("Git workspaces require a verified ignore policy before publishing project facts", () => {
  const f = fixture();
  const saved = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  try {
    execFileSync("git", ["init", "-q"], { cwd: f.workspace });
    fs.mkdirSync(path.join(f.workspace, ".nexus"), { recursive: true });
    fs.writeFileSync(path.join(f.workspace, ".nexus", ".gitignore"), "# BEGIN Nexus memory v1\n");
    assert.throws(() => addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "Blocked by unsafe ignore", now: NOW,
    }), /MEMORY_IGNORE_UNSAFE/);
    const paths = memoryPaths(f.workspace, f.home);
    assert.equal(fs.existsSync(paths.projectFacts), false, "no fact file is published before ignore verification");
  } finally {
    if (saved === undefined) delete process.env.NEXUS_TRUST_WORKSPACE;
    else process.env.NEXUS_TRUST_WORKSPACE = saved;
    f.cleanup();
  }
});

test("archive publication precedes active replacement and retries are idempotent after a failed archive", () => {
  const f = fixture();
  try {
    const first = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Original superseded invariant", now: NOW });
    const paths = memoryPaths(f.workspace, f.home);
    const archiveDir = path.dirname(paths.projectArchive);
    fs.mkdirSync(archiveDir, { recursive: true });
    const outside = path.join(f.root, "outside-archive.jsonl");
    fs.writeFileSync(outside, "", { mode: 0o600 });
    fs.symlinkSync(outside, paths.projectArchive);
    assert.throws(() => addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "Successor must not land without archive", supersedes: first.fact.id, now: NOW,
    }), /MEMORY_ARCHIVE_INVALID|MEMORY_PATH_ESCAPE/);
    const activeAfterFailure = decodeMemory("project", fs.readFileSync(paths.projectFacts));
    assert.deepEqual(activeAfterFailure.map((fact) => fact.id), [first.fact.id], "failed archive leaves the active store unchanged");
    fs.unlinkSync(paths.projectArchive);
    const retry = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "Successor after archive repair", supersedes: first.fact.id, now: NOW,
    });
    assert.equal(retry.status, "added");
    assert.match(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(first.fact.id));
    const retryArchiveBytes = fs.readFileSync(paths.projectArchive, "utf8");
    const second = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Next active fact", now: NOW });
    assert.equal(second.status, "added");
    assert.equal(fs.readFileSync(paths.projectArchive, "utf8"), retryArchiveBytes, "unchanged archive is not duplicated on ordinary writes");
  } finally {
    f.cleanup();
  }
});

test("a failed Git worktree probe fails closed instead of publishing as a non-Git workspace", () => {
  const f = fixture();
  const savedPath = process.env.PATH;
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  try {
    execFileSync("git", ["init", "-q"], { cwd: f.workspace });
    process.env.PATH = path.join(f.root, "empty-path");
    fs.mkdirSync(process.env.PATH, { recursive: true });
    assert.throws(() => addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "Blocked while Git probe is unavailable", now: NOW,
    }), /MEMORY_IGNORE_UNSAFE/);
    assert.equal(fs.existsSync(memoryPaths(f.workspace, f.home).projectFacts), false);
  } finally {
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("delete fails closed on an unreadable archive, keeps the active record recoverable and purges after repair", () => {
  const f = fixture();
  try {
    const added = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "Recoverable delete fact", pinned: true, now: NOW,
    });
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(path.dirname(paths.projectArchive), { recursive: true });
    fs.writeFileSync(paths.projectArchive, JSON.stringify(added.fact) + "\n", { mode: 0o600 });
    const outside = path.join(f.root, "outside-delete-archive.jsonl");
    fs.writeFileSync(outside, JSON.stringify(added.fact) + "\n", { mode: 0o600 });
    fs.renameSync(paths.projectArchive, path.join(f.root, "saved-archive.jsonl"));
    fs.symlinkSync(outside, paths.projectArchive);
    assert.throws(() => previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id }), /MEMORY_ARCHIVE_INVALID/);
    const before = fs.readFileSync(paths.projectFacts);
    assert.throws(() => deleteMemoryFact({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id }), /MEMORY_ARCHIVE_INVALID/);
    assert.deepEqual(fs.readFileSync(paths.projectFacts), before, "unreadable archive leaves the active store unchanged");
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.length, 1, "failed preflight leaves the active record visible and recoverable");
    fs.unlinkSync(paths.projectArchive);
    fs.renameSync(path.join(f.root, "saved-archive.jsonl"), paths.projectArchive);
    const preview = previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id });
    assert.equal(preview.archiveMatches, 1);
    const removed = deleteMemoryFact({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id, expectedRevision: preview.revision });
    assert.equal(removed.id, added.fact.id);
    assert.deepEqual(decodeMemory("project", fs.readFileSync(paths.projectFacts)), []);
    assert.doesNotMatch(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(added.fact.id));
    const state = JSON.parse(fs.readFileSync(paths.projectDeleteState, "utf8"));
    assert.equal(state.entries.at(-1)?.stage, "complete");
    assert.equal(fs.statSync(paths.projectDeleteState).mode & 0o777, 0o600);
  } finally {
    f.cleanup();
  }
});

test("dry-run add preview does not acquire a lock or initialize a fresh operator home", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-memory-dry-"));
  const home = path.join(root, "fresh-home");
  const workspace = path.join(root, "fresh-workspace");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  try {
    const preview = addMemoryFact({ workspace, homeDir: home, tier: "global", category: "invariant", statement: "Fresh preview fact", dryRun: true, now: NOW });
    assert.equal(preview.status, "added");
    assert.equal(fs.existsSync(path.join(home, ".nexus")), false, "preview leaves the fresh operator home untouched");
    const projectPreview = addMemoryFact({ workspace, homeDir: home, tier: "project", trusted: true, category: "invariant", statement: "Fresh project preview", dryRun: true, now: NOW });
    assert.equal(projectPreview.status, "added");
    assert.equal(fs.existsSync(path.join(workspace, ".nexus")), false, "project preview leaves the fresh workspace untouched");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("session digest reads and pruning use the same bounded scan and report overflow", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    const make = (i: number, timestamp: string): SessionDigest => ({
      session_id: `session-${String(i).padStart(3, "0")}`, timestamp, branch: "main", summary: `summary-${i}`,
      touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 10,
    });
    // 257 entries exceed the historical 256 cap; the newest timestamp lives in the final filename.
    for (let i = 0; i < 257; i++) {
      const timestamp = new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 1000).toISOString();
      fs.writeFileSync(path.join(paths.sessionsDir, `session-${String(i).padStart(3, "0")}.json`), encodeMemory("digest", boundDigest(paths, make(i, timestamp))), { mode: 0o600 });
    }
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(loaded.digests.length, 10);
    assert.equal(loaded.digests[0]?.session_id, "session-256", "newest valid digest survives beyond the old 256-entry bound");
    assert.equal(loaded.diagnostics.some((item) => item.code === "MEMORY_SCAN_TRUNCATED"), false, "scan within the bound is not reported incomplete");
    const completeRetention = saveSessionDigest({ workspace: f.workspace, homeDir: f.home, trusted: true, digest: make(999, "2026-12-20T00:00:00.000Z") });
    assert.equal(completeRetention.incomplete, false);
    assert.ok(completeRetention.pruned >= 1);
    const files = fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 10, "pruning uses the same complete scan and retains exactly ten");
    assert.ok(files.includes("session-999.json"));
    assert.ok(!files.includes("session-000.json"), "oldest digest is pruned consistently");

    // Above the scan bound, overflow is deterministic and visible on read and in pruning.
    const overflow = fixture();
    try {
      const overflowPaths = memoryPaths(overflow.workspace, overflow.home);
      fs.mkdirSync(overflowPaths.sessionsDir, { recursive: true, mode: 0o700 });
      for (let i = 0; i < 1026; i++) {
        const timestamp = new Date(Date.parse("2026-11-01T00:00:00.000Z") + i * 1000).toISOString();
        fs.writeFileSync(path.join(overflowPaths.sessionsDir, `session-${String(i).padStart(4, "0")}.json`), encodeMemory("digest", boundDigest(overflowPaths, make(i, timestamp))), { mode: 0o600 });
      }
      const truncated = loadMemoryState({ workspace: overflow.workspace, homeDir: overflow.home, trusted: true });
      assert.ok(truncated.diagnostics.some((item) => item.code === "MEMORY_SCAN_TRUNCATED"), "incomplete digest scan is visible in diagnostics");
      assert.throws(() => saveSessionDigest({ workspace: overflow.workspace, homeDir: overflow.home, trusted: true, digest: make(9999, "2026-12-20T00:00:00.000Z") }), /MEMORY_RETENTION_INCOMPLETE/, "a truncated retention scan refuses new writes instead of growing past the limit");
      assert.throws(() => saveSessionDigest({ workspace: overflow.workspace, homeDir: overflow.home, trusted: true, digest: make(9998, "2026-12-20T00:00:01.000Z") }), /MEMORY_RETENTION_INCOMPLETE/);
      const overflowFiles = fs.readdirSync(overflowPaths.sessionsDir).filter((name) => name.endsWith(".json"));
      assert.equal(overflowFiles.length, 1026, "refused writes leave the existing bounded directory unchanged");
      assert.ok(!overflowFiles.includes("session-9999.json") && !overflowFiles.includes("session-9998.json"));
    } finally {
      overflow.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("saving a digest at exactly the 1,024-entry scan bound prunes and keeps later updates writable", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    const make = (i: number): SessionDigest => ({
      session_id: `bound-${String(i).padStart(4, "0")}`,
      timestamp: new Date(Date.parse("2026-11-01T00:00:00.000Z") + i * 1000).toISOString(),
      branch: "main", summary: `bound-summary-${i}`, touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 10,
    });
    for (let i = 0; i < 1024; i++) {
      fs.writeFileSync(path.join(paths.sessionsDir, `${make(i).session_id}.json`), encodeMemory("digest", boundDigest(paths, make(i))), { mode: 0o600 });
    }
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(loaded.digests.length, 10);
    assert.equal(loaded.diagnostics.some((item) => item.code === "MEMORY_SCAN_TRUNCATED"), false, "exactly the scan bound is complete");
    const incoming: SessionDigest = {
      session_id: "incoming-bound-session", timestamp: "2026-12-20T00:00:00.000Z", branch: "main",
      summary: "incoming", touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 10,
    };
    const first = saveSessionDigest({ workspace: f.workspace, homeDir: f.home, trusted: true, digest: incoming });
    assert.equal(first.incomplete, false);
    assert.ok(first.pruned >= 1, `expected stale digests to be pruned, got ${first.pruned}`);
    let files = fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 10, "incoming digest is accounted for and the directory stays at ten");
    assert.ok(files.includes("incoming-bound-session.json"));
    assert.ok(!files.includes("bound-0000.json"));
    const updated = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: { ...incoming, timestamp: "2026-12-21T00:00:00.000Z", summary: "updated" },
    });
    assert.equal(updated.incomplete, false, "same-session update remains writable after retention pruning");
    files = fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 10);
    assert.equal(decodeMemory("digest", fs.readFileSync(path.join(paths.sessionsDir, "incoming-bound-session.json"))).summary, "updated");
  } finally {
    f.cleanup();
  }
});

test("saving a digest at the 1,024-entry alias bound evicts the oldest canonical digest and keeps updates writable", () => {
  const f = fixture();
  const originalRename = fs.renameSync;
  const originalUnlink = fs.unlinkSync;
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    const make = (sessionId: string, timestamp: string, summary = `summary-${sessionId}`): SessionDigest => ({
      session_id: sessionId, timestamp, branch: "main", summary,
      touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 10,
    });
    for (let i = 0; i < 10; i++) {
      const digest = make(`owned-${i}`, new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 86_400_000).toISOString());
      fs.writeFileSync(path.join(paths.sessionsDir, `${digest.session_id}.json`), encodeMemory("digest", boundDigest(paths, digest)), { mode: 0o600 });
    }
    for (let i = 0; i < 1014; i++) {
      const digest = make(`owner-${String(i).padStart(4, "0")}`, "2026-11-01T00:00:00.000Z");
      fs.writeFileSync(path.join(paths.sessionsDir, `alias-${String(i).padStart(4, "0")}.json`), encodeMemory("digest", boundDigest(paths, digest)), { mode: 0o600 });
    }
    const aliasFile = path.join(paths.sessionsDir, "alias-0000.json");
    const aliasBytes = fs.readFileSync(aliasFile);
    assert.equal(fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json")).length, 1024);
    const destination = path.join(paths.sessionsDir, "new-session.json");
    mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
      if (to === destination) throw new Error("injected digest publication failure at JSON scan bound");
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("new-session", "2026-12-20T00:00:00.000Z"),
    }), /MEMORY_WRITE_FAILED/);
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    assert.equal(fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json")).length, 1024, "failed publication removes no existing record at the JSON bound");
    assert.ok(fs.existsSync(path.join(paths.sessionsDir, "owned-0.json")));
    assert.deepEqual(fs.readFileSync(aliasFile), aliasBytes);
    const saved = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("new-session", "2026-12-20T00:00:00.000Z"),
    });
    assert.equal(saved.incomplete, false);
    assert.ok(saved.pruned >= 1);
    let files = fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 1024, "publication then pruning keeps the directory at the scan bound");
    assert.ok(files.includes("new-session.json"));
    assert.ok(!files.includes("owned-0.json"), "oldest canonical digest is evicted after publication");
    assert.deepEqual(fs.readFileSync(aliasFile), aliasBytes, "non-canonical alias bytes are preserved");
    const updated = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("owned-9", "2026-12-21T00:00:00.000Z", "updated-owned-9"),
    });
    assert.equal(updated.incomplete, false, "same-session update remains writable");
    files = fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 1024);
    assert.equal(decodeMemory("digest", fs.readFileSync(path.join(paths.sessionsDir, "owned-9.json"))).summary, "updated-owned-9");
    assert.deepEqual(fs.readFileSync(aliasFile), aliasBytes);

    mutableFs.unlinkSync = (file: fs.PathLike) => {
      if (String(file).endsWith("owned-1.json")) throw new Error("injected digest prune unlink failure");
      return originalUnlink(file);
    };
    syncBuiltinESMExports();
    const interruptedSame = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("newer-session", "2026-12-22T00:00:00.000Z"),
    });
    assert.equal(interruptedSame.incomplete, true);
    assert.equal(fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json")).length, 1025, "one interrupted unlink leaves one entry over the JSON bound");
    assert.ok(fs.existsSync(path.join(paths.sessionsDir, "owned-1.json")));
    assert.deepEqual(fs.readFileSync(aliasFile), aliasBytes);
    fs.unlinkSync = originalUnlink;
    syncBuiltinESMExports();
    const recoveredSame = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("newer-session", "2026-12-22T12:00:00.000Z"),
    });
    assert.equal(recoveredSame.incomplete, false, "same-session retry finishes interrupted pruning and saves");
    assert.ok(recoveredSame.pruned >= 1);
    files = fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 1024);
    assert.ok(!files.includes("owned-1.json"));
    assert.ok(files.includes("newer-session.json"));
    assert.deepEqual(fs.readFileSync(aliasFile), aliasBytes);

    mutableFs.unlinkSync = (file: fs.PathLike) => {
      if (String(file).endsWith("owned-2.json")) throw new Error("injected digest prune unlink failure");
      return originalUnlink(file);
    };
    syncBuiltinESMExports();
    const interruptedNew = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("third-session", "2026-12-23T00:00:00.000Z"),
    });
    assert.equal(interruptedNew.incomplete, true);
    assert.equal(fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json")).length, 1025);
    fs.unlinkSync = originalUnlink;
    syncBuiltinESMExports();
    const recoveredNew = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("fourth-session", "2026-12-24T00:00:00.000Z"),
    });
    assert.equal(recoveredNew.incomplete, false, "new-save retry finishes interrupted pruning and saves");
    files = fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 1024);
    assert.ok(files.includes("third-session.json") && files.includes("fourth-session.json"));
    assert.ok(!files.includes("owned-2.json") && !files.includes("owned-3.json"));
    assert.deepEqual(fs.readFileSync(aliasFile), aliasBytes);
  } finally {
    fs.renameSync = originalRename;
    fs.unlinkSync = originalUnlink;
    syncBuiltinESMExports();
    f.cleanup();
  }
});

test("a same-session save binds an unbound legacy digest at its canonical destination", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    const legacy: SessionDigest = {
      session_id: "legacy-session", timestamp: NOW.toISOString(), branch: "main", summary: "legacy",
      touched_paths: [], promoted_fact_ids: [], tokens: 1,
    };
    const destination = path.join(paths.sessionsDir, "legacy-session.json");
    fs.writeFileSync(destination, encodeMemory("digest", legacy), { mode: 0o600 });
    const saved = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: { ...legacy, summary: "regenerated" },
    });
    assert.equal(saved.incomplete, false);
    const stored = decodeMemory("digest", fs.readFileSync(destination));
    assert.equal(stored.summary, "regenerated");
    assert.equal(stored.store_id, storeDestinationIdentity(paths, "project"));
  } finally {
    f.cleanup();
  }
});

test("an authorized legacy replacement fits at the full session scan boundary", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    const make = (sessionId: string, summary: string): SessionDigest => ({
      session_id: sessionId, timestamp: NOW.toISOString(), branch: "main", summary,
      touched_paths: [], promoted_fact_ids: [], tokens: 1,
    });
    for (let i = 0; i < 1024; i++) {
      const digest = make(i === 0 ? "legacy-target" : `legacy-${String(i).padStart(4, "0")}`, `legacy-${i}`);
      fs.writeFileSync(path.join(paths.sessionsDir, `${digest.session_id}.json`), encodeMemory("digest", digest), { mode: 0o600 });
    }
    const unrelated = path.join(paths.sessionsDir, "legacy-0001.json");
    const before = fs.readFileSync(unrelated);
    const saved = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: { ...make("legacy-target", "regenerated"), timestamp: new Date(NOW.getTime() + 1).toISOString() },
    });
    assert.equal(saved.incomplete, false);
    assert.equal(fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json")).length, 1024);
    assert.equal(decodeMemory("digest", fs.readFileSync(path.join(paths.sessionsDir, "legacy-target.json"))).summary, "regenerated");
    assert.deepEqual(fs.readFileSync(unrelated), before);
  } finally {
    f.cleanup();
  }
});

test("an oversized bound digest is rejected before recovery prunes stale records", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    const make = (sessionId: string, summary: string): SessionDigest => ({
      session_id: sessionId, timestamp: "2026-11-01T00:00:00.000Z", branch: "main", summary,
      touched_paths: [], promoted_fact_ids: [], tokens: 1,
    });
    let summary = "x".repeat(1300);
    const serializedBoundLength = (value: SessionDigest): number => Buffer.byteLength(`${JSON.stringify(boundDigest(paths, value))}\n`);
    while (serializedBoundLength(make("too-large", summary)) <= MEMORY_LIMITS.digestBytes) summary += "x";
    const incoming = make("too-large", summary);
    assert.ok(encodeMemory("digest", incoming).length <= MEMORY_LIMITS.digestBytes);
    assert.ok(serializedBoundLength(incoming) > MEMORY_LIMITS.digestBytes);
    for (let i = 0; i < 1025; i++) {
      const digest = make(`stale-${String(i).padStart(4, "0")}`, `stale-${i}`);
      fs.writeFileSync(path.join(paths.sessionsDir, `${digest.session_id}.json`), encodeMemory("digest", boundDigest(paths, digest)), { mode: 0o600 });
    }
    const preserved = path.join(paths.sessionsDir, "stale-0000.json");
    const before = fs.readFileSync(preserved);
    assert.throws(() => saveSessionDigest({ workspace: f.workspace, homeDir: f.home, trusted: true, digest: incoming }), /memory record/);
    assert.equal(fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json")).length, 1025);
    assert.deepEqual(fs.readFileSync(preserved), before);
  } finally {
    f.cleanup();
  }
});

test("backdating a same-session digest update keeps the ten newer records", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    const make = (sessionId: string, timestamp: string, summary = `summary-${sessionId}`): SessionDigest => ({
      session_id: sessionId, timestamp, branch: "main", summary,
      touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 10,
    });
    for (let i = 0; i < 11; i++) {
      const digest = make(`dated-${String(i).padStart(2, "0")}`, new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 86_400_000).toISOString());
      fs.writeFileSync(path.join(paths.sessionsDir, `${digest.session_id}.json`), encodeMemory("digest", boundDigest(paths, digest)), { mode: 0o600 });
    }
    const updated = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("dated-10", "2026-11-01T00:00:00.000Z", "backdated"),
    });
    assert.equal(updated.incomplete, false);
    const files = fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 10);
    assert.ok(!files.includes("dated-10.json"), "backdated replacement is pruned in favor of the ten newer records");
    assert.ok(files.includes("dated-09.json"));
  } finally {
    f.cleanup();
  }
});

test("saving a digest at the total scan bound evicts a canonical digest and refuses when no retention victim exists", () => {
  const f = fixture();
  const f2 = fixture();
  const originalRename = fs.renameSync;
  const originalUnlink = fs.unlinkSync;
  try {
    const make = (sessionId: string, timestamp: string, summary = `summary-${sessionId}`): SessionDigest => ({
      session_id: sessionId, timestamp, branch: "main", summary,
      touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 10,
    });
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 10; i++) {
      const digest = make(`entry-owned-${i}`, new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 86_400_000).toISOString());
      fs.writeFileSync(path.join(paths.sessionsDir, `${digest.session_id}.json`), encodeMemory("digest", boundDigest(paths, digest)), { mode: 0o600 });
    }
    for (let i = 0; i < 2037; i++) {
      fs.writeFileSync(path.join(paths.sessionsDir, `note-${String(i).padStart(4, "0")}.txt`), "unrelated\n", { mode: 0o600 });
    }
    assert.equal(fs.readdirSync(paths.sessionsDir).length, 2047);
    const destination = path.join(paths.sessionsDir, "entry-new-session.json");
    mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
      if (to === destination) throw new Error("injected digest publication failure at total scan bound");
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("entry-new-session", "2026-12-20T00:00:00.000Z"),
    }), /MEMORY_WRITE_FAILED/);
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    assert.equal(fs.readdirSync(paths.sessionsDir).length, 2047, "failed publication removes no existing record at the total bound");
    assert.ok(fs.existsSync(path.join(paths.sessionsDir, "entry-owned-0.json")));
    const saved = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("entry-new-session", "2026-12-20T00:00:00.000Z"),
    });
    assert.equal(saved.incomplete, false);
    assert.equal(fs.readdirSync(paths.sessionsDir).length, 2047, "publication then pruning keeps entry count below the total scan bound");
    assert.ok(fs.existsSync(path.join(paths.sessionsDir, "entry-new-session.json")));
    assert.equal(fs.existsSync(path.join(paths.sessionsDir, "entry-owned-0.json")), false);
    const updated = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("entry-owned-9", "2026-12-21T00:00:00.000Z", "updated-entry-owned-9"),
    });
    assert.equal(updated.incomplete, false, "same-session update remains writable");
    assert.equal(fs.readdirSync(paths.sessionsDir).length, 2047);

    mutableFs.unlinkSync = (file: fs.PathLike) => {
      if (String(file).endsWith("entry-owned-1.json")) throw new Error("injected digest prune unlink failure");
      return originalUnlink(file);
    };
    syncBuiltinESMExports();
    const interruptedSame = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("entry-total-newer", "2026-12-22T00:00:00.000Z"),
    });
    assert.equal(interruptedSame.incomplete, true);
    assert.equal(fs.readdirSync(paths.sessionsDir).length, 2048, "one interrupted unlink leaves one entry over the total bound");
    assert.ok(fs.existsSync(path.join(paths.sessionsDir, "entry-owned-1.json")));
    fs.unlinkSync = originalUnlink;
    syncBuiltinESMExports();
    const recoveredSame = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("entry-total-newer", "2026-12-22T12:00:00.000Z"),
    });
    assert.equal(recoveredSame.incomplete, false, "same-session retry finishes interrupted pruning at the total bound");
    assert.ok(recoveredSame.pruned >= 1);
    assert.equal(fs.readdirSync(paths.sessionsDir).length, 2047);
    assert.equal(fs.existsSync(path.join(paths.sessionsDir, "entry-owned-1.json")), false);

    mutableFs.unlinkSync = (file: fs.PathLike) => {
      if (String(file).endsWith("entry-owned-2.json")) throw new Error("injected digest prune unlink failure");
      return originalUnlink(file);
    };
    syncBuiltinESMExports();
    const interruptedNew = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("entry-total-third", "2026-12-23T00:00:00.000Z"),
    });
    assert.equal(interruptedNew.incomplete, true);
    assert.equal(fs.readdirSync(paths.sessionsDir).length, 2048);
    fs.unlinkSync = originalUnlink;
    syncBuiltinESMExports();
    const recoveredNew = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("entry-total-fourth", "2026-12-24T00:00:00.000Z"),
    });
    assert.equal(recoveredNew.incomplete, false, "new-save retry finishes interrupted pruning at the total bound");
    assert.equal(fs.readdirSync(paths.sessionsDir).length, 2047);
    assert.ok(fs.existsSync(path.join(paths.sessionsDir, "entry-total-third.json")));
    assert.ok(fs.existsSync(path.join(paths.sessionsDir, "entry-total-fourth.json")));
    assert.equal(fs.existsSync(path.join(paths.sessionsDir, "entry-owned-2.json")), false);
    assert.equal(fs.existsSync(path.join(paths.sessionsDir, "entry-owned-3.json")), false);
    assert.equal(fs.readdirSync(paths.sessionsDir).filter((name) => name.endsWith(".txt")).length, 2037, "unrelated non-JSON files are preserved");

    const paths2 = memoryPaths(f2.workspace, f2.home);
    fs.mkdirSync(paths2.sessionsDir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 5; i++) {
      const digest = make(`small-owned-${i}`, new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 86_400_000).toISOString());
      fs.writeFileSync(path.join(paths2.sessionsDir, `${digest.session_id}.json`), encodeMemory("digest", boundDigest(paths2, digest)), { mode: 0o600 });
    }
    for (let i = 0; i < 2042; i++) {
      fs.writeFileSync(path.join(paths2.sessionsDir, `note-${String(i).padStart(4, "0")}.txt`), "unrelated\n", { mode: 0o600 });
    }
    assert.equal(fs.readdirSync(paths2.sessionsDir).length, 2047);
    assert.throws(() => saveSessionDigest({
      workspace: f2.workspace, homeDir: f2.home, trusted: true,
      digest: make("small-new-session", "2026-12-20T00:00:00.000Z"),
    }), /MEMORY_RETENTION_INCOMPLETE/, "a new entry is refused when retention leaves the directory at the total scan bound");
    assert.equal(fs.readdirSync(paths2.sessionsDir).length, 2047);
    assert.equal(fs.existsSync(path.join(paths2.sessionsDir, "small-new-session.json")), false);
  } finally {
    fs.renameSync = originalRename;
    fs.unlinkSync = originalUnlink;
    syncBuiltinESMExports();
    f.cleanup();
    f2.cleanup();
  }
});

test("refused digest saves preserve existing records before publication", () => {
  const f = fixture();
  const originalRename = fs.renameSync;
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    const make = (sessionId: string, timestamp: string, summary = `summary-${sessionId}`): SessionDigest => ({
      session_id: sessionId, timestamp, branch: "main", summary,
      touched_paths: ["src/a.ts"], promoted_fact_ids: [], tokens: 10,
    });
    for (let i = 0; i < 12; i++) {
      const digest = make(`keep-${String(i).padStart(2, "0")}`, new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 86_400_000).toISOString());
      fs.writeFileSync(path.join(paths.sessionsDir, `${digest.session_id}.json`), encodeMemory("digest", boundDigest(paths, digest)), { mode: 0o600 });
    }
    const snapshot = (): Record<string, string> => Object.fromEntries(
      fs.readdirSync(paths.sessionsDir).sort().map((name) => [name, fs.readFileSync(path.join(paths.sessionsDir, name), "utf8")]),
    );
    const before = snapshot();
    assert.throws(() => saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: { ...make("invalid-incoming", "2026-12-20T00:00:00.000Z"), summary: "s".repeat(MEMORY_LIMITS.projectBytes + 1) },
    }), /memory|oversize|invalid/i);
    assert.deepEqual(snapshot(), before, "invalid incoming record removes no existing digest");

    const conflictPath = path.join(paths.sessionsDir, "conflict-session.json");
    fs.writeFileSync(conflictPath, encodeMemory("digest", boundDigest(paths, make("different-session", "2026-12-20T00:00:00.000Z"))), { mode: 0o600 });
    const withConflict = snapshot();
    assert.throws(() => saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("conflict-session", "2026-12-21T00:00:00.000Z"),
    }), /MEMORY_DIGEST_CONFLICT/);
    assert.deepEqual(snapshot(), withConflict, "destination conflict removes no existing digest");

    const destination = path.join(paths.sessionsDir, "publish-failure-session.json");
    mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
      if (to === destination) throw new Error("injected digest publication failure");
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: make("publish-failure-session", "2026-12-22T00:00:00.000Z"),
    }), /MEMORY_WRITE_FAILED/);
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    assert.deepEqual(snapshot(), withConflict, "failed publication preserves every existing digest beyond the retention target");
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    f.cleanup();
  }
});

test("operator-home workspace keeps global and project atomic metadata distinct", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-memory-homews-")));
  try {
    const paths = memoryPaths(root, root);
    assert.notEqual(paths.projectArchive, paths.operatorArchive);
    assert.notEqual(paths.projectDeleteState, paths.operatorDeleteState);
    assert.notEqual(paths.projectTransaction, paths.operatorTransaction);
    const projectFact = addMemoryFact({
      workspace: root, homeDir: root, tier: "project", trusted: true,
      category: "invariant", statement: "HOME-SHARED-ROOT-PROJECT-FACT", pinned: true, now: NOW,
    });
    const oldActive = fs.readFileSync(paths.projectFacts);
    const oldRecord = decodeMemory("project", oldActive)[0]!;
    const successor = { ...oldRecord, id: "f".repeat(32), statement: "HOME-SHARED-ROOT-PROJECT-SUCCESSOR", supersedes: oldRecord.id };
    writePendingAddJournal(paths, oldActive, encodeMemory("project", [successor]), null, Buffer.from(JSON.stringify(oldRecord) + "\n", "utf8"));
    const globalFact = addMemoryFact({
      workspace: root, homeDir: root, tier: "global", trusted: true,
      category: "invariant", statement: "HOME-SHARED-ROOT-GLOBAL-FACT", now: NOW,
    });
    assert.equal(globalFact.status, "added", "global write does not reconcile the pending project transaction");
    assert.ok(fs.existsSync(paths.projectTransaction), "project transaction journal stays pending for project recovery");
    assert.equal(fs.existsSync(paths.operatorTransaction), false);
    const pinned = setMemoryPin({ workspace: root, homeDir: root, trusted: true, tier: "project", id: successor.id, pinned: false });
    assert.equal(pinned.id, successor.id);
    assert.match(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(oldRecord.id), "project recovery archived into the project archive");
    assert.equal(fs.existsSync(paths.operatorArchive), false, "global archive remains untouched");
    assert.equal(fs.existsSync(paths.projectTransaction), false);

    const sharedId = "home-shared-delete-id";
    const globalFacts = decodeMemory("user", fs.readFileSync(paths.userFacts)).map((fact) => ({ ...fact, id: sharedId }));
    const projectFacts = decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => ({ ...fact, id: sharedId }));
    fs.writeFileSync(paths.userFacts, encodeMemory("user", globalFacts), { mode: 0o600 });
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", projectFacts), { mode: 0o600 });
    const preview = previewMemoryDelete({ workspace: root, homeDir: root, trusted: true, tier: "global", id: sharedId });
    const deleted = deleteMemoryFactDetailed({ workspace: root, homeDir: root, trusted: true, tier: "global", id: sharedId, expectedRevision: preview.revision });
    assert.equal(deleted.tier, "global");
    const loaded = loadMemoryState({ workspace: root, homeDir: root, trusted: true });
    assert.equal(loaded.userFacts.some((fact) => fact.id === sharedId), false);
    assert.equal(loaded.projectFacts.some((fact) => fact.id === sharedId), true, "global tombstone does not suppress a same-ID project fact");
    assert.ok(fs.existsSync(paths.operatorDeleteState));
    assert.equal(fs.existsSync(paths.projectDeleteState), false);
    assert.ok(projectFact.fact.id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("coincident symlinked roots isolate global and project transactions in both alias directions", () => {
  for (const variant of ["workspace-symlink", "home-symlink"] as const) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-memory-alias-")));
    const originalOpen = fs.openSync;
    const originalFsync = fs.fsyncSync;
    try {
      const home = path.join(root, "home");
      fs.mkdirSync(home);
      const alias = path.join(root, "alias");
      fs.symlinkSync(home, alias, "dir");
      const workspace = variant === "workspace-symlink" ? alias : home;
      const homeDir = variant === "workspace-symlink" ? home : alias;
      const paths = memoryPaths(workspace, homeDir);
      assert.notEqual(paths.projectArchive, paths.operatorArchive);
      assert.notEqual(paths.projectDeleteState, paths.operatorDeleteState);
      assert.notEqual(paths.projectTransaction, paths.operatorTransaction);
      const archiveDir = path.resolve(path.dirname(paths.operatorArchive));
      const first = addMemoryFact({
        workspace, homeDir, tier: "global", trusted: true,
        category: "invariant", statement: "SHARED-HOME-GLOBAL-ORIGINAL-FACT", pinned: true, now: NOW,
      });
      const fdPaths = new Map<number, string>();
      let failArchiveSync = true;
      mutableFs.openSync = ((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): number => {
        const fd = mode === undefined ? originalOpen(file, flags) : originalOpen(file, flags, mode);
        if (typeof file === "string") fdPaths.set(fd, path.resolve(file));
        return fd;
      }) as typeof fs.openSync;
      mutableFs.fsyncSync = ((fd: number): void => {
        const target = fdPaths.get(fd);
        if (failArchiveSync && target === archiveDir) {
          failArchiveSync = false;
          throw new Error("injected archive directory sync interruption");
        }
        originalFsync(fd);
      }) as typeof fs.fsyncSync;
      syncBuiltinESMExports();
      assert.throws(() => addMemoryFact({
        workspace, homeDir, tier: "global", trusted: true,
        category: "invariant", statement: "SHARED-HOME-GLOBAL-SUCCESSOR-FACT", supersedes: first.fact.id, now: NOW,
      }), /MEMORY_WRITE_FAILED/);
      assert.ok(fs.existsSync(paths.operatorTransaction), "global transaction journal remains pending");
      assert.match(fs.readFileSync(paths.operatorArchive, "utf8"), new RegExp(first.fact.id), "global eviction is visible");
      const projectAdded = addMemoryFact({
        workspace, homeDir, tier: "project", trusted: true,
        category: "invariant", statement: "SHARED-HOME-PROJECT-ADD-FACT", now: NOW,
      });
      assert.equal(projectAdded.status, "added", "project add does not reconcile or collide with the global journal");
      assert.equal(fs.existsSync(paths.projectTransaction), false);
      assert.ok(fs.existsSync(paths.operatorTransaction), "project write leaves the global journal pending");
      if (fs.existsSync(paths.projectArchive)) {
        assert.doesNotMatch(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(first.fact.id), "project archive does not expose global eviction");
      }
      const active = decodeMemory("user", fs.readFileSync(paths.userFacts));
      const successor = active.find((fact) => fact.statement === "SHARED-HOME-GLOBAL-SUCCESSOR-FACT");
      assert.ok(successor);
      const duplicate = addMemoryFact({
        workspace, homeDir, tier: "global", trusted: true,
        category: successor.category, statement: successor.statement, scopePaths: successor.scope_paths, now: NOW,
      });
      assert.equal(duplicate.status, "duplicate", "global recovery settles its own pending journal");
      assert.equal(fs.existsSync(paths.operatorTransaction), false);
      assert.match(fs.readFileSync(paths.operatorArchive, "utf8"), new RegExp(first.fact.id));
    } finally {
      mutableFs.openSync = originalOpen;
      mutableFs.fsyncSync = originalFsync;
      syncBuiltinESMExports();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("copied prepared delete journals cannot mutate another store", () => {
  const a = fixture();
  const b = fixture();
  const originalRename = fs.renameSync;
  try {
    const pathsA = memoryPaths(a.workspace, a.home);
    const added = addMemoryFact({
      workspace: a.workspace, homeDir: a.home, tier: "project", trusted: true,
      category: "invariant", statement: "COPIED-DELETE-JOURNAL-FACT", pinned: true, now: NOW,
    });
    fs.mkdirSync(path.dirname(pathsA.projectArchive), { recursive: true });
    fs.writeFileSync(pathsA.projectArchive, JSON.stringify(added.fact) + "\n", { mode: 0o600 });
    const preview = previewMemoryDelete({ workspace: a.workspace, homeDir: a.home, trusted: true, tier: "project", id: added.fact.id });
    assert.equal(preview.archiveMatches, 1);
    mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
      if (to === pathsA.projectFacts) throw new Error("injected active replacement failure");
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => deleteMemoryFactDetailed({
      workspace: a.workspace, homeDir: a.home, trusted: true, tier: "project", id: added.fact.id, expectedRevision: preview.revision,
    }), /MEMORY_WRITE_FAILED/);
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    assert.match(fs.readFileSync(pathsA.projectDeleteState, "utf8"), /"stage":"prepared"/);

    const pathsB = memoryPaths(b.workspace, b.home);
    fs.mkdirSync(path.dirname(pathsB.projectFacts), { recursive: true });
    fs.mkdirSync(path.dirname(pathsB.projectArchive), { recursive: true });
    fs.writeFileSync(pathsB.projectFacts, fs.readFileSync(pathsA.projectFacts), { mode: 0o600 });
    fs.writeFileSync(pathsB.projectArchive, fs.readFileSync(pathsA.projectArchive), { mode: 0o600 });
    fs.writeFileSync(pathsB.projectDeleteState, fs.readFileSync(pathsA.projectDeleteState), { mode: 0o600 });
    const copiedActive = fs.readFileSync(pathsB.projectFacts);
    const copiedJournal = fs.readFileSync(pathsB.projectDeleteState);
    assert.throws(() => previewMemoryDelete({ workspace: b.workspace, homeDir: b.home, trusted: true, tier: "project", id: added.fact.id }), /MEMORY_DELETE_CONFLICT/);
    assert.throws(() => deleteMemoryFactDetailed({
      workspace: b.workspace, homeDir: b.home, trusted: true, tier: "project", id: added.fact.id, expectedRevision: preview.revision,
    }), /MEMORY_DELETE_CONFLICT/);
    assert.deepEqual(fs.readFileSync(pathsB.projectFacts), copiedActive);
    assert.deepEqual(fs.readFileSync(pathsB.projectDeleteState), copiedJournal);
    assert.throws(() => addMemoryFact({
      workspace: b.workspace, homeDir: b.home, tier: "project", trusted: true,
      category: "invariant", statement: "UNRELATED-ADD-IN-COPIED-STORE", now: NOW,
    }), /MEMORY_DELETE_CONFLICT/);
    assert.deepEqual(fs.readFileSync(pathsB.projectFacts), copiedActive, "unrelated mutation does not recover copied journal");
    assert.deepEqual(fs.readFileSync(pathsB.projectDeleteState), copiedJournal);
    assert.equal(decodeMemory("project", fs.readFileSync(pathsB.projectFacts)).some((fact) => fact.id === added.fact.id), true);

    const retryPreview = previewMemoryDelete({ workspace: a.workspace, homeDir: a.home, trusted: true, tier: "project", id: added.fact.id });
    assert.equal(retryPreview.revision, preview.revision);
    const recovered = deleteMemoryFactDetailed({
      workspace: a.workspace, homeDir: a.home, trusted: true, tier: "project", id: added.fact.id, expectedRevision: preview.revision,
    });
    assert.equal(recovered.fact.id, added.fact.id);
    assert.equal(decodeMemory("project", fs.readFileSync(pathsA.projectFacts)).length, 0);
    assert.ok(JSON.parse(fs.readFileSync(pathsA.projectDeleteState, "utf8")).entries.every((entry: { stage: string }) => entry.stage === "complete"));
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    a.cleanup();
    b.cleanup();
  }
});

test("copied add journals cannot publish another store's post-image in either tier", () => {
  for (const tier of ["project", "global"] as const) {
    const a = fixture();
    const b = fixture();
    try {
      const pathsA = memoryPaths(a.workspace, a.home);
      const trusted = tier === "project" ? true : undefined;
      const kind = tier === "global" ? "user" : "project";
      const activeA = tier === "global" ? pathsA.userFacts : pathsA.projectFacts;
      const journalA = tier === "global" ? pathsA.operatorTransaction : pathsA.projectTransaction;
      addMemoryFact({
        workspace: a.workspace, homeDir: a.home, tier, trusted,
        category: "invariant", statement: `${tier.toUpperCase()}-ADD-JOURNAL-ORIGINAL`, pinned: true, now: NOW,
      });
      const oldActive = fs.readFileSync(activeA);
      const record = decodeMemory(kind, oldActive)[0]!;
      const successor = { ...record, id: "f".repeat(32), statement: `${tier.toUpperCase()}-ADD-JOURNAL-SUCCESSOR` };
      writePendingAddJournal(pathsA, oldActive, encodeMemory(kind, [successor]), null, Buffer.from(JSON.stringify(record) + "\n", "utf8"), tier);
      const copiedActive = fs.readFileSync(activeA);
      const copiedJournal = fs.readFileSync(journalA);

      const pathsB = memoryPaths(b.workspace, b.home);
      const activeB = tier === "global" ? pathsB.userFacts : pathsB.projectFacts;
      const journalB = tier === "global" ? pathsB.operatorTransaction : pathsB.projectTransaction;
      fs.mkdirSync(path.dirname(activeB), { recursive: true });
      fs.mkdirSync(path.dirname(journalB), { recursive: true });
      fs.writeFileSync(activeB, copiedActive, { mode: 0o600 });
      fs.writeFileSync(journalB, copiedJournal, { mode: 0o600 });
      assert.throws(() => addMemoryFact({
        workspace: b.workspace, homeDir: b.home, tier, trusted,
        category: "invariant", statement: `UNRELATED-${tier.toUpperCase()}-ADD`, now: NOW,
      }), /MEMORY_TRANSACTION_CONFLICT/);
      assert.deepEqual(fs.readFileSync(activeB), copiedActive, "copied journal never publishes another store's post-image");
      assert.deepEqual(fs.readFileSync(journalB), copiedJournal, "copied journal is not cleared");

      const recovered = addMemoryFact({
        workspace: a.workspace, homeDir: a.home, tier, trusted,
        category: "invariant", statement: `${tier.toUpperCase()}-ADD-JOURNAL-RECOVERY`, now: NOW,
      });
      assert.equal(recovered.status, "added");
      assert.equal(fs.existsSync(journalA), false, "the original store settles its own journal");
      const recoveredFacts = decodeMemory(kind, fs.readFileSync(activeA));
      assert.ok(recoveredFacts.some((fact) => fact.id === successor.id), "original store recovered its own post-image");
      assert.ok(fs.existsSync(tier === "global" ? pathsA.operatorArchive : pathsA.projectArchive), "original store published its own archive");
    } finally {
      a.cleanup();
      b.cleanup();
    }
  }
});

test("hardlinked memory records are quarantined until the extra link is removed", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const added = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "HARDLINK-PREFIX-FACT", now: NOW,
    });
    assert.equal(added.status, "added");
    const extra = path.join(path.dirname(paths.projectFacts), "extra-hard-link.jsonl");
    fs.linkSync(paths.projectFacts, extra);
    try {
      const linked = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
      assert.equal(linked.projectFacts.length, 0);
      assert.equal(linked.blocked.project, true);
      assert.ok(linked.diagnostics.some((item) => item.code === "MEMORY_FILE_INVALID"), "hardlink is rejected by the nlink check");
      assert.deepEqual(fs.readFileSync(paths.projectFacts), fs.readFileSync(extra), "quarantined source is unchanged");
    } finally {
      fs.unlinkSync(extra);
    }
    const restored = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(restored.blocked.project, false);
    assert.equal(restored.projectFacts[0]?.statement, "HARDLINK-PREFIX-FACT");
  } finally {
    f.cleanup();
  }
});

test("a file swapped between lstat and open is quarantined by the dev/ino identity check", () => {
  const f = fixture();
  const mutableFs = fs as unknown as { openSync: typeof fs.openSync };
  const originalOpen = fs.openSync;
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const added = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "SWAPPED-PREFIX-FACT", now: NOW,
    });
    assert.equal(added.status, "added");
    const backup = `${paths.projectFacts}.backup`;
    const replacement = path.join(path.dirname(paths.projectFacts), "replacement.jsonl");
    fs.writeFileSync(replacement, encodeMemory("project", []), { mode: 0o600 });
    let swapped = false;
    mutableFs.openSync = ((file: fs.PathLike, flags: string | number, mode?: number) => {
      if (!swapped && String(file) === paths.projectFacts) {
        swapped = true;
        fs.renameSync(paths.projectFacts, backup);
        fs.renameSync(replacement, paths.projectFacts);
      }
      return originalOpen(file, flags, mode);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    try {
      const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
      assert.equal(swapped, true, "the swap path was exercised");
      assert.equal(loaded.projectFacts.length, 0);
      assert.equal(loaded.blocked.project, true);
      assert.ok(loaded.diagnostics.some((item) => item.code === "MEMORY_IDENTITY_CHANGED"));
      assert.equal(decodeMemory("project", fs.readFileSync(paths.projectFacts)).length, 0);
    } finally {
      mutableFs.openSync = originalOpen;
      syncBuiltinESMExports();
    }
    fs.renameSync(backup, paths.projectFacts);
    const restored = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(restored.projectFacts[0]?.statement, "SWAPPED-PREFIX-FACT");
  } finally {
    mutableFs.openSync = originalOpen;
    syncBuiltinESMExports();
    f.cleanup();
  }
});

test("unsafe memory lock files are refused without opening targets outside the store", () => {
  for (const tier of ["project", "global"] as const) {
    const f = fixture();
    try {
      const paths = memoryPaths(f.workspace, f.home);
      const root = tier === "global" ? f.home : fs.realpathSync(f.workspace);
      const lock = path.join(root, ".nexus", "memory", "locks", `${tier}.lock`);
      const outside = path.join(f.root, `${tier}-outside.lock`);
      const trusted = tier === "project" ? true : undefined;
      const attempt = (): unknown => addMemoryFact({
        workspace: f.workspace, homeDir: f.home, tier, trusted,
        category: "invariant", statement: "Review the repository state before committing", now: NOW,
      });
      fs.mkdirSync(path.dirname(lock), { recursive: true });

      fs.symlinkSync(outside, lock);
      assert.throws(attempt, /MEMORY_LOCK_INVALID/);
      assert.equal(fs.existsSync(outside), false, "dangling lock never creates its target outside the store");
      fs.unlinkSync(lock);

      fs.writeFileSync(lock, "", { mode: 0o600 });
      const extraLink = path.join(path.dirname(lock), `${tier}.extra.lock`);
      fs.linkSync(lock, extraLink);
      assert.throws(attempt, /MEMORY_LOCK_INVALID/);
      fs.unlinkSync(extraLink);
      fs.unlinkSync(lock);

      fs.mkdirSync(lock);
      assert.throws(attempt, /MEMORY_LOCK_INVALID/);
      fs.rmdirSync(lock);

      fs.writeFileSync(lock, "", { mode: 0o644 });
      fs.chmodSync(lock, 0o644);
      assert.throws(attempt, /MEMORY_LOCK_INVALID/);
      fs.chmodSync(lock, 0o600);
      fs.unlinkSync(lock);

      const originalOpen = fs.openSync;
      let swapped = false;
      fs.writeFileSync(lock, "", { mode: 0o600 });
      mutableFs.openSync = ((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): number => {
        if (!swapped && String(file) === lock) {
          swapped = true;
          fs.renameSync(lock, `${lock}.backup`);
          fs.symlinkSync(outside, lock);
        }
        return mode === undefined ? originalOpen(file, flags) : originalOpen(file, flags, mode);
      }) as typeof fs.openSync;
      syncBuiltinESMExports();
      try {
        assert.throws(attempt, /MEMORY_LOCK_INVALID/);
        assert.equal(swapped, true, "the lstat/open swap path was exercised");
        assert.equal(fs.existsSync(outside), false);
      } finally {
        mutableFs.openSync = originalOpen;
        syncBuiltinESMExports();
        if (fs.existsSync(lock)) fs.unlinkSync(lock);
        if (fs.existsSync(`${lock}.backup`)) fs.renameSync(`${lock}.backup`, lock);
      }
      void paths;
    } finally {
      f.cleanup();
    }
  }
});

test("project lock serializes writers per canonical worktree across operator homes", () => {
  const f = fixture();
  try {
    const home2 = path.join(f.root, "home2");
    fs.mkdirSync(home2);
    const lockFile = path.join(fs.realpathSync(f.workspace), ".nexus", "memory", "locks", "project.lock");
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const fd = fs.openSync(lockFile, "a+", 0o600);
    try {
      flockSync(fd, "exnb");
      assert.throws(() => addMemoryFact({
        workspace: f.workspace, homeDir: home2, tier: "project", trusted: true,
        category: "invariant", statement: "SECOND-HOME-BLOCKED-WRITER", now: NOW,
      }), /MEMORY_BUSY|EAGAIN|Resource temporarily unavailable|busy|lock/i);
      assert.equal(fs.existsSync(memoryPaths(f.workspace, home2).projectFacts), false);
    } finally {
      fs.closeSync(fd);
    }
    const added = addMemoryFact({
      workspace: f.workspace, homeDir: home2, tier: "project", trusted: true,
      category: "invariant", statement: "SECOND-HOME-WRITER", now: NOW,
    });
    assert.equal(added.status, "added");
    assert.match(fs.readFileSync(memoryPaths(f.workspace, home2).projectFacts, "utf8"), new RegExp(added.fact.id));
  } finally {
    f.cleanup();
  }
});

test("global previews avoid resolving untrusted project memory paths", () => {
  const f = fixture();
  const originalRealpath = fs.realpathSync;
  const mutableFsRealpath = fs as unknown as { realpathSync: typeof fs.realpathSync };
  try {
    const globalAdded = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "global", trusted: false,
      category: "invariant", statement: "Keep global preview facts in operator memory", now: NOW,
    });
    const external = path.join(f.root, "external-global-preview");
    fs.mkdirSync(external);
    fs.symlinkSync(external, path.join(f.workspace, ".nexus"), "dir");
    const projectLookups: string[] = [];
    mutableFsRealpath.realpathSync = ((file: fs.PathLike): string => {
      const text = String(file);
      if (text.startsWith(f.workspace) || text.startsWith(external)) projectLookups.push(text);
      return originalRealpath(file);
    }) as typeof fs.realpathSync;
    syncBuiltinESMExports();
    try {
      addMemoryFact({
        workspace: f.workspace, homeDir: f.home, tier: "global", trusted: false,
        category: "invariant", statement: "Keep global add previews read only", now: NOW, dryRun: true,
      });
      previewMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: false, tier: "global", id: globalAdded.fact.id, pinned: true });
      previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: false, tier: "global", id: globalAdded.fact.id });
      pruneMemoryFacts({ workspace: f.workspace, homeDir: f.home, trusted: false, tier: "global", dryRun: true, now: NOW });
      loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: false });
      loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: false, prefixOnly: true });
      assert.deepEqual(projectLookups, [], "global untrusted previews resolve zero workspace/project paths");
    } finally {
      mutableFsRealpath.realpathSync = originalRealpath;
      syncBuiltinESMExports();
    }
  } finally {
    mutableFsRealpath.realpathSync = originalRealpath;
    syncBuiltinESMExports();
    f.cleanup();
  }
});

test("project runtime files require a verified ignore policy before publication", () => {
  const f = fixture();
  const saved = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  try {
    execFileSync("git", ["init", "-q"], { cwd: f.workspace });
    const paths = memoryPaths(f.workspace, f.home);
    if (process.platform !== "linux") {
      assert.throws(() => addMemoryFact({
        workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
        category: "invariant", statement: "Unsupported platform must fail closed before runtime files", now: NOW,
      }), /MEMORY_IGNORE_UNSAFE/);
      assert.equal(fs.existsSync(paths.projectFacts), false, "unsupported platform publishes no project runtime files");
      return;
    }
    const fact = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "Existing project fact before ignore damage", pinned: true, now: NOW,
    });
    fs.writeFileSync(path.join(f.workspace, ".nexus", ".gitignore"), "# BEGIN Nexus memory v1\n", { mode: 0o644 });
    assert.throws(() => deleteMemoryFact({ workspace: f.workspace, homeDir: f.home, trusted: true, id: fact.fact.id }), /MEMORY_IGNORE_UNSAFE/);
    assert.equal(fs.existsSync(paths.projectDeleteState), false, "delete state is not created before ignore verification");
    assert.equal(decodeMemory("project", fs.readFileSync(paths.projectFacts)).length, 1, "active fact remains unchanged");
    assert.throws(() => saveWorkingState({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      state: { session_id: "s1", active_goal: "goal", modified_files: [], verified_invariants: [], failed_attempts: [], next_step: null, tokens: 1 },
    }), /MEMORY_IGNORE_UNSAFE/);
    assert.equal(fs.existsSync(paths.working), false, "working state is not created before ignore verification");
    assert.throws(() => saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: { session_id: "s1", timestamp: NOW.toISOString(), branch: "main", summary: "summary", touched_paths: [], promoted_fact_ids: [], tokens: 1 },
    }), /MEMORY_IGNORE_UNSAFE/);
    assert.equal(fs.existsSync(paths.sessionsDir), false, "session digest directory is not created before ignore verification");
    assert.throws(() => setMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, id: fact.fact.id, pinned: false }), /MEMORY_IGNORE_UNSAFE/);
  } finally {
    if (saved === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = saved;
    f.cleanup();
  }
});

test("failed active or archive publish rolls back the two-file update and retries cleanly", () => {
  const f = fixture();
  try {
    const first = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Transactional original fact", pinned: true, now: NOW });
    const paths = memoryPaths(f.workspace, f.home);
    const originalRename = fs.renameSync;
    try {
      // Opposite failure ordering: archive is valid but the active-store rename fails first.
      mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
        if (to === paths.projectFacts) throw new Error("injected active publish failure");
        return originalRename(from, to);
      };
      syncBuiltinESMExports();
      assert.throws(() => addMemoryFact({
        workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
        category: "invariant", statement: "Successor blocked at active publish", supersedes: first.fact.id, now: NOW,
      }), /MEMORY_WRITE_FAILED/);
      assert.deepEqual(decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => fact.id), [first.fact.id]);
      assert.equal(fs.existsSync(paths.projectArchive), false, "failed active publish leaves archive absent/unchanged");
      assert.equal(fs.existsSync(paths.projectTransaction), false, "failed active publish settles/removes its journal");

      // Archive rename fails after active publish: the active file is rolled back to its old bytes.
      mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
        if (to === paths.projectArchive) throw new Error("injected archive publish failure");
        return originalRename(from, to);
      };
      syncBuiltinESMExports();
      assert.throws(() => addMemoryFact({
        workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
        category: "invariant", statement: "Successor blocked at archive publish", supersedes: first.fact.id, now: NOW,
      }), /MEMORY_ARCHIVE_FAILED/);
      assert.deepEqual(decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => fact.id), [first.fact.id], "archive failure rolls active back");
      assert.equal(fs.existsSync(paths.projectArchive), false, "failed archive publish leaves archive unchanged");
      assert.equal(fs.existsSync(paths.projectTransaction), false, "rolled-back transaction journal is cleared");

      // Journal publication failure cleans both prepared temp files and leaves both stores unchanged.
      mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
        if (to === paths.projectTransaction) throw new Error("injected journal publish failure");
        return originalRename(from, to);
      };
      syncBuiltinESMExports();
      assert.throws(() => addMemoryFact({
        workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
        category: "invariant", statement: "Successor blocked at journal publish", supersedes: first.fact.id, now: NOW,
      }), /MEMORY_TRANSACTION_FAILED/);
      assert.deepEqual(decodeMemory("project", fs.readFileSync(paths.projectFacts)).map((fact) => fact.id), [first.fact.id]);
      assert.equal(fs.existsSync(paths.projectArchive), false);
      for (const dir of [path.dirname(paths.projectFacts), path.dirname(paths.projectArchive)]) {
        if (fs.existsSync(dir)) assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), [], `no prepared temp files remain in ${dir}`);
      }
    } finally {
      fs.renameSync = originalRename;
      syncBuiltinESMExports();
    }
    const retry = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "Successor after transactional failure repair", supersedes: first.fact.id, now: NOW,
    });
    assert.equal(retry.status, "added");
    assert.match(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(first.fact.id));
    assert.equal(decodeMemory("project", fs.readFileSync(paths.projectFacts)).length, 1);
    assert.equal(fs.existsSync(paths.projectTransaction), false);
  } finally {
    f.cleanup();
  }
});

test("a pin write that fails its post-rename directory sync rolls back and can be retried", () => {
  const f = fixture();
  const paths = memoryPaths(f.workspace, f.home);
  const originalOpen = fs.openSync;
  const originalFsync = fs.fsyncSync;
  const originalRename = fs.renameSync;
  try {
    const fact = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Pin publication survives sync failure", now: NOW });
    const before = fs.readFileSync(paths.projectFacts);
    const fdPaths = new Map<number, string>();
    let activeRenamed = false;
    let failedSync = false;
    mutableFs.openSync = ((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): number => {
      const fd = mode === undefined ? originalOpen(file, flags) : originalOpen(file, flags, mode);
      if (typeof file === "string") fdPaths.set(fd, path.resolve(file));
      return fd;
    }) as typeof fs.openSync;
    mutableFs.renameSync = ((from: fs.PathLike, to: fs.PathLike): void => {
      originalRename(from, to);
      if (to === paths.projectFacts) activeRenamed = true;
    }) as typeof fs.renameSync;
    mutableFs.fsyncSync = ((fd: number): void => {
      if (activeRenamed && !failedSync && fdPaths.get(fd) === path.dirname(paths.projectFacts)) {
        failedSync = true;
        throw new Error("injected active directory sync failure after rename");
      }
      originalFsync(fd);
    }) as typeof fs.fsyncSync;
    syncBuiltinESMExports();
    assert.throws(() => setMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, id: fact.fact.id, pinned: true }), /MEMORY_ARCHIVE_FAILED/);
    assert.deepEqual(fs.readFileSync(paths.projectFacts), before, "the visible post-image is reconciled to the original bytes");
    assert.equal(fs.existsSync(paths.projectTransaction), false, "the transaction is settled after rollback");

    mutableFs.openSync = originalOpen;
    mutableFs.renameSync = originalRename;
    mutableFs.fsyncSync = originalFsync;
    syncBuiltinESMExports();
    assert.equal(setMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, id: fact.fact.id, pinned: true }).pinned, true);
  } finally {
    mutableFs.openSync = originalOpen;
    mutableFs.renameSync = originalRename;
    mutableFs.fsyncSync = originalFsync;
    syncBuiltinESMExports();
    f.cleanup();
  }
});

function writePendingAddJournal(
  paths: ReturnType<typeof memoryPaths>, oldActive: Buffer, newActive: Buffer, oldArchive: Buffer | null, newArchive: Buffer,
  tier: "global" | "project" = "project",
): void {
  const digest = (bytes: Buffer | null): string => bytes === null ? "absent" : createHash("sha256").update(bytes).digest("hex");
  const active = tier === "global" ? paths.userFacts : paths.projectFacts;
  const journal = tier === "global" ? paths.operatorTransaction : paths.projectTransaction;
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(active, newActive, { mode: 0o600 });
  fs.writeFileSync(journal, JSON.stringify({
    schemaVersion: 1, id: "pending-txn", tier, destination: storeDestinationIdentity(paths, tier),
    oldActiveDigest: digest(oldActive), newActiveDigest: digest(newActive),
    oldArchiveDigest: digest(oldArchive), newArchiveDigest: digest(newArchive),
    newActiveBase64: newActive.toString("base64"), newArchiveBase64: newArchive.toString("base64"),
  }) + "\n", { mode: 0o600 });
}

test("pin, delete and prune settle pending add transactions under the tier lock before mutating", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const first = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Pending transaction original fact", pinned: true, now: NOW });
    const oldActive = fs.readFileSync(paths.projectFacts);
    const oldRecord = decodeMemory("project", oldActive)[0]!;
    const successor = { ...oldRecord, id: "b".repeat(32), statement: "Pending transaction successor fact", supersedes: oldRecord.id };
    const newActive = encodeMemory("project", [successor]);
    const newArchive = Buffer.from(JSON.stringify(oldRecord) + "\n", "utf8");
    writePendingAddJournal(paths, oldActive, newActive, null, newArchive);
    const pinned = setMemoryPin({ workspace: f.workspace, homeDir: f.home, trusted: true, id: successor.id, pinned: false });
    assert.equal(pinned.id, successor.id);
    assert.match(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(oldRecord.id), "pin settles the pending archive publication first");
    assert.equal(fs.existsSync(paths.projectTransaction), false);

    const f2 = fixture();
    try {
      const paths2 = memoryPaths(f2.workspace, f2.home);
      const first2 = addMemoryFact({ workspace: f2.workspace, homeDir: f2.home, tier: "project", trusted: true, category: "invariant", statement: "Pending delete original fact", pinned: true, now: NOW });
      const oldActive2 = fs.readFileSync(paths2.projectFacts);
      const oldRecord2 = decodeMemory("project", oldActive2)[0]!;
      const successor2 = { ...oldRecord2, id: "c".repeat(32), statement: "Pending delete successor fact", supersedes: oldRecord2.id };
      writePendingAddJournal(paths2, oldActive2, encodeMemory("project", [successor2]), null, Buffer.from(JSON.stringify(oldRecord2) + "\n", "utf8"));
      const removed = deleteMemoryFact({ workspace: f2.workspace, homeDir: f2.home, trusted: true, id: successor2.id });
      assert.equal(removed.id, successor2.id);
      assert.match(fs.readFileSync(paths2.projectArchive, "utf8"), new RegExp(oldRecord2.id), "delete settles the pending archive before removing the active record");
      assert.equal(fs.existsSync(paths2.projectTransaction), false);
      assert.deepEqual(decodeMemory("project", fs.readFileSync(paths2.projectFacts)), []);
    } finally {
      f2.cleanup();
    }

    const f3 = fixture();
    try {
      const paths3 = memoryPaths(f3.workspace, f3.home);
      const first3 = addMemoryFact({ workspace: f3.workspace, homeDir: f3.home, tier: "project", trusted: true, category: "invariant", statement: "Pending prune original fact", pinned: true, now: NOW });
      const oldActive3 = fs.readFileSync(paths3.projectFacts);
      const oldRecord3 = decodeMemory("project", oldActive3)[0]!;
      const stale = {
        ...oldRecord3, id: "d".repeat(32), category: "build_env" as const, statement: "npm test builds cli/package.json",
        pinned: false, created_at: "2026-01-01T00:00:00.000Z", last_used_at: "2026-01-01T00:00:00.000Z",
      };
      writePendingAddJournal(paths3, oldActive3, encodeMemory("project", [stale]), null, Buffer.from(JSON.stringify(oldRecord3) + "\n", "utf8"));
      const preview = pruneMemoryFacts({ workspace: f3.workspace, homeDir: f3.home, trusted: true, tier: "project", dryRun: true, now: NOW });
      const applied = pruneMemoryFacts({ workspace: f3.workspace, homeDir: f3.home, trusted: true, tier: "project", expectedRevision: preview.revision, now: NOW });
      assert.deepEqual(applied.removed.map((fact) => fact.id), [stale.id]);
      assert.match(fs.readFileSync(paths3.projectArchive, "utf8"), new RegExp(oldRecord3.id), "prune settles the pending archive first");
      assert.equal(fs.existsSync(paths3.projectTransaction), false);
    } finally {
      f3.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("delete journal reconciles unresolved deletions under the lock and rotates only completed tombstones", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const first = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Unresolved delete suppressed fact", pinned: true, now: NOW });
    const second = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Second deletable fact", now: NOW });
    const third = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Third fact after full journal", now: NOW });
    const complete = Array.from({ length: 256 - 1 }, (_, i) => ({
      id: `complete-${i}`, tier: "project", revision: "a".repeat(64), archiveMatches: 0, stage: "complete",
    }));
    const activeBefore = encodeMemory("project", [first.fact, second.fact, third.fact]);
    const activeAfterFirst = encodeMemory("project", [second.fact, third.fact]);
    const prepared = {
      id: first.fact.id, tier: "project", revision: "b".repeat(64), archiveMatches: 0, stage: "prepared", destination: storeDestinationIdentity(paths, "project"),
      oldActiveDigest: digestOf(activeBefore), newActiveDigest: digestOf(activeAfterFirst),
      oldArchiveDigest: "absent", newArchiveDigest: "absent",
    };
    fs.mkdirSync(path.dirname(paths.projectDeleteState), { recursive: true });
    fs.writeFileSync(paths.projectDeleteState, JSON.stringify({ schemaVersion: 1, entries: [...complete, prepared] }) + "\n", { mode: 0o600 });
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.ok(!loaded.projectFacts.some((fact) => fact.id === first.fact.id), "unresolved prepared delete suppresses recall/admission");
    const removed = deleteMemoryFact({ workspace: f.workspace, homeDir: f.home, trusted: true, id: second.fact.id });
    assert.equal(removed.id, second.fact.id);
    const after = JSON.parse(fs.readFileSync(paths.projectDeleteState, "utf8")) as { entries: Array<{ id: string; stage: string }> };
    assert.equal(after.entries.length, 256);
    assert.ok(after.entries.every((entry) => entry.stage === "complete"), "prepared deletion is recovered before the new mutation");
    assert.ok(!after.entries.some((entry) => entry.id === "complete-0"), "oldest completed tombstones rotate first");

    const remainingActive = fs.readFileSync(paths.projectFacts);
    const remainingDigest = digestOf(remainingActive);
    const fullPrepared = Array.from({ length: 256 }, (_, i) => ({
      id: i === 0 ? first.fact.id : `prepared-${i}`, tier: "project", revision: "c".repeat(64), archiveMatches: 0, stage: "prepared", destination: storeDestinationIdentity(paths, "project"),
      oldActiveDigest: remainingDigest, newActiveDigest: remainingDigest,
      oldArchiveDigest: "absent", newArchiveDigest: "absent",
    }));
    fs.writeFileSync(paths.projectDeleteState, JSON.stringify({ schemaVersion: 1, entries: fullPrepared }) + "\n", { mode: 0o600 });
    const removedThird = deleteMemoryFact({ workspace: f.workspace, homeDir: f.home, trusted: true, id: third.fact.id });
    assert.equal(removedThird.id, third.fact.id, "a full prepared journal is reconciled before accepting the next delete");
    const fullAfter = JSON.parse(fs.readFileSync(paths.projectDeleteState, "utf8")) as { entries: Array<{ stage: string }> };
    assert.ok(fullAfter.entries.length <= 256 && fullAfter.entries.every((entry) => entry.stage === "complete"));
  } finally {
    f.cleanup();
  }
});

test("delete interrupted between active removal and completion recovers from preview and confirmation", () => {
  const f = fixture();
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const originalRename = fs.renameSync;
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const fact = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Interrupted delete recovery fact", pinned: true, now: NOW });
    const preview = previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, id: fact.fact.id });
    let stateRenames = 0;
    mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
      if (to === paths.projectDeleteState) {
        stateRenames++;
        if (stateRenames === 2) throw new Error("injected complete-state failure");
      }
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => deleteMemoryFactDetailed({
      workspace: f.workspace, homeDir: f.home, trusted: true, id: fact.fact.id, expectedRevision: preview.revision,
    }), /MEMORY_DELETE_STATE_FAILED/);
    assert.deepEqual(decodeMemory("project", fs.readFileSync(paths.projectFacts)), [], "active record was removed before interruption");
    const pending = JSON.parse(fs.readFileSync(paths.projectDeleteState, "utf8")) as { entries: Array<{ id: string; stage: string; revision: string; fact?: unknown }> };
    assert.equal(pending.entries.at(-1)?.stage, "prepared");
    assert.ok(pending.entries.at(-1)?.fact, "prepared delete retained the target fact privately");
    fs.renameSync = originalRename;
    syncBuiltinESMExports();

    const recoveredPreview = previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, id: fact.fact.id });
    assert.equal(recoveredPreview.fact.id, fact.fact.id, "preview recovers from the pending delete journal when active is absent");
    assert.equal(recoveredPreview.revision, pending.entries.at(-1)?.revision);
    const recovered = deleteMemoryFactDetailed({
      workspace: f.workspace, homeDir: f.home, trusted: true, id: fact.fact.id, expectedRevision: recoveredPreview.revision,
    });
    assert.equal(recovered.fact.id, fact.fact.id);
    const settled = JSON.parse(fs.readFileSync(paths.projectDeleteState, "utf8")) as { entries: Array<{ id: string; stage: string; fact?: unknown }> };
    assert.ok(settled.entries.every((entry) => entry.stage === "complete"), "prepared deletion is settled");
    assert.equal(settled.entries.find((entry) => entry.id === fact.fact.id)?.fact, undefined, "completed tombstone drops private fact copy");
    assert.equal(loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true }).projectFacts.length, 0);
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("delete recovery syncs the archive directory before settling a visible purge post-image", () => {
  const f = fixture();
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const originalOpen = fs.openSync;
  const originalFsync = fs.fsyncSync;
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const archiveDir = path.resolve(path.dirname(paths.projectArchive));
    const added = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "PURGE-SYNC-ARCHIVE-FACT", pinned: true, now: NOW });
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.writeFileSync(paths.projectArchive, JSON.stringify(added.fact) + "\n", { mode: 0o600 });
    const preview = previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id });
    const fdPaths = new Map<number, string>();
    const syncedDirs: string[] = [];
    let failArchiveSync = true;
    mutableFs.openSync = ((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): number => {
      const fd = mode === undefined ? originalOpen(file, flags) : originalOpen(file, flags, mode);
      if (typeof file === "string") fdPaths.set(fd, path.resolve(file));
      return fd;
    }) as typeof fs.openSync;
    mutableFs.fsyncSync = ((fd: number): void => {
      const target = fdPaths.get(fd);
      if (target) syncedDirs.push(target);
      if (failArchiveSync && target === archiveDir) {
        failArchiveSync = false;
        throw new Error("injected archive directory sync interruption");
      }
      originalFsync(fd);
    }) as typeof fs.fsyncSync;
    syncBuiltinESMExports();
    assert.throws(() => deleteMemoryFactDetailed({
      workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id, expectedRevision: preview.revision,
    }), /MEMORY_ARCHIVE_FAILED/);
    assert.equal(fs.readFileSync(paths.projectArchive, "utf8"), "", "archive purge post-image is visible");
    assert.equal(decodeMemory("project", fs.readFileSync(paths.projectFacts)).length, 1, "active record remains before recovery");
    const pending = JSON.parse(fs.readFileSync(paths.projectDeleteState, "utf8")) as { entries: Array<{ stage: string }> };
    assert.equal(pending.entries.at(-1)?.stage, "prepared");

    syncedDirs.length = 0;
    const resumedPreview = previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id });
    const recovered = deleteMemoryFactDetailed({
      workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id, expectedRevision: resumedPreview.revision,
    });
    assert.equal(recovered.fact.id, added.fact.id);
    assert.ok(syncedDirs.includes(archiveDir), "recovery synced the archive directory before settling the visible post-image");
    const settled = JSON.parse(fs.readFileSync(paths.projectDeleteState, "utf8")) as { entries: Array<{ stage: string }> };
    assert.equal(settled.entries.at(-1)?.stage, "complete");
    assert.equal(decodeMemory("project", fs.readFileSync(paths.projectFacts)).length, 0);
  } finally {
    mutableFs.openSync = originalOpen;
    mutableFs.fsyncSync = originalFsync;
    syncBuiltinESMExports();
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("add recovery syncs both post-image directories before clearing a journal interrupted after archive rename", () => {
  const f = fixture();
  const originalOpen = fs.openSync;
  const originalFsync = fs.fsyncSync;
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const activeDir = path.resolve(path.dirname(paths.projectFacts));
    const archiveDir = path.resolve(path.dirname(paths.projectArchive));
    const first = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "TXN-SYNC-ORIGINAL-FACT", pinned: true, now: NOW });
    const fdPaths = new Map<number, string>();
    const syncedDirs: string[] = [];
    let failArchiveSync = true;
    mutableFs.openSync = ((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): number => {
      const fd = mode === undefined ? originalOpen(file, flags) : originalOpen(file, flags, mode);
      if (typeof file === "string") fdPaths.set(fd, path.resolve(file));
      return fd;
    }) as typeof fs.openSync;
    mutableFs.fsyncSync = ((fd: number): void => {
      const target = fdPaths.get(fd);
      if (target) syncedDirs.push(target);
      if (failArchiveSync && target === archiveDir) {
        failArchiveSync = false;
        throw new Error("injected archive directory sync interruption");
      }
      originalFsync(fd);
    }) as typeof fs.fsyncSync;
    syncBuiltinESMExports();
    assert.throws(() => addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: "invariant", statement: "TXN-SYNC-SUCCESSOR-FACT", supersedes: first.fact.id, now: NOW,
    }), /MEMORY_WRITE_FAILED/);
    assert.ok(fs.existsSync(paths.projectTransaction), "transaction journal remains after archive-directory sync interruption");
    assert.match(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(first.fact.id), "archive post-image is visible");
    const activeNew = decodeMemory("project", fs.readFileSync(paths.projectFacts));
    assert.equal(activeNew.length, 1);
    assert.notEqual(activeNew[0]!.id, first.fact.id, "active post-image is visible");
    assert.equal(activeNew[0]!.statement, "TXN-SYNC-SUCCESSOR-FACT");

    syncedDirs.length = 0;
    const duplicate = addMemoryFact({
      workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true,
      category: activeNew[0]!.category, statement: activeNew[0]!.statement, scopePaths: activeNew[0]!.scope_paths, now: NOW,
    });
    assert.equal(duplicate.status, "duplicate");
    assert.ok(syncedDirs.includes(activeDir), "recovery synced the active directory before settling the visible post-image");
    assert.ok(syncedDirs.includes(archiveDir), "recovery synced the archive directory before settling the visible post-image");
    assert.equal(fs.existsSync(paths.projectTransaction), false, "settled transaction journal is cleared");
  } finally {
    mutableFs.openSync = originalOpen;
    mutableFs.fsyncSync = originalFsync;
    syncBuiltinESMExports();
    f.cleanup();
  }
});

test("private memory reads enforce owner-only permissions while project facts remain shareable", () => {
  const f = fixture();
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const global = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "global", category: "invariant", statement: "Private operator fact", now: NOW });
    const project = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Shareable project fact", now: NOW });
    saveWorkingState({ workspace: f.workspace, homeDir: f.home, trusted: true, state: { session_id: "s1", active_goal: "goal", modified_files: [], verified_invariants: [], failed_attempts: [], next_step: null, tokens: 1 } });
    saveSessionDigest({ workspace: f.workspace, homeDir: f.home, trusted: true, digest: { session_id: "s1", timestamp: NOW.toISOString(), branch: "main", summary: "digest", touched_paths: [], promoted_fact_ids: [], tokens: 1 } });
    const baseline = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(baseline.userFacts.length, 1);
    assert.equal(baseline.projectFacts.length, 1);
    assert.ok(baseline.working && baseline.digests.length === 1);

    fs.chmodSync(paths.userFacts, 0o644);
    const unsafeFile = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(unsafeFile.userFacts.length, 0, "operator fact file with group/other permissions is not admitted");
    assert.ok(unsafeFile.diagnostics.some((item) => item.code === "MEMORY_PERMISSIONS_INVALID"));
    fs.chmodSync(paths.userFacts, 0o600);

    fs.chmodSync(path.dirname(paths.userFacts), 0o755);
    const unsafeDir = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(unsafeDir.userFacts.length, 0, "operator memory directory must be private");
    assert.ok(unsafeDir.diagnostics.some((item) => item.code === "MEMORY_PERMISSIONS_INVALID"));
    fs.chmodSync(path.dirname(paths.userFacts), 0o700);

    fs.chmodSync(paths.projectFacts, 0o644);
    const sharedProject = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(sharedProject.projectFacts.length, 1, "Git-shareable project facts preserve normal file permissions");
    assert.equal(sharedProject.projectFacts[0]?.id, project.fact.id);

    fs.chmodSync(paths.working, 0o644);
    const unsafeWorking = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(unsafeWorking.working, null, "project runtime working state requires private permissions");
    assert.ok(unsafeWorking.diagnostics.some((item) => item.code === "MEMORY_PERMISSIONS_INVALID"));

    const digestFile = path.join(paths.sessionsDir, "s1.json");
    fs.chmodSync(digestFile, 0o644);
    const unsafeDigest = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(unsafeDigest.digests.length, 0, "session digest files require private permissions");
    assert.ok(unsafeDigest.diagnostics.some((item) => item.code === "MEMORY_PERMISSIONS_INVALID"));
    assert.equal(global.fact.id.length, 32);
  } finally {
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("prefixOnly loads skip working state and session digest reads", () => {
  const f = fixture();
  try {
    addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Prefix only project fact", pinned: true, now: NOW });
    saveWorkingState({ workspace: f.workspace, homeDir: f.home, trusted: true, state: { session_id: "s1", active_goal: "goal", modified_files: [], verified_invariants: [], failed_attempts: [], next_step: null, tokens: 1 } });
    saveSessionDigest({ workspace: f.workspace, homeDir: f.home, trusted: true, digest: { session_id: "s1", timestamp: NOW.toISOString(), branch: "main", summary: "digest", touched_paths: [], promoted_fact_ids: [], tokens: 1 } });
    const prefix = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true, prefixOnly: true });
    assert.equal(prefix.projectFacts.length, 1);
    assert.equal(prefix.working, null);
    assert.deepEqual(prefix.digests, []);
    assert.equal(prefix.diagnostics.length, 0);
  } finally {
    f.cleanup();
  }
});

test("digest retention reports incomplete when a stale digest cannot be removed", () => {
  const f = fixture();
  const originalUnlink = fs.unlinkSync;
  try {
    const paths = memoryPaths(f.workspace, f.home);
    fs.mkdirSync(paths.sessionsDir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 11; i++) {
      const timestamp = new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 1000).toISOString();
      const digest: SessionDigest = { session_id: `s-${i}`, timestamp, branch: "main", summary: `summary-${i}`, touched_paths: [], promoted_fact_ids: [], tokens: 1 };
      fs.writeFileSync(path.join(paths.sessionsDir, `s-${i}.json`), encodeMemory("digest", boundDigest(paths, digest)), { mode: 0o600 });
    }
    mutableFs.unlinkSync = (file: fs.PathLike) => {
      if (String(file).endsWith("s-0.json")) throw new Error("injected unlink denial");
      return originalUnlink(file);
    };
    syncBuiltinESMExports();
    const retention = saveSessionDigest({
      workspace: f.workspace, homeDir: f.home, trusted: true,
      digest: { session_id: "s-new", timestamp: "2026-12-20T00:00:00.000Z", branch: "main", summary: "new", touched_paths: [], promoted_fact_ids: [], tokens: 1 },
    });
    assert.equal(retention.incomplete, true, "failed stale deletion reports incomplete retention");
    assert.ok(fs.existsSync(path.join(paths.sessionsDir, "s-0.json")));
  } finally {
    fs.unlinkSync = originalUnlink;
    syncBuiltinESMExports();
    f.cleanup();
  }
});

test("delete recovery stops on conflicting active revision after interruption", () => {
  const f = fixture();
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const originalRename = fs.renameSync;
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const added = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "Conflicting delete original fact", pinned: true, now: NOW });
    const preview = previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id });
    mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
      if (to === paths.projectFacts) throw new Error("injected active failure for conflict test");
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => deleteMemoryFactDetailed({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id, expectedRevision: preview.revision }), /MEMORY_WRITE_FAILED/);
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    const current = decodeMemory("project", fs.readFileSync(paths.projectFacts))[0]!;
    const changed = { ...current, statement: "Changed by another writer after interruption" };
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", [changed]), { mode: 0o600 });
    const pendingRevision = JSON.parse(fs.readFileSync(paths.projectDeleteState, "utf8")).entries.find((entry: { id: string }) => entry.id === added.fact.id).revision;
    assert.throws(() => deleteMemoryFactDetailed({ workspace: f.workspace, homeDir: f.home, trusted: true, id: added.fact.id, expectedRevision: pendingRevision }), /MEMORY_DELETE_CONFLICT/);
    assert.equal(decodeMemory("project", fs.readFileSync(paths.projectFacts))[0]?.statement, "Changed by another writer after interruption", "conflicting newer fact is preserved");
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("partial digest journals are rejected and legacy prepared entries fail closed without deleting", () => {
  const f = fixture();
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const fact = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "LEGACY-JOURNAL-FACT", pinned: true, now: NOW });
    fs.mkdirSync(path.dirname(paths.projectDeleteState), { recursive: true });
    const legacy = { id: fact.fact.id, tier: "project", revision: "a".repeat(64), archiveMatches: 0, stage: "prepared", fact: fact.fact };
    fs.writeFileSync(paths.projectDeleteState, JSON.stringify({ schemaVersion: 1, entries: [legacy] }) + "\n", { mode: 0o600 });
    assert.throws(() => deleteMemoryFactDetailed({ workspace: f.workspace, homeDir: f.home, trusted: true, id: fact.fact.id, expectedRevision: "a".repeat(64) }), /MEMORY_DELETE_CONFLICT/);
    assert.equal(decodeMemory("project", fs.readFileSync(paths.projectFacts)).length, 1, "legacy prepared entry cannot delete active fact without verified digests");
    const partial = { ...legacy, oldActiveDigest: "b".repeat(64) };
    fs.writeFileSync(paths.projectDeleteState, JSON.stringify({ schemaVersion: 1, entries: [partial] }) + "\n", { mode: 0o600 });
    const withheld = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(withheld.projectFacts.length, 0, "invalid deletion journal withholds project facts instead of re-admitting");
    assert.ok(withheld.diagnostics.some((item) => item.code === "MEMORY_DELETE_STATE_INVALID"));
    assert.ok(withheld.warnings.some((warning) => warning.includes("invalid deletion journal")));
    const withheldPrefix = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true, prefixOnly: true });
    assert.equal(withheldPrefix.projectFacts.length, 0, "prefix-only read withholds facts for invalid journal");
    assert.throws(() => deleteMemoryFactDetailed({ workspace: f.workspace, homeDir: f.home, trusted: true, id: fact.fact.id, expectedRevision: "a".repeat(64) }), /MEMORY_DELETE_STATE_INVALID/);
    assert.equal(decodeMemory("project", fs.readFileSync(paths.projectFacts)).length, 1);
  } finally {
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("archive-only deletion retries cleanly when the active facts file is absent", () => {
  const f = fixture();
  const savedTrust = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  const originalRename = fs.renameSync;
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const original = addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "ABSENT-ACTIVE-ARCHIVED-FACT", pinned: true, now: NOW });
    addMemoryFact({ workspace: f.workspace, homeDir: f.home, tier: "project", trusted: true, category: "invariant", statement: "ABSENT-ACTIVE-SUCCESSOR-FACT", supersedes: original.fact.id, now: NOW });
    fs.rmSync(paths.projectFacts);
    const preview = previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, id: original.fact.id });
    mutableFs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
      if (to === paths.projectArchive) throw new Error("injected archive purge failure");
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => deleteMemoryFactDetailed({ workspace: f.workspace, homeDir: f.home, trusted: true, id: original.fact.id, expectedRevision: preview.revision }), /MEMORY_ARCHIVE_FAILED/);
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    const resumedPreview = previewMemoryDelete({ workspace: f.workspace, homeDir: f.home, trusted: true, id: original.fact.id });
    assert.equal(resumedPreview.revision, preview.revision);
    const recovered = deleteMemoryFactDetailed({ workspace: f.workspace, homeDir: f.home, trusted: true, id: original.fact.id, expectedRevision: resumedPreview.revision });
    assert.equal(recovered.fact.id, original.fact.id, "archive-only retry settles with absent active file");
    assert.equal(fs.existsSync(paths.projectFacts), false, "archive-only recovery does not create an active store");
    assert.doesNotMatch(fs.readFileSync(paths.projectArchive, "utf8"), new RegExp(original.fact.id));
  } finally {
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    if (savedTrust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE; else process.env.NEXUS_TRUST_WORKSPACE = savedTrust;
    f.cleanup();
  }
});

test("assembled facts validate scope paths for secrets in preview and publication", () => {
  const f = fixture();
  try {
    const paths = memoryPaths(f.workspace, f.home);
    const input = {
      workspace: f.workspace, homeDir: f.home, tier: "project" as const, trusted: true,
      category: "invariant" as const, statement: "Keep the build reproducible",
      scopePaths: ["src/AKIAIOSFODNN7EXAMPLE/**"], now: NOW,
    };
    assert.throws(() => addMemoryFact({ ...input, dryRun: true }), /MEMORY_SECRET/);
    assert.equal(fs.existsSync(paths.projectFacts), false, "preview writes no fact bytes");
    assert.throws(() => addMemoryFact(input), /MEMORY_SECRET/);
    assert.equal(fs.existsSync(paths.projectFacts), false, "publication writes no fact bytes");
    const loaded = loadMemoryState({ workspace: f.workspace, homeDir: f.home, trusted: true });
    assert.equal(loaded.projectFacts.length, 0);
    assert.equal(loaded.blocked.project, false);
    assert.deepEqual(loaded.diagnostics, []);
  } finally {
    f.cleanup();
  }
});

test("case-sensitive identifiers remain distinct for deduplication and prune", () => {
  const f = fixture();
  try {
    const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
    const pairs = [
      ["Keep src/App.ts stable", "Keep src/app.ts stable"],
      ["Edit App.ts carefully", "Edit app.ts carefully"],
      ["Call Store.load during startup", "Call store.load during startup"],
      ["Run make WarmCache before release", "Run make warmcache before release"],
      ["Use git -C . switch Birch for the branch", "Use git -C . switch birch for the branch"],
      ["Edit Makefile before building", "Edit makefile before building"],
    ];
    for (const [first, second] of pairs) {
      const added = addMemoryFact({ ...options, tier: "project", category: "invariant", statement: first });
      assert.equal(added.status, "added", `control added: ${first}`);
      assert.throws(() => addMemoryFact({ ...options, tier: "project", category: "invariant", statement: second }), /MEMORY_CONFLICT/, `${first} vs ${second}`);
    }
    // Ordinary sentence capitalization still coalesces.
    const sentence = addMemoryFact({ ...options, tier: "project", category: "invariant", statement: "Keep the build reproducible" });
    assert.equal(sentence.status, "added");
    const sentenceDup = addMemoryFact({ ...options, tier: "project", category: "invariant", statement: "keep the build reproducible" });
    assert.equal(sentenceDup.status, "duplicate");
    assert.equal(sentenceDup.fact.id, sentence.fact.id);

    const paths = memoryPaths(f.workspace, f.home);
    const stored = decodeMemory("project", fs.readFileSync(paths.projectFacts));
    const originals = pairs.map(([statement], index) => stored.find((fact) => fact.statement === statement) ?? {
      ...stored[0]!, id: `${index}`.padStart(32, "a"), statement,
    });
    const conflicts = pairs.map(([, statement], index) => ({ ...originals[index]!, id: `${index}`.padStart(32, "b"), statement }));
    const proseA: MemoryFact = { ...originals[0]!, id: "c".repeat(32), statement: "Run make build always" };
    const proseB: MemoryFact = { ...originals[0]!, id: "d".repeat(32), statement: "run make build always" };
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", [...originals, ...conflicts, proseA, proseB]));
    const pruned = pruneMemoryFacts({ workspace: f.workspace, homeDir: f.home, trusted: true, dryRun: true, now: NOW });
    const ids = pruned.candidates.map((fact) => fact.id);
    for (const pair of [...originals, ...conflicts]) {
      assert.ok(!ids.includes(pair.id), `protected identifier record ${pair.id} is not pruned as a duplicate`);
    }
    assert.equal(ids.filter((id) => id === proseA.id || id === proseB.id).length, 1, "case-folded prose duplicate is still prunable");
  } finally {
    f.cleanup();
  }
});

test("archive deletion preserves unrelated archive records byte-for-byte", () => {
  const f = fixture();
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  try {
    // Add two facts to the active store
    const fact1 = addMemoryFact({ ...options, category: "invariant", statement: "ARCHIVE-PRESERVE-ONE", now: NOW });
    const fact2 = addMemoryFact({ ...options, category: "invariant", statement: "ARCHIVE-PRESERVE-TWO", now: NOW });

    // Supersede fact1 with fact3: fact1 moves to the archive, fact2 stays active
    addMemoryFact({
      ...options,
      category: "invariant",
      statement: "ARCHIVE-PRESERVE-THREE",
      now: NOW,
      supersedes: fact1.fact.id,
    });

    const archivePath = memoryPaths(f.workspace, f.home).projectArchive;
    const archiveBefore = fs.readFileSync(archivePath, "utf8");
    // fact1 must be archived with its exact bytes
    assert.match(archiveBefore, /ARCHIVE-PRESERVE-ONE/);
    assert.match(archiveBefore, new RegExp(fact1.fact.id));
    assert.equal(archiveBefore.indexOf("ARCHIVE-PRESERVE-TWO"), -1, "fact2 must not be in the archive yet");

    // Now delete fact2 from the active store
    const deletePreview = previewMemoryDelete({ ...options, id: fact2.fact.id });
    deleteMemoryFactDetailed({ ...options, id: fact2.fact.id, expectedRevision: deletePreview.revision });

    // The archive must still contain fact1 with byte-identical content
    const archiveAfter = fs.readFileSync(archivePath, "utf8");
    assert.match(archiveAfter, /ARCHIVE-PRESERVE-ONE/);
    assert.match(archiveAfter, new RegExp(fact1.fact.id));
    assert.equal(archiveAfter.indexOf("ARCHIVE-PRESERVE-THREE"), -1, "fact3 must not be in the archive");
    assert.equal(archiveAfter.indexOf("ARCHIVE-PRESERVE-TWO"), -1, "fact2 must not be in the archive");
  } finally {
    f.cleanup();
  }
});

test("archive deletion preserves blank lines and no trailing LF in surviving records", () => {
  const f = fixture();
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  try {
    // Add two facts and supersede both so both land in the archive
    const fact1 = addMemoryFact({ ...options, category: "invariant", statement: "ARCHIVE-PRESERVE-ONE", now: NOW });
    const fact2 = addMemoryFact({ ...options, category: "invariant", statement: "ARCHIVE-PRESERVE-TWO", now: NOW });
    addMemoryFact({ ...options, category: "invariant", statement: "ARCHIVE-PRESERVE-THREE", now: NOW, supersedes: fact1.fact.id });
    addMemoryFact({ ...options, category: "invariant", statement: "ARCHIVE-PRESERVE-FOUR", now: NOW, supersedes: fact2.fact.id });

    const archivePath = memoryPaths(f.workspace, f.home).projectArchive;

    // Rewrite archive manually: two records separated by a blank line,
    // NO trailing LF. This simulates an archive that survived an interrupted
    // purge or was written by an external process.
    const record1 = JSON.stringify({
      id: fact1.fact.id, category: "invariant", scope_paths: [], statement: "ARCHIVE-PRESERVE-ONE",
      source: "user_explicit", confidence: 1, pinned: false, tokens: 0,
      created_at: NOW.toISOString(), last_used_at: NOW.toISOString(), use_count: 0, supersedes: null,
    });
    const record2 = JSON.stringify({
      id: fact2.fact.id, category: "invariant", scope_paths: [], statement: "ARCHIVE-PRESERVE-TWO",
      source: "user_explicit", confidence: 1, pinned: false, tokens: 0,
      created_at: NOW.toISOString(), last_used_at: NOW.toISOString(), use_count: 0, supersedes: null,
    });
    fs.writeFileSync(archivePath, record1 + "\n\n" + record2, { mode: 0o600 });

    // Delete fact1 from the archive (fact1 is superseded, not active)
    const deletePreview = previewMemoryDelete({ ...options, id: fact1.fact.id });
    deleteMemoryFactDetailed({ ...options, id: fact1.fact.id, expectedRevision: deletePreview.revision });

    // The surviving record (fact2) must be byte-for-byte identical:
    // the surviving blank-line delimiter and record2 remain byte-identical, with no trailing LF appended
    const archiveAfter = fs.readFileSync(archivePath);
    const expectedAfter = Buffer.from(`\n${record2}`, "utf8");
    assert.deepEqual(archiveAfter, expectedAfter, "surviving archive record must be byte-for-byte preserved");
  } finally {
    f.cleanup();
  }
});

test("copied delete journal recovery refuses another store", () => {
  const a = fixture();
  const b = fixture();
  try {
    const pathsA = memoryPaths(a.workspace, a.home);
    const pathsB = memoryPaths(b.workspace, b.home);

    // Store B has no facts initially
    assert.equal(fs.existsSync(pathsB.projectFacts), false, "store B has no project facts");

    // Create a genuinely cross-store prepared entry: write store A's destination
    // into a prepared entry in store B's delete state.
    const destA = storeDestinationIdentity(pathsA, "project");
    const destB = storeDestinationIdentity(pathsB, "project");
    assert.notEqual(destA, destB, "stores have distinct destination digests");

    const factId = "cross-store-prepared-fact-id";
    const preparedEntry = {
      id: factId,
      tier: "project" as const,
      revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      archiveMatches: 0,
      stage: "prepared" as const,
      destination: destA,
    };
    const stateFileB = pathsB.projectDeleteState;
    fs.mkdirSync(path.dirname(stateFileB), { recursive: true });
    fs.writeFileSync(stateFileB, JSON.stringify({ schemaVersion: 1, entries: [preparedEntry] }) + "\n", { mode: 0o600 });

    // Write the fact file directly with our known ID so the prepared entry matches it
    const paths = memoryPaths(b.workspace, b.home);
    const fact: MemoryFact = {
      id: factId,
      category: "invariant",
      scope_paths: [],
      statement: "CROSS-STORE-PREPARED-FACT",
      source: "user_explicit",
      confidence: 1,
      pinned: false,
      tokens: 0,
      created_at: NOW.toISOString(),
      last_used_at: NOW.toISOString(),
      use_count: 0,
      supersedes: null,
    };
    fs.mkdirSync(path.dirname(paths.projectFacts), { recursive: true });
    fs.writeFileSync(paths.projectFacts, encodeMemory("project", [fact]), { mode: 0o600 });

    // Deleting the fact should fail: reconcilePreparedDeletes sees the prepared entry
    // bound to store A's destination and refuses recovery.
    assert.throws(() => deleteMemoryFactDetailed({
      workspace: b.workspace, homeDir: b.home, tier: "project", trusted: true,
      id: factId, expectedRevision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    }), /MEMORY_DELETE_CONFLICT/, "prepared delete journal bound to another store must fail recovery");

    // Store B's fact must remain untouched
    const loaded = decodeMemory("project", fs.readFileSync(paths.projectFacts));
    assert.equal(loaded.length, 1, "store B fact must survive refused recovery");
    assert.equal(loaded[0].id, factId);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test("archive deletion preserves blank lines and no trailing LF in surviving records", () => {
  const f = fixture();
  const options = { workspace: f.workspace, homeDir: f.home, trusted: true, now: NOW };
  try {
    // Add two facts and supersede both so both land in the archive
    const fact1 = addMemoryFact({ ...options, category: "invariant", statement: "ARCHIVE-PRESERVE-ONE", now: NOW });
    const fact2 = addMemoryFact({ ...options, category: "invariant", statement: "ARCHIVE-PRESERVE-TWO", now: NOW });
    addMemoryFact({ ...options, category: "invariant", statement: "ARCHIVE-PRESERVE-THREE", now: NOW, supersedes: fact1.fact.id });
    addMemoryFact({ ...options, category: "invariant", statement: "ARCHIVE-PRESERVE-FOUR", now: NOW, supersedes: fact2.fact.id });

    const archivePath = memoryPaths(f.workspace, f.home).projectArchive;

    // Rewrite archive manually: two records separated by a blank line,
    // NO trailing LF. This simulates an archive that survived an interrupted
    // purge or was written by an external process.
    const record1 = JSON.stringify({
      id: fact1.fact.id, category: "invariant", scope_paths: [], statement: "ARCHIVE-PRESERVE-ONE",
      source: "user_explicit", confidence: 1, pinned: false, tokens: 0,
      created_at: NOW.toISOString(), last_used_at: NOW.toISOString(), use_count: 0, supersedes: null,
    });
    const record2 = JSON.stringify({
      id: fact2.fact.id, category: "invariant", scope_paths: [], statement: "ARCHIVE-PRESERVE-TWO",
      source: "user_explicit", confidence: 1, pinned: false, tokens: 0,
      created_at: NOW.toISOString(), last_used_at: NOW.toISOString(), use_count: 0, supersedes: null,
    });
    // Blank line between records, NO trailing newline
    fs.writeFileSync(archivePath, record1 + "\n\n" + record2, { mode: 0o600 });

    // Delete fact1 from the archive (fact1 is superseded, not active)
    const deletePreview = previewMemoryDelete({ ...options, id: fact1.fact.id });
    deleteMemoryFactDetailed({ ...options, id: fact1.fact.id, expectedRevision: deletePreview.revision });

    // The surviving record (fact2) must be byte-for-byte identical:
    // the surviving blank-line delimiter and record2 remain byte-identical, with no trailing LF appended
    const archiveAfter = fs.readFileSync(archivePath);
    const expectedAfter = Buffer.from(`\n${record2}`, "utf8");
    assert.deepEqual(archiveAfter, expectedAfter, "surviving archive record must be byte-for-byte preserved");
  } finally {
    f.cleanup();
  }
});
