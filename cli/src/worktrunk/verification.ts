import { hunkSealProblem, hunkQualificationEpoch, hunkQualificationProblem, withHunkVerificationGuard } from "../core/hunk_feedback.js";
/**
 * Verification records for named-worktree merges.
 *
 * A CLI merge has no in-memory agent receipt, so the agent run (or any verifier Nexus ran and saw pass) records
 * `branch + head + tree` in the registry. The tree is that of the working state at the time (HEAD plus uncommitted
 * work, as `git add -A` would commit it), so a later edit or commit no longer matches. Running a project verifier is
 * not done here: that stays under the approval model of WP-1313.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { operatorConfigHome } from "../config.js";
import { mkdirVerified, openVerified, readVerified, unlinkVerified, writeExclusiveVerified } from "../safe_fs.js";
import { redactSecrets } from "../ui.js";
import { statusOf } from "./core.js";
import { git, gitOut, nestedRepositoryReason, parseSubmoduleStatus } from "./git.js";
import { MAX_BRANCH_LENGTH, MAX_RECORDS, readRegistry, updateRegistry, withWorktreeLock, type Registry, type VerificationRecord } from "./registry.js";
import { currentEntry, openRepo } from "./repo.js";
import { ruleReceiptProblem } from "../rules/check_plan.js";
import { checkoutRuleInventory } from "../core/rule_checks.js";
import { proofDigest, proofProblem, type CompositeProof } from "../core/composite_proof.js";
import { proofWorkspace, pruneProofs, readProof, writeProof } from "./proof_store.js";

/** Version tag on the bytes the receipt MAC covers. A change here invalidates every existing receipt. */
export const RECEIPT_MAC_VERSION = "nexus-worktree-receipt-v1";
const RECEIPT_KEY_BYTES = 32;
const MAX_RECEIPT_KEY_FILE_BYTES = 256;

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/** Length-prefixed fields, so a value cannot absorb the separator. `mac` is not an input. */
export function receiptSigningInput(record: Omit<VerificationRecord, "mac">): Buffer {
  const bypassed = record.sandbox_mode === "dangerously_bypassed" && record.approvals_bypassed === true;
  if ((record.sandbox_mode !== undefined || record.approvals_bypassed !== undefined) && !bypassed) {
    throw new Error("incomplete receipt execution posture");
  }
  const fields = [record.branch, record.head, record.tree, record.verifier, record.recordedAt];
  // A sixth field only when rules required a check, so receipts without one keep the bytes they were signed with.
  if (record.rules !== undefined) fields.push(record.rules);
  // The proof is always the seventh field, so it can never be read as a rules statement.
  if (record.proof !== undefined) fields.push(...(record.rules === undefined ? [""] : []), record.proof);
  // A bypass receipt has its own version and always nine fields, so it can never be read as an ordinary one.
  if (bypassed) {
    while (fields.length < 7) fields.push("");
    fields.push("dangerously_bypassed", "true");
  }
  const body = fields.map((field) => `${Buffer.byteLength(field, "utf8")}\n${field}`).join("\n");
  return Buffer.from(`${bypassed ? "nexus-worktree-receipt-v2" : RECEIPT_MAC_VERSION}\n${body}`, "utf8");
}

export function receiptMac(key: Buffer, record: Omit<VerificationRecord, "mac">): string {
  return createHmac("sha256", key).update(receiptSigningInput(record)).digest("hex");
}

function receiptKeyFile(home: string): string {
  return path.join(path.resolve(home), ".config", "nexus", "receipt.key");
}

/**
 * The operator receipt key: 32 random bytes in `~/.config/nexus/receipt.key` (mode 0600), outside the worktree.
 * Bubblewrap and Docker already refuse to bind `.config/nexus` into a sandbox (cli/src/sandbox.ts HOME_DENIED).
 * A missing file is created. A symlink, a key another user owns, or a mode with group/other bits is refused.
 */
export function ensureReceiptKey(home: string): Buffer {
  const root = path.resolve(home);
  const file = receiptKeyFile(root);
  mkdirVerified(root, path.dirname(file));
  const existing = readReceiptKey(root);
  if (existing) return existing;
  const hex = randomBytes(RECEIPT_KEY_BYTES).toString("hex");
  const temporary = `${file}.${randomBytes(12).toString("hex")}.tmp`;
  let identity: ReturnType<typeof writeExclusiveVerified> | undefined;
  try {
    identity = writeExclusiveVerified(root, temporary, `${hex}\n`);
    if (readVerified(root, temporary).trim() !== hex) throw new Error("temporary receipt key failed verification");
    // A hard link publishes the fully written same-directory inode atomically and refuses to replace a raced key.
    fs.linkSync(temporary, file);
  } catch (err: unknown) {
    if (errorCode(err) !== "EEXIST") throw err;
  } finally {
    if (identity) {
      try { unlinkVerified(root, temporary, identity); } catch { /* keep the primary creation result */ }
    }
  }
  const created = readReceiptKey(root);
  if (!created) throw new Error("receipt key could not be read after it was created");
  return created;
}

/** The key, or undefined when the file is absent. Does not create one. Any other failure throws. */
export function readReceiptKey(home: string): Buffer | undefined {
  const root = path.resolve(home);
  const file = receiptKeyFile(root);
  let fd: number;
  try {
    fd = openVerified(root, file, "file", undefined, { nonBlocking: true });
  } catch (err: unknown) {
    if (errorCode(err) === "ENOENT") return undefined;
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("receipt key must be a regular file");
    if ((stat.mode & 0o077) !== 0) throw new Error("receipt key must be mode 0600");
    if (stat.size > MAX_RECEIPT_KEY_FILE_BYTES) throw new Error("receipt key file is too large");
    const contents = Buffer.alloc(MAX_RECEIPT_KEY_FILE_BYTES + 1);
    const bytesRead = fs.readSync(fd, contents, 0, contents.length, 0);
    if (bytesRead > MAX_RECEIPT_KEY_FILE_BYTES) throw new Error("receipt key file is too large");
    const text = contents.subarray(0, bytesRead).toString("utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(text)) throw new Error("receipt key must be 32 bytes, hex encoded");
    return Buffer.from(text, "hex");
  } finally {
    fs.closeSync(fd);
  }
}

function macMatches(key: Buffer, record: VerificationRecord): boolean {
  if (!record.mac || !/^[0-9a-f]{64}$/.test(record.mac)) return false;
  let expected: Buffer;
  try { expected = Buffer.from(receiptMac(key, record), "hex"); } catch { return false; }
  const given = Buffer.from(record.mac, "hex");
  return timingSafeEqual(expected, given);
}

/** Pathspec of `.nexus/` (sessions, knowledge, worktrees): unstaged after `add -A` so it never reaches a backup, a receipt or an automatic commit. */
export const NEXUS_STATE_PATH = ":(top).nexus";

export interface WorkingState { head: string; tree: string; dirty: boolean; hunkEpoch?: string }

/**
 * Configuration and index flags that make Git skip or misread a modification, overridden for the strict snapshot:
 * stat caching (`core.ignoreStat`), the executable bit (`core.fileMode`), symlinks, sparse checkout and the untracked
 * cache. Content conversion (`core.autocrlf`, filters, `.gitattributes`) is left alone: a merge's own `git add -A`
 * applies it too, so both sides agree on what the bytes become.
 */
const STRICT_CONFIG = [
  "-c", "core.ignoreStat=false", "-c", "core.sparseCheckout=false", "-c", "core.sparseCheckoutCone=false",
  "-c", "core.untrackedCache=false", "-c", "core.splitIndex=false", "-c", "status.showUntrackedFiles=all",
];

/** Whether the filesystem under `gitDir` stores executable bits and symlinks; where it does not, Git sets `core.fileMode`/`core.symlinks` false for a reason and forcing them would turn every file into a change. */
function filesystemCapabilities(gitDir: string): { modes: boolean; symlinks: boolean } {
  const probe = fs.mkdtempSync(path.join(gitDir, "nexus-probe-"));
  try {
    let modes = false;
    let symlinks = false;
    try {
      const file = path.join(probe, "f");
      fs.writeFileSync(file, "x", { mode: 0o644 });
      fs.chmodSync(file, 0o644);
      const plain = (fs.statSync(file).mode & 0o111) === 0; // a filesystem that fakes modes shows every file executable
      fs.chmodSync(file, 0o755);
      modes = plain && (fs.statSync(file).mode & 0o111) !== 0; // and one that ignores chmod never shows the bit appear
    } catch { /* no exec bits */ }
    try { fs.symlinkSync("f", path.join(probe, "l")); symlinks = true; } catch { /* no symlinks */ }
    return { modes, symlinks };
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}

/**
 * The tree `git add -A` would commit (minus `.nexus`), via a temporary index. `fresh`: the index starts as
 * `read-tree HEAD` with the strict configuration, so nothing the repository's index or configuration says (an
 * `--assume-unchanged` or `--skip-worktree` flag, a stale stat entry, `core.fileMode=false`, a sparse checkout) can
 * hide an edit: every file is compared with HEAD by content and mode. Otherwise the user's own index is the start,
 * which is what a merge's `add -A` uses.
 */
function snapshotTree(dir: string, fresh: boolean, isolatedObjects = false): string {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-tree-"));
  try {
    const env: Record<string, string> = { GIT_INDEX_FILE: path.join(scratch, "index") };
    const readEnv = { ...env };
    if (isolatedObjects) {
      // A private index alone still writes new blobs and trees to the repository.
      const objects = gitOut(dir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
      env.GIT_OBJECT_DIRECTORY = path.join(scratch, "objects");
      fs.mkdirSync(env.GIT_OBJECT_DIRECTORY);
      // Recent Git can freshen even alternate objects on writes. Expose existing
      // objects only to commands that read HEAD, never to add or write-tree.
      readEnv.GIT_OBJECT_DIRECTORY = env.GIT_OBJECT_DIRECTORY;
      readEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects);
    }
    const gitDir = gitOut(dir, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const realIndex = path.join(gitDir, "index");
    const config = [...(fresh ? STRICT_CONFIG : [])];
    if (fresh) {
      const capabilities = filesystemCapabilities(gitDir);
      if (capabilities.modes) config.push("-c", "core.fileMode=true");
      if (capabilities.symlinks) config.push("-c", "core.symlinks=true");
    }
    if (!fresh && fs.existsSync(realIndex)) {
      const copy = path.join(scratch, "index");
      const { atime, mtime } = fs.statSync(realIndex);
      fs.copyFileSync(realIndex, copy);
      // Git re-reads a file whose timestamp is not older than the index's. A copy with a newer time would hide a same-size edit made in the second of the checkout.
      fs.utimesSync(copy, atime, mtime);
    } else {
      git(dir, [...config, "read-tree", "HEAD"], { env: readEnv });
    }
    if (fresh) carryIndexIntentions(dir, config, env);
    git(dir, [...config, "add", "-A"], { env });
    git(dir, ["reset", "-q", "HEAD", "--", NEXUS_STATE_PATH], { env: readEnv, allowFailure: !isolatedObjects }); // internal state is never part of a merge
    return gitOut(dir, isolatedObjects ? ["write-tree", "--missing-ok"] : ["write-tree"], { env });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * What the repository's own index legitimately says and a merge's `add -A` honours, carried into the fresh index:
 * a skip-worktree entry that is simply not on disk (sparse checkout) is not a deletion, and a new file the operator
 * staged on purpose with `add -f` stays even though it is ignored. A skip-worktree file that IS on disk is not
 * carried: an edit to it must be seen.
 */
function carryIndexIntentions(dir: string, config: string[], env: Record<string, string>): void {
  const absentSparse: string[] = [];
  for (const entry of gitOut(dir, ["ls-files", "-v", "-z"]).split("\0")) {
    if (!/^[Ss] /.test(entry)) continue;
    const file = entry.slice(2);
    try { fs.lstatSync(path.join(dir, file)); } catch { absentSparse.push(file); }
  }
  if (absentSparse.length > 0) {
    git(dir, [...config, "update-index", "--skip-worktree", "-z", "--stdin"], { env, input: absentSparse.join("\0") + "\0" });
  }
  const staged = gitOut(dir, ["diff-index", "--cached", "--name-only", "--diff-filter=A", "-z", "HEAD"]).split("\0").filter(Boolean)
    .filter((file) => { try { fs.lstatSync(path.join(dir, file)); return true; } catch { return false; } });
  if (staged.length > 0) {
    git(dir, [...config, "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], { env: { ...env, GIT_LITERAL_PATHSPECS: "1" }, input: staged.join("\0") + "\0" });
  }
}

/**
 * A staged path whose index entry differs from both HEAD and the proposed backup
 * would lose its staged version during add -A. Compare tree entries, including
 * modes and deletions, without refreshing the operator's index. Disable rename
 * detection so both sides of a rename are checked independently.
 */
export function hasIndexOnlyChanges(dir: string, tree: string): boolean {
  const changed = (base: string) => git(dir, [
    "diff-index", "--cached", "--no-renames", "--ignore-submodules=none", "--name-only", "-z", base, "--",
  ]).stdout.split("\0").filter(Boolean);
  const staged = new Set(changed("HEAD"));
  return staged.size > 0 && changed(tree).some(file => staged.has(file));
}

/** HEAD, and the tree of the working state: HEAD^{tree} when clean, else a snapshot via a temporary index. */
export function workingState(dir: string, dirty: boolean, isolatedObjects = false): WorkingState {
  const head = gitOut(dir, ["rev-parse", "--verify", "HEAD"]);
  if (!dirty) return { head, tree: gitOut(dir, ["rev-parse", "--verify", "HEAD^{tree}"]), dirty };
  return { head, tree: snapshotTree(dir, false, isolatedObjects), dirty };
}

/**
 * Whether any initialised submodule of `dir`, nested ones included, holds uncommitted content (changes or untracked
 * files), judged by the strict snapshot. The tree of the working state records only the submodule's gitlink, so such
 * content would be tested by a verifier yet never be part of what a receipt authorises and a merge carries.
 */
export function hasDirtySubmodule(dir: string): boolean {
  for (const { path: rel, initialised } of parseSubmoduleStatus(gitOut(dir, ["submodule", "status", "--recursive"]))) {
    if (!initialised) continue; // no content to differ
    const sub = path.join(dir, rel);
    if (snapshotTree(sub, true) !== gitOut(sub, ["rev-parse", "--verify", "HEAD^{tree}"])) return true;
  }
  return false;
}

/**
 * A modification the repository's own index or configuration hides from `status` and `add -A` (`--assume-unchanged`,
 * `--skip-worktree`, `core.fileMode=false`, stat caching) shows up as a difference between the strict snapshot and the
 * tree a merge would commit. Anything that deletes a worktree, or merges it, refuses while one exists: the edit would be
 * in no commit and in no backup. Undefined when there is none.
 */
export function hiddenModificationReason(dir: string): string | undefined {
  const normal = workingState(dir, statusOf(dir).total > 0).tree;
  if (snapshotTree(dir, true) === normal) return undefined;
  return "it holds a modification that Git's index or configuration hides (an `--assume-unchanged` or `--skip-worktree` file, `core.fileMode=false`) and that no merge or backup would carry";
}

/**
 * The working state of `dir` for a receipt, or undefined when it cannot be certified: a submodule holds uncommitted
 * content, or the strict snapshot (see `snapshotTree`) differs from the state a merge would commit, meaning something
 * in the repository's index or configuration hides an edit from `status` and `add -A`. Whatever a verifier saw, the
 * receipt must cover exactly what a merge carries.
 */
function certifiableState(dir: string): WorkingState | undefined {
  if (nestedRepositoryReason(dir) !== undefined) return undefined; // before any Git runs inside a submodule below
  if (hasDirtySubmodule(dir)) return undefined;
  const state = workingState(dir, statusOf(dir).total > 0);
  return snapshotTree(dir, true) === state.tree ? state : undefined;
}

/** The linked worktree containing `workspace` and its working state, or undefined (main checkout, detached, not a repository). Never throws. */
export function captureVerificationState(workspace: string): WorkingState | undefined {
  try {
    const entry = currentEntry(openRepo(workspace));
    if (!entry || entry.isMain || !entry.branch) return undefined;
    const state = certifiableState(entry.path);
    const hunkEpoch = hunkQualificationEpoch(entry.path);
    return state ? { ...state, ...(hunkEpoch ? { hunkEpoch } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records that `verifier` passed on the current state of the linked worktree containing `workspace`. With `expected`
 * (the state captured before the verifier started) nothing is recorded if the working state is no longer that state:
 * an edit made while the verifier ran was not tested. Never throws.
 */
export function recordVerification(workspace: string, verifier: string, expected?: WorkingState, home: string = operatorConfigHome(), rules?: string, proof?: ProofEvidence, dangerousBypass = false): boolean {
  if (verifier.startsWith("goal-v1:")) return false; // Reserved for authenticated goal manifests.
  try {
    return withHunkVerificationGuard(workspace, expected?.hunkEpoch, () => recordVerificationUnderGuard(workspace, verifier, expected, home, false, rules, proof, dangerousBypass));
  } catch { return false; }
}

function recordVerificationUnderGuard(workspace: string, verifier: string, expected?: WorkingState, home: string = operatorConfigHome(), requireExistingKey = false, rules?: string, evidence?: ProofEvidence, dangerousBypass = false): boolean {
  try {
    const repo = openRepo(workspace);
    const entry = currentEntry(repo);
    if (!entry || entry.isMain || !entry.branch || entry.branch.length > MAX_BRANCH_LENGTH) return false;
    const state = certifiableState(entry.path);
    if (!state) return false;
    if (rulesProblem(entry.path, home, rules)) return false;
    if (expected && (expected.head !== state.head || expected.tree !== state.tree)) return false;
    const branch = entry.branch;
    const proof: CompositeProof | undefined = evidence && {
      version: 1, workspace: proofWorkspace(repo.commonDir), head: state.head, tree: state.tree,
      rules: rules ?? null, goal: evidence.goal, checks: evidence.checks, reviews: evidence.reviews,
    };
    const incomplete = proof && proofProblem(proof, state);
    if (incomplete) {
      console.error(`nexus: no verification receipt was recorded because its proof is not complete: ${incomplete}.`);
      return false;
    }
    let key: Buffer;
    try {
      const selected = requireExistingKey ? readReceiptKey(home) : ensureReceiptKey(home);
      if (!selected) return false;
      key = selected;
    } catch {
      console.error("nexus: verification receipt was not recorded because receipt.key is invalid or unavailable; check ~/.config/nexus/receipt.key and retry verification.");
      return false;
    }
    const body = {
      branch,
      head: state.head,
      tree: state.tree,
      verifier: redactSecrets(verifier).slice(0, 200) || "verifier",
      recordedAt: new Date().toISOString(),
      ...(dangerousBypass ? { sandbox_mode: "dangerously_bypassed" as const, approvals_bypassed: true } : {}),
      ...(rules !== undefined ? { rules } : {}),
      ...(proof ? { proof: proofDigest(proof) } : {}),
    };
    const mac = receiptMac(key, body);
    withWorktreeLock(repo.commonDir, () => {
      if (proof) writeProof(repo.commonDir, proof);
      const published = updateRegistry(repo.commonDir, (reg) => {
        // An ordinary verification of the same state replaces earlier ordinary ones, never a goal's own receipt.
        const list = (reg.verifications ?? []).filter((item) => !(item.branch === branch && item.tree === state.tree && item.head === state.head
          && (item.verifier === body.verifier || !item.verifier.startsWith("goal-v1:"))));
        list.push({ ...body, mac });
        reg.verifications = list.slice(-MAX_RECORDS);
        return reg;
      });
      // Only once the registry no longer names them: a failed write must leave the earlier receipt and its proof usable.
      if (!proof) return;
      try { pruneProofs(repo.commonDir, published); } catch (error) {
        console.error(`nexus: the receipt was recorded, but proofs it replaced could not be removed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    return true;
  } catch {
    return false;
  }
}

/** Admit a goal only in a certifiable linked checkout and initialize its operator key once. */
export function prepareGoalReceipt(workspace: string, home = operatorConfigHome()): void {
  if (!captureVerificationState(workspace)) throw new Error("Goal proof requires a certifiable linked worktree on a branch");
  ensureReceiptKey(home);
}

/** Authenticate the exact goal manifest against the current registry record and working tree. */
export function goalReceiptDigest(workspace: string, verifier: string, expected: WorkingState, home = operatorConfigHome()): string | undefined {
  try {
    const repo = openRepo(workspace);
    const entry = currentEntry(repo);
    const current = captureVerificationState(workspace);
    if (!entry?.branch || entry.isMain || !current || current.head !== expected.head || current.tree !== expected.tree) return undefined;
    const key = readReceiptKey(home);
    const { registry, warning } = readRegistry(repo.commonDir);
    if (!key || warning) return undefined;
    const record = registry.verifications?.find(item => item.branch === entry.branch && item.head === current.head
      && item.tree === current.tree && item.verifier === verifier && macMatches(key, item) && !recordProofProblem(repo.commonDir, item));
    return record?.mac ? createHash("sha256").update(record.mac, "hex").digest("hex") : undefined;
  } catch { return undefined; }
}

/** Called while the caller holds the hunk seal guard. Lost keys are never replaced during recovery. */
export function recordGoalReceiptUnderSealGuard(workspace: string, verifier: string, expected: WorkingState, home = operatorConfigHome(), rules?: string, proof?: ProofEvidence, dangerousBypass = false): string | undefined {
  if (!/^goal-v1:[0-9a-f]{64}$/.test(verifier)) return undefined;
  if (!recordVerificationUnderGuard(workspace, verifier, expected, home, true, rules, proof, dangerousBypass)) return undefined;
  return goalReceiptDigest(workspace, verifier, expected, home);
}

/** The parts of a composite proof only the caller knows. */
export type ProofEvidence = Pick<CompositeProof, "goal" | "checks" | "reviews">;

/** Why the proof an authenticated receipt names does not hold. Receipts from before proofs existed name none. */
function recordProofProblem(commonDir: string, record: VerificationRecord): string | undefined {
  if (record.proof === undefined) return undefined;
  const proof = readProof(commonDir, record.proof);
  if (!proof) return "the proof is missing or was altered";
  if (proof.workspace !== proofWorkspace(commonDir) || proof.rules !== (record.rules ?? null)) return "the proof belongs to another receipt";
  return proofProblem(proof, record);
}

/**
 * The newest complete proof this operator's key authenticated for the branch checked out at `worktree`: for exactly
 * `state` when given, and one that carries a review when `reviewed` is set. Undefined when there is none, or no key on
 * this machine.
 */
export function authenticatedProof(worktree: string, state?: { head: string; tree: string }, home = operatorConfigHome(), reviewed = false): CompositeProof | undefined {
  try {
    const repo = openRepo(worktree);
    const branch = currentEntry(repo)?.branch;
    const key = readReceiptKey(home);
    const { registry, warning } = readRegistry(repo.commonDir);
    if (!branch || !key || warning) return undefined;
    for (const item of [...registry.verifications ?? []].reverse()) {
      if (item.branch !== branch || item.proof === undefined || (state && (item.head !== state.head || item.tree !== state.tree))) continue;
      if (!macMatches(key, item) || recordProofProblem(repo.commonDir, item)) continue;
      const proof = readProof(repo.commonDir, item.proof);
      if (proof && (!reviewed || proof.reviews.length)) return proof;
    }
    return undefined;
  } catch {
    return undefined; // Not a repository, or an unusable key: there is no evidence this machine can vouch for.
  }
}

export interface RecordRequest {
  unrecordableWorktree: boolean;
  dryRun: boolean;
  verifierSucceeded: boolean;
  hasExecuted: boolean;
  deliverableBound: boolean;
  /** The verifier is the configured authoritative one or an independent one (never a discovered generic command). */
  verified: boolean;
  verifier: string;
  /** The working state captured before the verifier ran. */
  before?: WorkingState;
  /** Operator home that holds the receipt key. Defaults to the same home merge checks. */
  home?: string;
  /** The run had no sandbox and no approval prompts: the receipt says so. */
  dangerousBypass?: boolean;
  /** The signed rules statement (rules/check_plan.ts) when a Markdown rule required a check. */
  rules?: string;
  /** What the composite proof states beyond the candidate and the rules. */
  proof?: ProofEvidence;
}

/** The agent's recording step: a receipt only for a passing, deliverable-bound, configured-or-independent run on the state that was tested. */
export function recordVerificationIfEligible(workspace: string, request: RecordRequest): boolean {
  if (request.unrecordableWorktree || request.dryRun || !request.verifierSucceeded || !request.hasExecuted || !request.deliverableBound || !request.verified) return false;
  if (!request.before) return false;
  return recordVerification(workspace, request.verifier, request.before, request.home, request.rules, request.proof, request.dangerousBypass);
}

/**
 * Whether the registry holds a verification matching this exact branch, HEAD, and tree whose MAC matches the
 * operator receipt key in `home`. A missing key, a missing mac, or a bad mac is not a match.
 */
export function hasVerification(registry: Registry, branch: string, state: WorkingState, home: string, worktree: string, commonDir: string): boolean {
  return verificationReason(registry, branch, state, home, worktree, commonDir) === "match";
}

export type GateReason = "match" | "absent" | "stale_head" | "wrong_tree" | "signature_invalid"
  | "key_unavailable" | "registry_unreadable" | "not_a_worktree" | "hunk_feedback_open"
  /** A Markdown rule requires a check the receipt does not cover, or the rules changed after it was issued. */
  | "rules_proof_missing" | "rules_stale"
  /** The composite proof the receipt names is missing, altered or not complete for this candidate. */
  | "proof_invalid";

/** Whether the rules in effect for this checkout today still agree with what a receipt states about them. */
export function rulesProblem(worktree: string, home: string, binding: string | undefined): "rules_proof_missing" | "rules_stale" | undefined {
  try {
    return ruleReceiptProblem(binding, checkoutRuleInventory(worktree, home));
  } catch {
    // Unreadable rules configuration: the required checks are unknown, so no receipt can be shown to cover them.
    return "rules_stale";
  }
}

function verificationReason(registry: Registry, branch: string, state: WorkingState, home: string, worktree: string, commonDir: string, matched?: (mac: string) => void): GateReason {
  let key: Buffer | undefined;
  try {
    key = readReceiptKey(home);
  } catch {
    throw new Error("receipt.key is invalid or unavailable; check ~/.config/nexus/receipt.key before merging");
  }
  const records = (registry.verifications ?? []).filter(item => item.branch === branch);
  if (!records.length) return "absent";
  const heads = records.filter(item => item.head === state.head);
  if (!heads.length) return "stale_head";
  const trees = heads.filter(item => item.tree === state.tree);
  if (!trees.length) return "wrong_tree";
  if (!key) return "key_unavailable";
  // A goal's receipt and an ordinary one can cover the same state; one that passes the whole gate is enough.
  let refusal: GateReason = "signature_invalid";
  for (const record of trees) {
    if (!record.mac || !macMatches(key, record)) continue;
    const problem = rulesProblem(worktree, home, record.rules) ?? (recordProofProblem(commonDir, record) ? "proof_invalid" : undefined);
    if (!problem) {
      matched?.(record.mac);
      return "match";
    }
    if (refusal === "signature_invalid") refusal = problem;
  }
  return refusal;
}

export interface GateStatus {
  schema_version: 1;
  valid: boolean;
  reason: GateReason;
  branch: string | null;
  head: string | null;
  tree: string | null;
  checked_at: string;
  receipt_digest?: string;
}

/** Inspect only the receipt gate. Other merge checks still apply. */
export function gateStatus(cwd: string, branch?: string, home = operatorConfigHome()): GateStatus {
  const { waiver: _history, ...status } = inspectGate(cwd, branch, home);
  return status;
}

// The registry binds a historical waiver to branch + HEAD only. It never authorizes the current tree.
export function inspectGate(cwd: string, branch?: string, home = operatorConfigHome()): GateStatus & {
  waiver?: { branch: string; head: string; reason: string; recorded_at: string };
} {
  const result = (reason: GateReason, name?: string, state?: WorkingState): GateStatus => ({
    schema_version: 1, valid: reason === "match", reason, branch: name ?? null,
    head: state?.head ?? null, tree: state?.tree ?? null, checked_at: new Date().toISOString(),
  });
  let repo: ReturnType<typeof openRepo>;
  try { repo = openRepo(cwd); } catch { return result("not_a_worktree"); }
  const entry = branch === undefined ? currentEntry(repo) : repo.entries.find(item => item.branch === branch);
  if (!entry?.branch || entry.isMain || entry.prunable) return result("not_a_worktree");
  const state = workingState(entry.path, statusOf(entry.path).total > 0, true);
  if (hunkSealProblem(entry.path) || hunkQualificationProblem(entry.path)) return result("hunk_feedback_open", entry.branch, state);
  const { registry, warning } = readRegistry(repo.commonDir);
  if (warning) return result("registry_unreadable", entry.branch, state);
  const record = registry.waivers?.slice().reverse().find(w => w.branch === entry.branch && w.head === state.head &&
    w.reason.trim() && Number.isFinite(Date.parse(w.recordedAt)));
  const history = record ? {waiver: {
    branch: record.branch, head: record.head, reason: redactSecrets(record.reason).slice(0, 256), recorded_at: record.recordedAt,
  }} : {};
  try {
    let digest: string | undefined;
    const reason = verificationReason(registry, entry.branch, state, home, entry.path, repo.commonDir, mac => {
      digest = createHash("sha256").update(mac, "hex").digest("hex");
    });
    return { ...result(reason, entry.branch, state), ...history, ...(digest ? { receipt_digest: digest } : {}) };
  } catch {
    return { ...result("key_unavailable", entry.branch, state), ...history };
  }
}
