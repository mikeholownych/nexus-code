# Nexus State Compatibility & Schema Evolution Policy

This document defines the persistence architecture, schema evolution rules, error handling, and storage locations for Nexus Code (`v1.0.0`), conforming to **SPEC-08**, **REQ-PER-104**, and **REQ-PER-106** (Acceptance Criteria **ACC-PER-04** and **ACC-PER-07**).

---

## 1. Schema Evolution Principles

Nexus Code persists execution envelopes, interactive sessions, checkpoints, flight telemetry, and audit logs. To ensure backward compatibility, forward safety, and data loss prevention across versions, all persisted records adhere to the following core tenets:

1. **Explicit Schema Versioning:** Every durable record envelope contains a top-level `schemaVersion` integer. Task and session envelopes now use `2` (`CURRENT_STATE_SCHEMA_VERSION = 2`). Independently versioned indexes, configuration and release-compatibility contracts keep their own versions.
2. **Forward-Only Migrations:** Task and session migrations run from legacy version 0 / undefined or version 1 to version 2. They preserve the complete original envelope, including objective, findings, operation and recovery fields. Migrations must be idempotent and non-destructive.
3. **Pre-Migration Backup Copy:** Before modifying any persisted state file to migrate its schema, Nexus creates a pre-migration backup copy alongside the original:
   ```
   <filename>.pre-migration-v<originalVersion>
   ```
   The backup file is written with strict private file permissions (`0600`) and is never overwritten if it already exists.
   Backup bytes must match the legacy record being migrated. A conflicting or redirected backup stops migration before the original changes. The backup is synced before publishing the new envelope.
4. **Fail-Closed on Future Versions:** When Nexus encounters a state file with `schemaVersion > CURRENT_STATE_SCHEMA_VERSION`, it fails closed immediately and throws `UnsupportedSchemaVersionError`:
   ```
   State was created by a newer Nexus (schema <version>); upgrade to load this state. (Highest supported version is <maxSupported>)
   ```
   Nexus never attempts to parse, overwrite, or mutate future schema state.
5. **No Data Deletion on Corruption (Quarantine Policy):** Corrupt state files (e.g., truncated JSON or non-object payloads) are never deleted. Instead, the corrupted file is quarantined by renaming it to:
   ```
   <filename>.corrupt-<timestamp>
   ```
   and an explicit `CorruptStateError` is thrown reporting the filename and the quarantine target path.

---

## 2. Store Locations and File Permissions

In accordance with **REQ-PER-101**, the root state directory `~/.nexus` and every subdirectory are created with permissions `0700` (`rwx------`). All state files, history logs, and diff files are created with permissions `0600` (`rw-------`), regardless of the process umask.

| Store | Location | Description | Permissions |
|---|---|---|---|
| **Tasks** | `~/.nexus/tasks/<taskId>.json` | Small progress envelope and committed conversation cursor | `0600` (dir `0700`) |
| **Task Messages** | `~/.nexus/tasks/<taskId>.messages.jsonl` | Append-only conversation revisions referenced by the task envelope | `0600` (dir `0700`) |
| **Sessions** | `~/.nexus/sessions/<sessionId>.json` | Interactive session progress and committed conversation cursor | `0600` (dir `0700`) |
| **Session Messages** | `~/.nexus/sessions/<sessionId>.messages.jsonl` | Append-only conversation revisions referenced by the session envelope | `0600` (dir `0700`) |
| **Session Index** | `~/.nexus/sessions/index.json` | Fast listing cache (rebuilt automatically on miss/staleness) | `0600` (dir `0700`) |
| **Session Archives** | `~/.nexus/sessions/<sessionId>.history.jsonl` | Append-only archived messages replaced by compaction | `0600` (dir `0700`) |
| **Session Diffs** | `~/.nexus/sessions/<sessionId>.diffs/*.diff` | Operation diff snapshots | `0600` (dir `0700`) |
| **Checkpoints** | `~/.nexus/checkpoints/<checkpointId>/` | Code snapshot backups and git refs (`refs/nexus/checkpoints/*`) | `0600` (dir `0700`) |
| **Audit Log** | `~/.nexus/audit.log` (`.1`..`.5`) | Security and tool execution audit log (rotated at 10 MB, 5 kept) | `0600` (dir `0700`) |
| **Flight Logs** | `<workspace>/.nexus/flights/` | Per-workspace flight telemetry (excluded via `.git/info/exclude`) | `0600` (dir `0700`) |
| **REPL History** | `~/.nexus_history` | Interactive shell input line history | `0600` |
| **Extension approvals** | `~/.config/nexus/extension_trust.json` | Version 1: approvals of repository-supplied extensions by SHA-256 (v1.3.0: a workspace's `.nexus/hooks.json`). An entry may carry `files`, the workspace files the approved hooks run with their SHA-256 (optional member, same version). A store that is unreadable, malformed or readable by other users approves nothing; a later version is not read by this one. Schema: `docs/protocol/hooks-v1.schema.json` (`ExtensionTrustStore`) | `0600` (dir `0700`) |
| **Runner Jobs** | `~/.nexus/runner/jobs/<jobId>/job.json` | Detached job record `nexus-job` (version 1); a record of another version, or with an unknown or repeated key, is refused and never run | `0600` (dir `0700`) |
| **Job Receipts** | `~/.nexus/runner/jobs/<jobId>/receipt.json` | Receipt `nexus-job-receipt` (schema 1) written when a detached job ends | `0600` (dir `0700`) |
| **Runner Files** | `~/.nexus/runner/runner.json`, `inbox/<requestId>.json`, `jobs/<jobId>/{spec,worker,result}.json` | The runner record, client requests, and a job's frozen spec, worker record and worker result (version 1 each); any other version or an unknown key is refused | `0600` (dir `0700`) |
| **Job Logs** | `~/.nexus/runner/jobs/<jobId>/events.ndjson`, `stderr.log` | A job's event log (secrets redacted, 16 MiB) and its worker's stderr; removed 30 days after the job ended | `0600` (dir `0700`) |
| **Schedules** | `~/.nexus/runner/nexus-schedules/<id>.json`, `<id>.latest.json`, `<id>.missed-<time>.json` | Schedule record `nexus-schedule`, its newest-result pointer and a missed-run receipt (version 1 each); any other version, an unknown or repeated key, a link, a foreign owner or loose permissions is refused and the schedule never runs | `0600` (dir `0700`) |

### Schema 2 publication and recovery

The application API still returns a complete `DurableTaskState.messages` array. The on-disk progress envelope instead holds a `messageLog` cursor; filenames are derived from the validated task identity, never read from that cursor. Messages receive canonical irreversible persistence protection before they are appended.

Each append records its committed parent, retained prefix and replacement suffix. Normal turns append new messages; edits and compaction select a new revision without rewriting old commits. The append is synced before an atomic progress-file replacement publishes its digest and count. A failed or interrupted publication leaves the previous cursor authoritative. Torn or complete unpublished branches do not become part of a resumed conversation.

Readers validate the committed digest, task identity, count, version and ancestry. A byte offset is only a seek hint, so another appender displacing it cannot substitute a different record. Missing or damaged committed data is reported as corruption and preserved in quarantine, rather than silently returning an empty history. Unknown future schemas are reported without changing either component.

Pre-migration backups preserve the exact original bytes, including their original protection state, under private permissions. Previous conversation revisions and compaction archives remain private history until the task's retention policy removes the associated files. Older clients reject schema 2; restoring an older client requires its compatible state backup through the approved rollback procedure.

Task and session stores use a permanent private `.nexus-state.guard` inode with kernel `flock` ownership. Linux requires `/usr/bin/flock` (util-linux); missing or unsafe lock support fails closed. State transactions wait at most two seconds for another writer, while background retention skips busy stores. Writers, readers, retention and upgrade snapshots must use the same guard. Kernel ownership ends on process death; Nexus never deletes the inode to reclaim it. Rollback preserves guard inodes even when an older backup did not contain that directory.

Exit older Nexus clients before migration or rollback: those versions do not participate in the new store transaction protocol. Concurrent clients of mixed schema versions are not supported. Retention counts message logs, compaction history and migration backups with their parent record, rejects a stale deletion plan, and removes the primary before its companions.

### Checkpoint schema 1

New checkpoint JSON records set `schemaVersion` to 1 and include `snapshotManifest`.
Its `entries` map covers exactly the workspace-relative paths in `untrackedFiles`.
Each entry stores `kind` (`file` or `symlink`) and lowercase hexadecimal `sha256`
over the saved file bytes or link target bytes. Empty files have the SHA-256 of zero bytes.
The digest detects damage to a snapshot when the private record is intact.
It cannot authenticate a record and snapshot changed together.

Git checkpoints also record `snapshotManifest.git` with `source` (`head` or `stash`),
`worktree` and `index` tree object IDs. A clean HEAD uses its own tree for both,
even for a merge commit. Only an explicitly captured stash uses the second
parent for the index. Restore validates these bindings and all snapshot entries
before mutation. It checks out the recorded working tree and reinstates the
captured index within the selected workspace, preserving sibling staging.

Records without either version or manifest retain legacy recovery. A successful
restore warns that integrity is unverified. The historical single Git tree cannot
recover a separate staging boundary. No record is rewritten during recovery.
If an entry or tree fails verification, preserve the checkpoint directory and
Git refs, back up current files and the index, and recover the matching snapshot
from backup or select a different checkpoint. Never remove the manifest to bypass
a failed check. Unsupported versions are unavailable for restore.

### Operation document version 5

The operation document (the `operation` member of an operation's task record) has its own version, `CURRENT_OPERATION_SCHEMA_VERSION` in `cli/src/core/operation_schema.ts`, independent of the envelope's `schemaVersion`. Version 5 adds the optional member `origin` (`{ "kind": "job", "jobId", "scheduleId"?, "unattended": true }`), present only on an operation a detached job drives: no operator was at a front end. Versions 1 to 4 are upgraded on load by changing the version alone, after the byte-identical `.pre-migration-v<N>` copy; nothing is stamped after the fact. A build that writes version 4 refuses a version 5 record (`operation record schema 5 is newer than this build supports`), so it cannot rewrite one without the stamp. Stop the runner and let its jobs end before downgrading.

The driver lock beside an operation record (`<operationId>.lock`) records the holder's kernel start time (`startTicks`) next to its pid. A lock whose pid is alive but was started at another time belongs to a driver that is gone and is taken over; a lock written by an older build has no start time and is judged on the pid alone, as before.

---

## 3. Session and Task Resume Resolution

When resuming work (`nexus --resume <id>`, `/resume <id>`, or sidecar resume RPC):

1. **Exact Match:** If `<id>` matches a persisted session ID or filename exactly, the session is loaded directly.
2. **Unique Prefix Match:** If `<id>` does not match exactly, Nexus inspects candidate IDs in the session store whose IDs start with `<id>`.
   - If exactly one candidate matches, Nexus resumes that session.
   - If multiple candidates match, Nexus refuses to resume and throws `AmbiguousSessionResumeError`:
     ```
     Ambiguous session ID prefix '<id>'. Matches: <candidate1>, <candidate2>, ...
     ```
   - If no candidates match, Nexus reports `Session not found`.
3. **Error Surfacing:** Corrupt state files (`CorruptStateError`), future schema versions (`UnsupportedSchemaVersionError`), and ambiguous prefixes (`AmbiguousSessionResumeError`) are never masked as "Session not found". They are surfaced explicitly to the operator in the CLI, REPL, and TUI.
