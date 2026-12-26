# FIX01 — December 15 remediation implementation plan

**513 defects · 199 high · 284 medium · 30 low · 259 PR slices · 131 batches**

On 26 December 2026, 420 are merged (158 high, 241 medium, 21 low) and 93 are fixed only in open pull requests (41 high, 43 medium, 9 low). None is qualified on an installed release candidate. [DEFECTS.csv](DEFECTS.csv) names the pull request and tests for each one, and says where the match is by slice rather than by defect.

## Intake and source of truth

The requested defects-13-plan worktree held an untracked docs/v1.4.1/DEFECT_REMEDIATION_PLAN.md. Its branch HEAD `670fa8cc8e50be5f1aae4fc63472dd8520e6384e` identifies reviewed code and does not identify the plan bytes. The original source SHA-256 is `0972f1863072b107f22f7e736c3491e74b001de2e3f864e89fbb15030e248fc2`. The [frozen copy](DEFECT_REMEDIATION_PLAN.md) differs only in the release-scope link on line 3, pointing back to v1.4.1. Original line numbers remain applicable. Historical commands and observations are audit context. Nothing has been rerun or closed by importing it.

- Lines 5–141 give batch membership and exact exit tests. Lines 143–424 describe priorities, observations and gaps. The early reference to D14–D82 is historical. Count every individual contract through D513.
- Lines 425–696 give the shared method and 259 reference searches. Lines 698–2779 give the write boundaries, reproductions, controls and required behavior. Lines 2780–2796 give verification and handoff.
- [Queue](QUEUE.md) gives each slice's prerequisites, source line and individual IDs. [Ledger](DEFECTS.csv) maps each ID to its precise contract line. D04, D05, D07 and D08 are table entries in DR04. Do not lose them when counting bullets.
- At kickoff compare the supplied plan's hash again. Diff any revisions by ID, preserve prior evidence and append newly reviewed findings explicitly. A count change, reassignment, altered expected result or missing contract requires reconciliation before relying on that batch.

Revalidate against the current `origin/release/v1.4.2` head and record the SHA for every slice. The frozen audit retains its historical v1.4.1 references. The range from `670fa8cc8` to the verified v1.4.2 baseline `bef36b3cb` already changes cli/src/client.ts, cli/src/core/run_turn.ts, cli/src/protocol.ts, tests and the TUI inspector. Reproduce affected issues including capacity parsing (D41, line 900) and inspector focus after resize (D156, line 1339). Related commits alone cannot establish a fix. Verify release-specific proposals such as the T4 denominator in DR05 with the owner before changing policy.

## Dispatch

Use the queue as a conservative scheduling order. Some rows serialize otherwise independent changes for reviewability. The audit source's explicit constraints take precedence. A predecessor is an integration dependency. A shared-file claim is a separate exclusion during editing. An Intake row may begin once its target, contract, claims and red fixture are ready. With limited capacity prioritize user data, candidate ownership, recovery, verification integrity and audited failures over presentation.

| Track | Sequence and joining conditions | Required observable result |
|---|---|---|
| A | DR01 first, checkpoint restoration and scoped retention. Coordinate D219 with DR191. | Invalid counts, wrong root, partial recovery and unacknowledged cleanup preserve unrelated records. |
| A2 | Start DR237 immediately. Protect appends and private writes before relying on archive, bundle or receipt output. | Interrupt writes at each boundary. Reopen, export and verify exactly the intended records. Distinguish incomplete source from valid excerpt. |
| B | After DR01, scoped commit/revert, task and named worktrees, forks, live stores and flight replay. Join A for cleanup. | Hash tracked, staged, ignored and untracked bytes before and after success, failure and restart. No checkout or index crosses ownership. |
| C | Prioritize DR56–58 → DR04 → DR59, then file/worker, reads, search and review. DR61 also requires DR60. | Compare exact bytes and file identity under replacement and stale reads. Bound diff memory. Preserve line endings. Compare search with independent fixtures. |
| D | DR40–41 → DR121. Prioritize DR128–130, DR136–137 and resume decisions. Serialize operation files with D2. | Crash between durable approval and dispatch, restart twice and demonstrate a single authorized effect. Check goal and resource policy on resume. |
| D2 | DR221 → DR234 before other checkout cleanup. DR225 coordinates with DR137–138. Require E for test evidence. | Validate frozen candidate tree, full delta, unit ownership, rename history, conflicts, required tests and durable decisions through recovery. |
| E | DR62–72 in command, process, tester, verifier and retained-result order. | Distinguish no execution, skipped, failed, timeout, killed, passed and missing evidence across process and report adapters. Verify cleanup. |
| E2 | DR244–259 after DR243. Bind report, completion, correction, constraint and steering changes to one subject. | Missing fingerprints, obsolete attempts, unsatisfied reviews and quoted instructions cannot silently close requirements. |
| F, F2 | Repair example isolation, schedules, job evidence and triggers. Protect approval storage DR213 independently. Reconcile persisted records before DR207–220. | Compare real and dry-run decisions. Exercise overlap, restart, clock boundaries, watch loss, cancellation and log limits. Preserve prior approvals. |
| G | MCP, ACP and language server readiness, then SDK turns, pending cancellation, replies, pipes and queue lifetime. DR176 joins C. | Inject delayed, duplicate, missing, malformed and cross-session replies. Verify exactly one matching result or a typed error and complete teardown. |
| H | Budget, provider completion and capacity first. Then routing, model discovery, endpoint changes and diagnostics. | Verify partial streams, unknown prices, stale cache, keyring refusal, setup rollback and cancelled diagnosis. Count network requests independently. |
| I | Terminal startup, input, cancellation, inspector, dashboard and snapshots. Serialize shared Rust UI files. | Exercise real PTYs and rendered frames. Keep draft, paste, focus, cancellation and displayed evidence bound to the correct turn. |
| J | Start scorer isolation early. Repair composite actions, evaluator and CI accounting before final qualification. | Reconcile every executed case and failed worker. Reject contamination, empty execution and incomplete diffs. Keep legacy scores separate. |
| K, K2 | Installation lock and recovery, version comparison, archive inputs, smoke tests, compatibility, release documentation and independent SBOM work. | Test competing writers and corrupted manifests. Bind archive, installed version, target, hashes, metadata and SBOM to one build. |

### Per-slice implementation procedure

1. **Claim and specify.** Read the exact contract and parent batch. Expand brace paths and reserve the slice plus relevant hot files under the common claims directory. Record owner, selected target, base, prior dependencies, test files and preservation oracle. Follow [concurrency](../v1.0.0/CONCURRENCY.md) and current AGENTS.md. Do not repurpose the originating worktree or its claim.
2. **Reproduce.** Use clean disposable fixtures. Run the prescribed public reference search under [the XERJ rules](../XERJ_REFERENCE_CODING.md) and verify local references against the chosen SHA. Capture one failing assertion per ID and a neighboring success control. Keep exit, actual behavior, command, fixture hash and changed bytes. A missing tool or setup failure is INVALID SETUP. For already-fixed code establish predecessor red, exact fixing commit and target green. Keep unproven cases open.
3. **Implement.** Keep the smallest contract-preserving change in the listed write boundary. Resolve dependencies before integration. Serialize shared files even across tracks. For persistent state, test old records, corruption and crash recovery. For error paths compare side effects as well as messages. Avoid unrelated refactors. Resolve scope conflicts explicitly.
4. **Verify and review.** Repeat the identical reproducer, positive controls and full affected files. Run [source checks](ACCEPTANCE.md). Archive all attempts. A different reviewer checks the ID mapping, controls, boundary and evidence. Resolve manual CodeRabbit findings separately. Recheck after target integration. Do not close an entire slice by association.
5. **Batch exit.** Compare results to the parent exit condition and every ID inside it. Rerun affected integration flows on a clean combined source. For installed behavior repeat on the exact candidate. For test-only, scorer or documentation rows provide the executed evidence and a reviewed applicability explanation instead of pretending installed coverage. Record any exception under the owner's name and exact scope.

### Ledger discipline

The release integrator owns [DEFECTS.csv](DEFECTS.csv). Each slice contributes evidence under docs/evidence/v1.4.2/defects/DRxx/Dxx/ with per-attempt directories. Update only matching rows. Store repository-relative references, never credentials, private hosts or payloads. Track OPEN → REPRODUCED → SOURCE_PASS → REVIEWED → INTEGRATED → QUALIFIED. BLOCKED and DISPOSITIONED require a reason and follow-up. A disposition is distinct from a verified fix. Reopen when evidence becomes inapplicable.

For each evidence record include the exact head and parent, failing and passing test names, commands, environments, observed failure, positive control, preserved-state comparison, build logs, review URLs, merge and target CI identities, applicable artifact digests, remaining limitations and the original failure. Reconcile IDs, severity counts and batch exits at every candidate. Never infer closed from PR count.
