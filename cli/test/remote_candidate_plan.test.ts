import { test } from "node:test";
import assert from "node:assert/strict";
import { planRemoteCandidateDelta, revalidateRemoteCandidateDelta } from "../src/core/remote_candidate_plan.js";
import type { CandidateIdentity } from "../src/core/candidate.js";

const candidate = (): CandidateIdentity => ({
  candidateId: "a".repeat(64), workspacePath: "/example/work", rootBaseSha: "b".repeat(40),
  manifestHash: "c".repeat(64), isGit: true, timestamp: "2026-12-27T00:00:00Z",
  trackedChanges: [
    { path: "src/main.ts", mode: "100644", contentHash: "d".repeat(64), size: 12, status: "modified" },
    { path: "old.txt", mode: "000000", contentHash: "0".repeat(64), size: 0, status: "deleted" },
  ],
  untrackedFiles: [{ path: "data/image.bin", mode: "100755", contentHash: "e".repeat(64), size: 32, status: "untracked" }],
});
const policy = () => ({
  expectedCandidateId: "a".repeat(64), profileDigest: "f".repeat(64),
  verificationDigest: "1".repeat(64), workspaceId: "workspace-1",
  allowedPaths: ["src/main.ts", "old.txt", "data/image.bin"], maxEntries: 4, maxBytes: 100,
});

test("candidate delta binds base, modes, deletions and binary hashes without local paths", () => {
  const plan = planRemoteCandidateDelta(candidate(), policy());
  assert.equal(plan.completeSnapshot, false);
  assert.equal(plan.entries.length, 3);
  assert.equal(plan.entries.find(e => e.path === "old.txt")?.status, "deleted");
  assert.equal(plan.entries.find(e => e.path === "data/image.bin")?.contentHash, "e".repeat(64));
  assert.equal(JSON.stringify(plan).includes("/example/work"), false);
  assert.equal(plan.digest, planRemoteCandidateDelta({ ...candidate(), trackedChanges: candidate().trackedChanges.reverse() }, policy()).digest);
  assert.notEqual(plan.digest, planRemoteCandidateDelta(candidate(), { ...policy(), profileDigest: "1".repeat(64) }).digest);
});

const refused = { message: "Candidate delta cannot be safely planned" };

test("candidate delta refuses omitted, unsafe, duplicate and oversized paths", () => {
  assert.throws(() => planRemoteCandidateDelta(candidate(), { ...policy(), allowedPaths: ["src/main.ts"] }), refused);
  assert.throws(() => planRemoteCandidateDelta(candidate(), { ...policy(), expectedCandidateId: "other" }), refused);
  assert.throws(() => planRemoteCandidateDelta(candidate(), { ...policy(), maxBytes: 20 }), refused);
  assert.throws(() => planRemoteCandidateDelta(candidate(), { ...policy(), maxEntries: 2 }), refused);
  for (const path of ["../escape", "/absolute", ".git/config", "src/../escape", "a\\b", ".env", "x/.ssh/key"]) {
    const c = candidate();
    c.untrackedFiles[0].path = path;
    assert.throws(() => planRemoteCandidateDelta(c, { ...policy(), allowedPaths: [...policy().allowedPaths, path] }), refused);
  }
  const symlink = candidate();
  symlink.untrackedFiles[0].mode = "120000";
  assert.throws(() => planRemoteCandidateDelta(symlink, policy()), refused);
  const duplicate = candidate();
  duplicate.untrackedFiles[0].path = "src/main.ts";
  assert.throws(() => planRemoteCandidateDelta(duplicate, policy()), refused);
  assert.throws(() => planRemoteCandidateDelta({ ...candidate(), isGit: false }, policy()), refused);
});

test("a real Git candidate preserves delta metadata or refuses unsupported traversal", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { computeCandidateIdentitySync } = await import("../src/core/candidate.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nxe-candidate-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    fs.writeFileSync(path.join(dir, "old.txt"), "old");
    fs.writeFileSync(path.join(dir, "main.txt"), "base");
    git("add", ".");
    git("commit", "-qm", "base");
    fs.rmSync(path.join(dir, "old.txt"));
    fs.writeFileSync(path.join(dir, "main.txt"), "changed");
    fs.writeFileSync(path.join(dir, "image.bin"), Buffer.from([0, 255, 0, 128]));
    // The existing candidate reader requires Linux descriptor-relative traversal.
    // Unsupported hosts must reject both identity computation and revalidation.
    if (process.platform !== "linux" || !fs.existsSync("/proc/self/fd")) {
      const unavailable = /Platform cannot enforce descriptor-relative candidate traversal/;
      assert.throws(() => computeCandidateIdentitySync(dir, { includeUntracked: true }), unavailable);
      assert.throws(() => revalidateRemoteCandidateDelta(dir, policy(), planRemoteCandidateDelta(candidate(), policy())), unavailable);
      return;
    }
    const identity = computeCandidateIdentitySync(dir, { includeUntracked: true });
    const plan = planRemoteCandidateDelta(identity, { ...policy(), expectedCandidateId: identity.candidateId,
      allowedPaths: ["old.txt", "main.txt", "image.bin"] });
    assert.equal(plan.entries.find(e => e.path === "old.txt")?.status, "deleted");
    assert.equal(plan.entries.find(e => e.path === "image.bin")?.size, 4);
    assert.equal(plan.baseCommit, identity.rootBaseSha);
    const exportPolicy = { ...policy(), expectedCandidateId: identity.candidateId,
      allowedPaths: ["old.txt", "main.txt", "image.bin"] };
    assert.deepEqual(revalidateRemoteCandidateDelta(dir, exportPolicy, plan), plan);
    const tampered = { ...plan, entries: plan.entries.slice(1) };
    assert.throws(() => revalidateRemoteCandidateDelta(dir, exportPolicy, tampered), { message: "Candidate delta changed" });
    fs.writeFileSync(path.join(dir, "image.bin"), Buffer.from([0, 255, 1, 128]));
    const changed = computeCandidateIdentitySync(dir, { includeUntracked: true });
    assert.throws(() => planRemoteCandidateDelta(changed, { ...policy(), expectedCandidateId: identity.candidateId,
      allowedPaths: ["old.txt", "main.txt", "image.bin"] }), refused);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
