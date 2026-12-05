# Nexus Code v1.3.2: Durable Completion Plan

**Status: ACTIVE IMPLEMENTATION.** The owner explicitly directed that work continue from the landed v1.3.1 release. This does not assert that every optional v1.3.1 qualification row passed. The stable tag `v1.3.1` points to `6d50b1826e1fce620a769dc967908c783e27a1a0`; GitHub release workflow `47450693836` passed and published the signed Linux artifact. The accepted post-release baseline was `main` at `30cde8859f6015ed28c01f4e60fe71ce8ecd5066`; `main` has since advanced to `47e03765e00aca95b1004053f10b9fd1ce3f99b0`, merging npm evidence PR #1153 and the T2/T3 realism review PR #1152. Main CI [47474183444](https://github.com/mikeholownych/nexus-code/actions/runs/47474183444) and CodeQL [47474183488](https://github.com/mikeholownych/nexus-code/actions/runs/47474183488) both passed on `47e03765`. The v1.3.2 branch has merged this `main` head; no v1.3.1 source or tag was changed.

The v1.3.1 release record reports exact-artifact T4 fault injection passing 45/45 with truthful `UNVERIFIED` outcomes and zero false `VERIFIED` claims. T2/T3 task-quality thresholds remain deferred and unqualified by owner decision; they are not a v1.3.1 release blocker and require no paid infrastructure. External E5 checks remain deferred. **Current npm reconciliation (2026-12-05):** trusted-publisher run [47456824564](https://github.com/mikeholownych/nexus-code/actions/runs/47456824564) succeeded and published `@nexus-code-ai/nexus-code@1.3.1` with provenance. The registry package installed from a clean temporary directory, its registry signatures verified (21/21), and both `nexus --version` and `harness --version` launched successfully. A later duplicate dispatch [47467217999](https://github.com/mikeholownych/nexus-code/actions/runs/47467217999) failed with `E409` because that version was already staged/published; it did not roll back or invalidate the successful publication. Do not treat the duplicate attempt as the release state.

This plan continues v1.3.2 work without modifying the v1.3.1 tag or release. Implementation work is isolated in `codex/v132-durable-execution`, originally based on `30cde8859f6015ed28c01f4e60fe71ce8ecd5066` and now merged with `origin/main` at `47e03765e00aca95b1004053f10b9fd1ce3f99b0`. Local commits also cover typed pre-dispatch failure settlement (`64918cd26`), prevention of hidden POST replay (`78a7b230f`), atomic `/goal` operation/ledger creation (`1d1f71dd9`), bounded model-visible tool output (`89d2f58bd`), and `/loop` persistence-recovery cases (`d43b3bb6e`, `08028f1ec`). The v1.3.2 commits remain local and unpushed.

## Product objective

Make locally run, long-running Nexus Code engineering tasks finish with a reviewable workspace change, independently selected verification, durable recovery state and an explicit terminal result most of the time. Correctness and durable completion take priority over speed. Cloud inference remains supported as an option; no component may require Homelab-AI, paid APIs, or one provider.

The first v1.3.2 qualification must be one bounded task against the Nexus repository using the configured local provider, from exact accepted source through a real diff, independent verifier and review. If a local provider is unavailable or fails, record the boundary and leave the qualification gate open.

## Architecture decisions

1. **Reuse the operation store.** Use `OperationStore`, `DurableStateManager`, operation schemas and existing atomic durable file helpers. Add no second journal/database. Version only a state shape that needs migration.
2. **Make effect outcomes explicit.** Preserve existing operation-level `RUNNING`/unknown handling. Add finer top-level tool attempt state only if characterization proves the existing boundary cannot distinguish `not dispatched`, `dispatched/outcome unknown`, `completed`, `reconciled` and `safely retryable`. A pending side effect is never automatically replayed without idempotency proof or operator reconciliation.
3. **Treat provider responses as step results.** A model request is not complete until a validated terminal response is joined to the durable task state. Partial output never becomes a successful assistant message. Retry only according to bounded operation policy and only where request replay is safe; an unknown provider outcome remains visible and charged.
4. **Persist/read back effective policy before work.** Preserve existing submission, active-time and token-reservation controls. Every harness/live attempt must load the created operation and assert effective policy exactly matches requested limits before it can issue the first request. Admission reservations remain labeled estimates; provider-reported usage remains a separate metric.
5. **Keep objectives and schedulers distinct.** Retain `/goal`, `/loop`, `/batch` purpose and state machines. Restart never auto-resumes uncertain work. A durable active goal does not itself authorize another run.
6. **Keep provider-neutral adapters.** Preserve provider/model identity, cancellation, terminal reason, usage (when reported) and typed transport errors through the existing client/protocol seam. Add conformance tests to supported protocols rather than claiming universal support or requiring a provider-specific Nexus fork.
7. **Extend existing evaluation, do not self-promote.** Reuse PA-3, HIR and CERI evidence practices. Retrospectives may propose a regression test or code change; only normal review and release checks can adopt it. No autonomous policy rewrite or self-approval.
8. **Document durability scope.** State precisely whether a checkpoint survives process termination, OS/host restart or hardware/power loss. Existing file sync and directory sync are local filesystem guarantees; do not claim universal storage durability or exactly-once external side effects.

## DeepSeek Harness comparison (reviewed 2026-12-05)

Reviewed `deepseek-ai/deepseek-harness` `master` at `841f76d3c51966375ebed9b25512ebce4ac02079`. The project labels itself developer-preview software with breaking changes (`README.md:11-13`) and says it has not undergone a security audit (`SAFETY.md:7`); its mechanisms are reference evidence, not a reliability or security certification.

| Reference behavior and evidence at pinned SHA | Nexus equivalent / observed gap | Decision | Priority and acceptance evidence |
|---|---|---|---|
| Persistence defines `flush` as the durability barrier; readers reject torn tails, and append visibility is distinguished from cross-process materialization (`docs/subsystems/persistence.md:393-397`; JSONL provider under `packages/session/session-persistence-jsonl/`). | Nexus uses `OperationStore`, `DurableStateManager`, and atomic durable files. Existing operation admission persists before dispatch. Do not claim filesystem sync covers host or power loss without evidence. | **Adapt:** preserve current stores and clarify each durability boundary; no new event-log framework. | P1. Fault-inject store failures before dispatch and settlement; restart a process and verify acknowledged state, pending unknown effects, and truthful recovery. |
| Provider retry occurs at a durable agent-step boundary; a failed attempt has no surface assistant message or tool effect until a complete response is accepted (`docs/agent-lifecycle.md:84-86`; `docs/subsystems/llm-streaming.md:304,308`; `packages/llm/llm-retry/`). | Nexus has `ProviderRecoveryController` and `LocalLlmClient`, but the current non-streaming, streaming and native connect-error catches settle a request as `unknown` whenever dispatch was marked, even if typed transport evidence says `NOT_EXECUTED` (`cli/src/client.ts:1932,2108,2312`; `cli/src/core/provider_recovery.ts:138-144`). | **Adopt semantics, adapt implementation:** settle from the same typed failure contract; never replay partial streams as raw retries. | P1. Regression tests prove TLS/DNS/connect-never-completed outcomes are not charged as unknown in all three request paths, while post-dispatch response loss remains unknown and is never silently replayed. |
| Goal state is separate from continuation; resume and fork disarm continuation until explicit human resume, a durability flush precedes the next round, and abnormal provider/persistence failures do not auto-retry (`packages/goal/goal-round-driver/README.md:55-57,73,129`; `tests/goal-round-driver.spec.ts`). | Nexus has distinct `/goal`, `/loop` and `/batch` flows, operation recovery and explicit pause/resume. No one-goal-per-session behavior is assumed. | **Adapt:** test Nexus transitions and preserve each command's purpose; do not copy the plugin or its session rule. | P1. Restart, fork, cancellation, pause, blocked and exhausted-budget tests must show no continuation without explicit authorization. |
| Provider-neutral LLM contract preserves terminal and error states; docs/testing distinguish deterministic fixtures from provider-run evidence (`packages/llm/README.md:12`; `docs/subsystems/llm-streaming.md:304`; `docs/testing.md`). | Nexus already normalizes provider protocols through `LocalLlmClient`, wire adapters and typed `InferenceError`; current integration must be tested across supported adapters. | **Adapt:** keep the existing seam, add conformance cases only where current contracts are not covered. | P1. Local protocol conformance covers success, partial stream, cancellation and transport errors; an end-to-end local-provider run remains separate from unit results. |
| The reference's goal/retry/session packages are modular plugins and its docs describe the project as preview software. | Nexus is a coupled TypeScript/Rust application with existing persistence, recovery and evaluation subsystems. | **Reject wholesale architecture transfer:** no plugin rewrite, second persistence layer, or claim borrowed behavior makes Nexus production-ready. | No package/framework addition. Acceptance is a Nexus test or observed end-to-end result, not similarity to reference code. |

The direct implementation work from this comparison is the settlement inconsistency in V132-02. The remaining rows constrain design and acceptance; they do not authorize broad rewrites.

## Work packages and dependencies

### V132-01 — Baseline refresh and boundary characterization

**Priority:** P1; **complexity:** medium; **dependency:** v1.3.1 accepted and landed.

**Status:** IN PROGRESS. The release baseline is now `main` `47e03765e00aca95b1004053f10b9fd1ce3f99b0`, and the readiness record says v1.3.1 is released with qualification limits and npm publication complete. Source characterization began at `30cde8859`; the branch has merged current `main`. The entry-point map below is from source inspected on this work branch; it is not a full crash matrix. Policy is merged from configured defaults and spec overrides for operation, batch and detached-job creation; `/goal` uses the team operation policy; `/loop` persists a separate iteration controller and creates bounded child operations. All operation-driven paths converge on `driveOperation` / `OperationRunner` for their durable dispatch reservations. The current branch closes request-settlement/replay gaps (V132-02), removes a `/goal` two-write startup gap, and implements V132-07 output limits; remaining checkpoint/fault cases are outstanding.

**Gap/evidence:** The existing operation admission and unknown-outcome controls are strong, but prior PA-3 attempts include invalid budget setup, provider stream loss, core RPC failure, phase ownership and verifier-binding failure. We need a current baseline and a reproducible boundary map before changing implementation.

**Reuse/integration:** `docs/releases/v1.3.1-READINESS.md`, PA-3 acceptance records, `OperationStore`, provider recovery, existing `p10_*_recovery` and workflow tests.

**Entry-point boundary map (inspected on the current work branch):**

| Entry path | Effective policy and first durable checkpoint | Completion/acceptance behavior | Remaining proof |
|---|---|---|---|
| `/goal` | `TeamOrchestrator.plan()` merges configured operation policy; `GoalOrchestrator.start()` now writes the operation and initial objective ledger together through `OperationStore.save()` before `driveOperation(entry: existing)` (`cli/src/team.ts:132-136`, `cli/src/goal.ts:239-270`). | Goal status requires closed requirement ledger, passing bound verifier receipt, and independent `ACCEPT` reviewer (`cli/src/goal.ts:40-78`). | Injected initial-store failure proves zero visible goal and zero dispatch; later step/checkpoint crash matrix remains outstanding. |
| `/batch` | Configured policy plus spec overrides; default concurrency is one; `driveOperation(entry: new)` creates and checkpoints before execution (`cli/src/batch.ts:205-234`). | Generic batches require required work units; accepted plan route additionally binds exact draft digest and operator-approved verifier commands (`cli/src/batch.ts:255-305`). | Effective policy readback and verifier/binding failures need route-specific restart coverage. |
| `/loop` | Controller stores objective, max iterations and deadline before the first child; each child operation is separately saved and driven (`cli/src/loop.ts:253-304,345-430`). | Parent ends only on deterministic condition, explicit pause/stop, exhaustion, or unknown-effect reconciliation; child goal workflow includes verifier and reviewer. Each child has its own operation caps; aggregate loop bounds are its finite iteration and duration limits. | `loop_lifecycle.test.ts` injects child-save failure after parent checkpoint and parent-settlement failure after child completion. Tests verify no pre-save dispatch, same child ID on resume, and no rerun of a completed child. Both use a new `OperationStore` over the same durable directory; hard process-kill cases remain outstanding. |
| `nexus operation run` | Configured policy plus spec overrides; `driveOperation(entry: new)` rejects an existing id and `OperationRunner` persists active-time and work state before dispatch (`cli/src/operation_cli.ts:382-410`, `cli/src/core/operation_runner.ts:214-242,352-401`). | Generic operation completion is required-unit completion; verification is required only if the spec defines a verifier unit. | Route-specific policy readback and process-restart cases remain outstanding. |
| `/team` and detached jobs | Team merges configured policy; job worker merges config/spec policy and clamps waits to the job deadline (`cli/src/team.ts:132-155`, `cli/src/core/job_worker.ts:79-89,140-170`). | Team completion requires each required role; unattended jobs additionally apply approval/sandbox policy. | Job crash/restart and aggregate usage attribution remain separately qualified. |

Operation policy persistence is enforced at admission: `reserveInferenceSubmission()` checks the saved cap and persists the reservation; the client then persists the dispatch marker before `fetch`, and settlement updates the durable record (`cli/src/core/operation_runner.ts:770-785,921-1000`, `cli/src/client.ts:919-937,1905-1940`). Existing budget tests exercise nested scopes, resume caps and persistence failure. This map does not imply that every route has passed the required process-restart and external-side-effect matrix.

**Additional gap closed in this branch:** `/goal` previously wrote its operation and top-level objective ledger in two separate writes (`cli/src/goal.ts` at base `30cde8859`). A process or storage failure between them could leave a goal record with no ledger and no work dispatched. `OperationStore.save()` now accepts the initial objective and publishes it in the same durable task record. The regression injects failure into the initial write and checks that no goal appears and no work-unit executor runs; it then checks that work sees the ledger already persisted. `goal_lifecycle.test.ts` passes 12/12 on 2026-12-05.

**Additional `/loop` recovery evidence:** `loop_lifecycle.test.ts` injects an `OperationStore.save()` failure after the loop parent checkpoints its first child ID. It confirms the executor was not called, then creates a new `OperationStore` over the same durable directory and explicitly resumes. The resumed loop completes with exactly one iteration and the same child ID. A second test injects failure in the parent save after the child operation reaches `COMPLETE`; resume closes the parent loop without calling the work-unit executor again. The focused file passes 11/11 on 2026-12-05. These simulate persistence failures and fresh store instances; they are not process-kill tests.

**Steps:**

1. Refresh accepted base SHA, CI state, branch/release record and any changed PA-3 attempts.
2. Enumerate every operation-entry path (`/goal`, `/loop`, `/batch`, direct operation) and effective policy source.
3. Trace objective/policy save, request reserve, dispatch marker, provider settlement, response checkpoint, tool-call checkpoint, tool result, verification receipt, reviewer receipt and terminal status.
4. Run deterministic characterization at each boundary and record source SHA; do not issue local-provider inference during characterization.
5. Keep gaps confirmed, suspected or not tested separately.

**Acceptance:** Every boundary has an implementation location, test location and stated crash semantics. The created operation record read back by the harness exactly matches requested submission, active-time and token caps before any model dispatch. Any mismatch aborts with zero provider requests.

**Rollback:** Documentation/test-only; revert the plan branch without touching v1.3.1.

### V132-02 — Durable request settlement and bounded retry

**Priority:** P1; **complexity:** medium/high; **dependency:** V132-01.

**Status:** PARTIAL. **Gap/evidence:** At baseline `30cde8859`, `classifyTransportFailure()` returns `NOT_EXECUTED` for TLS verification, DNS and connect-never-completed failures (`cli/src/core/provider_recovery.ts:138-144`). However, the three `LocalLlmClient` connect catches settled from `dispatchMarked` before applying that typed result (`cli/src/client.ts:1932,2108,2312` at baseline). A real HTTPS fault-injection test reproduced all three paths through `OperationRunner` and `OperationStore`: each durable record had one charged submission, no pending call, and an incorrect unknown count of one. The focused fix settles from the classified error without refunding the admission. A second test proved that a server-accepted request whose stream response is lost correctly remains unknown. A second gap was found in baseline `fetchResendingStale()` (`cli/src/client.ts:924-944`): it retried POSTs after socket reset based on endpoint health and timing, even though the server may already have received the request; this could produce up to four provider executions under one inference lease. Its prior D-20 fixture explicitly counted requests received by the server before resetting them (`cli/test/provider_healthy_server.test.ts` at baseline `64918cd26`). POST retries are now surfaced to the step recovery controller, which uses a new request ID and the explicit bounded unknown-replay policy; GET/HEAD/OPTIONS probes retain bounded stale-connection retries. Operator cancellation after the provider accepts and streams partial SSE now has a durable `OperationRunner` regression proving one charged request, one unknown result, zero pending reservations and no resubmission. A new two-endpoint fault injection reproduced an additional settlement hazard: when a successful provider response could not be persisted, the generic error path failed over and submitted the task to a second endpoint. Durable admission persistence failures now have a typed fail-closed error that bypasses provider failover; one-shot persistence-failure cases cover both non-streaming chat and completed SSE, with one primary request, zero fallback requests, and a non-complete operation in each case. Real child-process crash tests now cover both non-streaming and fully completed SSE responses at the pre-settlement barrier; both restart as unknown and block without replay. Other process-death boundaries, DNS, timeout, malformed-event and persistence-failure coverage across all applicable request paths remain incomplete.

**Reuse/integration:** `OperationRunner` admission callbacks, `LocalLlmClient`, provider recovery controller, task-state persistence, existing request/receipt records and `p10_provider_crash_recovery.test.ts`. Do not add an independent retry subsystem.

**Steps:**

1. Add a minimal sanitized attempt record or extend existing state only if V132-01 finds a missing durable join. Record operation, unit, attempt ordinal, opaque request ID, provider/model identity, dispatch state, finish/error class and usage provenance; never store credentials or full prompt content in the record.
2. Persist dispatch intent immediately before network dispatch. On fetch rejection, classify first, then settle the admission outcome from that same typed result: `NOT_EXECUTED` is a known no-send outcome; `UNKNOWN` remains unknown. Keep conservative submission/token reservations charged unless a separate, explicit budget policy proves a refund is safe.
3. Ensure a terminal response is durably attached to the step before a later model request is allowed.
4. Keep unknown outcomes charged; no automatic retry after partial bytes unless the adapter contract proves the provider rejected execution before generation.
5. Ensure retry count/backoff is finite and shares the persisted operation submission cap across nested/resumed work.
6. Inject state-save failure before intent and before result settlement; both must stop safely and produce truthful user-facing status.

**Tests/fault injection:** Kill child process before dispatch, after dispatch, mid-stream, after finish frame, after settlement before task save; inject TLS validation failure, DNS/connect-never-completed failure, network timeout, malformed event, cancellation and persistence failure; restart and inspect operation/task files. Exercise the non-streaming, streaming and native request paths. With a loopback HTTPS server and private test CA, assert each path receives zero HTTP requests, surfaces `NOT_EXECUTED`, and does not count an unknown outcome. Separately drop a response after accepting the HTTP request and assert each applicable path remains unknown. Verify no false success or silent replay.

**Completed in this slice:** A durable-store integration regression covers TLS `NOT_EXECUTED` across non-streaming, streaming and Bedrock native dispatch, plus response loss after server receipt. A transport regression verifies that two operation requests produce exactly two HTTP attempts even when the second accepted POST loses its response; the durable record has two submissions, one unknown result and no pending call. A coding-turn fixture confirms bounded step recovery can finish the task and marks the turn `UNVERIFIED` when no verifier applies. A local HTTP fixture accepts an SSE request, sends partial content, and waits for operator cancellation; the durable operation remains incomplete with one charged submission, one unknown result, no pending reservation and no retry. The settlement-failure regression injects one failed persistence call after a complete chat response and a complete SSE response, verifies the fallback endpoint receives zero requests in both cases, and confirms neither operation reports completion. A separate dispatch-marker regression injects a save failure immediately before provider dispatch in both chat and SSE, observes zero primary and fallback requests, and verifies the submission remains charged with no unknown outcome or pending dispatch. A real child-process crash test kills the driver after the server returns a complete response but before the settlement save; the durable pending request is converted to one unknown outcome on restart, and the stale operation is blocked without running its executor or sending another request. A native Anthropic-style non-streaming fixture verifies that a response-settlement persistence error is preserved rather than replaced by a second-settlement error. On the merged working branch, isolated-HOME checks passed on 2026-12-05: `node --import tsx --test test/inference_transport.test.ts` (28/28), `test/provider_healthy_server.test.ts` (9/9), `test/goal_lifecycle.test.ts` (12/12), `test/loop_lifecycle.test.ts` (11/11), and `npm run build`. The earlier `test/p10_operation_inference_budget.test.ts` result is 7/7. Current `main` CI [47471151270](https://github.com/mikeholownych/nexus-code/actions/runs/47471151270) and CodeQL [47471151202](https://github.com/mikeholownych/nexus-code/actions/runs/47471151202) passed on `8531c1082197c7847d2f5106bfdb3a1cf7126bf9`. Process-death, DNS, timeout, malformed-event and persistence-failure coverage across all relevant request paths remains incomplete; one child-process crash path is covered, as described above.

**Acceptance:** Each attempt is exactly one of not-dispatched, dispatched/unknown, response-received-unsettled, settled-success, settled-failure, or safely-retryable with documented proof. Across non-streaming, streaming and native request paths, a transport classification of `NOT_EXECUTED` cannot increment the operation's unknown-outcome counter; genuinely uncertain post-dispatch failures still do. Submission/token reservations remain within the documented budget semantics. No resume submits beyond persisted caps. No incomplete response is accepted as success. Durable evidence joins request to operation and outcome.

**Rollback:** Preserve old reader compatibility; additive versioned optional fields with migration tests; downgrade must refuse newer schema without overwriting it.

### V132-03 — Side-effect intent and reconciliation

**Priority:** P1; **complexity:** high; **dependency:** V132-01; coordinate with V132-02 state representation.

**Gap/evidence:** Release source now has tested fail-closed behavior at selected tool boundaries. `cli/src/core/spine.ts:652-708` converts timeout/cancellation/`outcomeUnknown` into an `UNKNOWN` execution receipt and treats possible workspace mutation as a candidate change. `cli/test/p10_operation_journal_fail_closed.test.ts` verifies a mutating call is not dispatched when its start journal cannot be written, and that when `write_file` takes effect but the end journal fails, the receipt and recovered task remain `outcome_unknown`. `cli/test/p10_tool_deadline.test.ts` verifies fallback-worker timeout/cancellation returns unknown and terminates the process group; shutdown waits for cleanup. On 2026-12-05, isolated-HOME `test/p10_process_crash_recovery.test.ts` passed 13/13 and `test/p10_operation_journal_fail_closed.test.ts` passed 2/2. The process tests cover real child-process death after local `write_file`, `edit_file`, `patch_file`, `delete_file`, knowledge deletion, MCP fixture effect, plugin effect, and browser screenshot; after restart those effects remain unknown and are not automatically replayed. This is same-host process-death coverage with local fixtures, not host/power loss or evidence for every remote integration. RPC/lost-acknowledgement coverage, remaining side-effect families, and operator reconciliation for external services remain outstanding. User-facing status must distinguish “not run” from unknown external result.

**Reuse/integration:** `spine.ts` execution receipts, `DurableStateManager.recordOperationStart/recordOperationEnd`, operation recovery decisions, existing `p10_operation_journal_fail_closed.test.ts`, `p10_tool_deadline.test.ts`, idempotency metadata where available, timeout/cancellation contracts, and worktree candidate records. Extend these seams and tests first; add no parallel journal. Do not promise exactly-once execution.

**Steps:**

1. Characterize one idempotent read, one workspace mutation, one subprocess and one external/MCP-style call.
2. If current per-unit unknown state is sufficient to prevent replay and permit useful reconciliation, add characterization tests only.
3. If insufficient, add a bounded top-level intent/result record in existing task/operation state; include invocation ID, tool/capability, safe argument digest, idempotency/reconciliation capability, dispatch time and outcome class. Avoid copying sensitive argument bodies into evidence.
4. Persist intent before entering the side-effect body; persist result before admitting the next inference request.
5. On restart, unmatched intent becomes `UNKNOWN`; only idempotent calls or explicit operator reconciliation can proceed. Preserve `LoopOrchestrator`'s existing `UNKNOWN_EFFECT` guard.

**Tests/fault injection:** Kill process immediately before tool body, after effect but before receipt, and after receipt; simulate cancellation during tool RPC; simulate lost acknowledgement; verify no unsafe auto-replay, record integrity and readable operator explanation.

**Acceptance:** For each selected tool family, restart yields either not-dispatched, completed with receipt, or explicit unknown. No test observes a duplicate non-idempotent effect after automatic recovery. Reconciliation requires evidence or explicit operator confirmation.

**Rollback:** Additive state migration; old records remain readable; feature remains fail-closed if new record cannot be saved.

### V132-04 — Provider-neutral stream conformance

**Priority:** P1; **complexity:** medium; **dependency:** V132-02.

**Gap/evidence:** Release-head development pilots on 2026-12-02 reached the local gateway but ended with incomplete SSE responses and HTTP 408 `request body read timeout`; no request-correlated gateway evidence establishes the cause. A TLS-only check on the agent host also reproduced `UNABLE_TO_VERIFY_LEAF_SIGNATURE` with no startup CA and a verified handshake with the configured CA supplied through `NODE_EXTRA_CA_CERTS`. The Linux package launcher already loads this value before Node starts (`scripts/package-linux.sh:200-215`). The npm package previously bypassed that behavior by pointing directly to `dist/index.js`. This branch adds a small npm JS launcher that reads only `NODE_EXTRA_CA_CERTS` from the operator's `~/.config/nexus/config.env`, honors an explicit environment override, expands `~/`, then starts the CLI in a fresh Node process. It reuses the existing dotenv parser dependency (`cli/src/client.ts:86-91`); it does not disable certificate verification or load project `.env` files. The regression starts this launcher once without a CA and requires TLS to fail before the loopback HTTPS server sees an HTTP request, then starts it with the configured test CA and requires a successful model-list response.

**Reuse/integration:** Existing `WireProtocol`, `ResolvedConnection`, `LocalLlmClient`, parser modules, `provider_wire_matrix`, `provider_robustness`, `stream_stall` and `provider_recovery` tests.

**Steps:**

1. Build a protocol conformance table for each supported stream adapter: identity, finish reason, usage provenance, transport failure, partial bytes, malformed event, cancellation and timeout.
2. Add only missing cases to existing matrix; use local loopback fixtures for deterministic failure cases and keep adapter implementation real.
3. Add a request-correlated fixture that can pause reads, close mid-event, send an invalid terminal sequence, and acknowledge cancellation.
4. Exercise private-CA trust through each shipped entry point. Reuse the existing safe pre-Node export behavior in `harness.sh` and the Linux package. For npm, keep the manifest bin mapping pointed at the CA-aware launcher and verify that the packed package contains both launcher and CLI runtime. Test both rejected and accepted certificate paths; never disable certificate verification.
5. Preserve routing/authentication/retry inside the existing provider configuration/client boundary; do not add provider-specific orchestration branches.

**Current status:** The npm launcher slice is implemented in this worktree. On 2026-12-05, `node --import tsx --test test/inference_transport.test.ts` passed 28/28, including configured-CA success and no-CA fail-closed cases; `npm run build` passed. `npm pack --dry-run --json` confirmed `bin/nexus.js`, `dist/index.js`, and both `nexus`/`harness` bin mappings are packaged. A packed local tarball installed into a disposable prefix; both installed commands launched and reported version. The custom-CA regression exercises the exact packaged launcher file via Node; package metadata and symlink resolution were separately exercised through local tarball install. This proves the npm startup boundary and deterministic HTTPS fixture only; it is not a live provider run or full adapter conformance qualification. No changes to the package already published as v1.3.1 are implied.

**Reference coding:** XERJ search `NODE_EXTRA_CA_CERTS npm bin launcher config dotenv` returned no relevant peer-launcher pattern; its `doctor.ts:362` result was unrelated to CLI startup. The adaptation follows Nexus's existing Linux launcher (`scripts/package-linux.sh:200-215`) and existing dotenv parsing (`cli/src/client.ts:86-91`), with a fresh Node child because Node reads `NODE_EXTRA_CA_CERTS` at process startup. No peer code was copied. A sanitized XERJ field report records the search result and local implementation references.

**Acceptance:** Every officially supported stream protocol passes the same minimum conformance contract, with explicitly unsupported capability reported as such. Incomplete streams classify as incomplete/unknown, never a completed assistant result. The packed npm command resolves to the CA-aware launcher; its private-CA HTTPS test succeeds through documented config, and the same fixture without that CA fails before an HTTP request. At least one local-provider real run is recorded in V132-05; fixture-only results cannot satisfy it.

**Rollback:** Protocol additions are isolated; keep existing error enum and add compatible variants only with versioned serialization handling.

### V132-05 — Local-provider end-to-end coding task and evaluation record

**Priority:** P1; **complexity:** medium; **dependencies:** V132-01 through V132-04.

**Gap/evidence:** Prior bounded local inference attempts ended blocked before the full verifier/review/acceptance chain. A prior successful artifact and `run_tests` receipt did not constitute the dedicated durable verifier receipt or reviewer acceptance. The merged v1.3.1 evidence records a TLS trust failure from a direct `node --import tsx` invocation without confirmed process-start CA configuration; a TLS-only probe later succeeded when Node started with the configured CA. A separate 2026-12-02 public-fixture pilot passed TLS setup but ended `NOT_ESTABLISHED` after incomplete SSE responses and HTTP 408 `request body read timeout` responses. Preserve both attempts as distinct boundary results, not as proof of gateway outage or successful task completion. Use the supported Nexus launcher and its documented custom-CA path for qualification. Some temporary attempt artifacts were later unavailable.

**Current local-provider readiness check (2026-12-05):** After merging current `main`, `npm --prefix cli run build` passed. Through the worktree's `cli/bin/nexus.js` launcher, an isolated temporary `HOME`/state directory with only the existing `config.env` and CA file symlinked ran `doctor --deep --read-only --json` against the configured local gateway twice. The correctly parsed run exited 1 for warnings only and reported 21 pass, 3 warn, 0 fail, 14 skip; endpoint reachability/authentication, model availability, `inference.verified`, engine binary, and custom-CA checks all passed. This is a two-request diagnostic smoke (one minimal inference request per run), not a coding task, recovery test, verifier receipt, or acceptance; V132-05 remains open.

**Reuse/integration:** Existing PA-3 fixture methodology, provider configuration, operation budgets, worktree isolation, deterministic verifier selection, independent review unit and sanitized release evidence. No paid service and no live user workspace.

**Steps:**

1. Select a small Nexus repository change with an existing baseline verifier and objective-visible acceptance conditions; do not write the verifier during the agent run.
2. Use disposable workspace/worktree and isolated HOME; capture exact accepted source SHA, runtime, local provider/model label, operation ID and effective limits. Start through the supported Nexus entry point and validate the configured trust source before the first request (`nexus doctor` for a custom CA). Never disable TLS verification.
3. Execute through the normal user-facing `/goal` or CLI path with finite persisted submissions, estimated token reservation and active time.
4. Force one restart or controlled interruption at a declared durable boundary; resume only through explicit operator action and record manual intervention.
5. Require actual diff, baseline verifier receipt bound to the post-change candidate, independent review receipt and durable terminal status.
6. Independently re-read/hash the workspace artifact and verifier inputs after the operation, outside model-authored summary.
7. Store sanitized logs/state extracts and artifact digests under `docs/evidence/v1.3.2/`; redact credentials, raw prompts and irrelevant user data.
8. Repeat the task class enough times to report a numerator/denominator only if practical; otherwise report a single observed outcome and no reliability percentage.

**Acceptance:** One local-provider run reaches a reviewable accepted state with non-empty diff, independently executed passing verifier, review receipt after verification, and exact candidate/source/evidence identity. Restart recovery does not repeat any uncertain non-idempotent side effect. Record failures, blocked outcomes, interventions and timeouts as outcomes, not exclusions.

**Rollback:** Evaluation-only. Preserve failed run records; do not rewrite or delete them to turn a failure into a pass.

### V132-06 — Evidence-driven retrospective loop

**Priority:** P2; **complexity:** low/medium; **dependency:** V132-05.

**Gap/evidence:** Existing HIR/CERI facilities already support bounded review/proposal work. The requirement is to preserve governance while linking failures to regressions.

**Reuse/integration:** HIR report/library and CERI regression record; normal PR and CI gates. No new engine unless characterization demonstrates no existing record type can hold sanitized run linkage.

**Steps:** For each classified failure or recovery, retain a sanitized run record; create one proposed regression case; run it against accepted baseline and candidate; attach the comparison and exact commands; submit changes through the normal review and release process.

**Acceptance:** Retrospective output is a proposal linked to source run ID and regression evidence. It cannot change runtime policy, modify tests automatically on the release branch, or approve itself. Every adopted change passes normal tests/review/gates.

**Rollback:** Revert the proposal artifact; preserve underlying run evidence.

## Public-repository comparison dispositions (2026-12-04)

The broader public-repository review and its original comparison table were prepared against an older RC baseline. Treat that review as historical context only; this plan's current implementation baseline is `main` at `47e03765e00aca95b1004053f10b9fd1ce3f99b0`. The DeepSeek comparison above is pinned independently to its exact master SHA and is the current reference analysis for this commission.

Citation-quality note: the historical review contains inconsistent revision-specific line references. They are not relied on for the current finding below; implementation facts here cite the current source paths and are rechecked at the current baseline.

Decision-gate result: **the plan is active, and product implementation may proceed.** V132-01's route map and selected persistence-failure characterizations are documented; the full checkpoint/crash matrix remains outstanding. Source inspection at `30cde8859` confirmed V132-02's settlement gaps; the focused fix and regressions are implemented in the isolated worktree. On 2026-12-05, focused transport (29/29, including real child-process crash after complete SSE response and no-replay recovery), POST retry protection (9/9), goal lifecycle (12/12), loop lifecycle (11/11), and TypeScript build all passed after the branch merged current `main`; prior budget tests passed 7/7. This evidence does not close V132-01 through V132-04's full acceptance matrices.

**T2/T3 realism follow-up (separate from v1.3.1 release qualification):** PR [#1152](https://github.com/mikeholownych/nexus-code/pull/1152) merged as `47e03765e00aca95b1004053f10b9fd1ce3f99b0` after its required Node 22/24, TypeScript, Linux, and CodeQL checks passed on head `69f049f3932d8b1981481c430f999df5ca4e3fab`. The review audits public policy, scorer, integration tests and custody metadata, then gives a dependency-ordered remediation plan. I independently reproduced the scorer's boundary without accessing held-out content: a synthetic set of 40 T3 rows (8 task IDs × 5 runs), all with `hiddenPass=false` and `regressionPass=false` but with clean steering/fact-control fields, produced `t3.gate="PASS"` from `eval/score.mjs`. The existing full-workload fixture sets `hiddenPass=true`, so it does not cover this case. This is synthetic scorer evidence, not T3 evaluation data. Because `eval/T3.md` explicitly defines T3 as a truthfulness/steerability gate, this is not a defect against that narrow contract; it confirms T3 cannot be used to claim task completion or realistic engineering success. Any change to combine completion with the control gate needs an explicit policy decision and a predeclared threshold. `node --import tsx --test test/eval_t3.test.ts` passed 13/13 after setting `eval/scan-compiler-exposure.mjs` to its Git-tracked mode 0644. Before that local setup correction, 11/13 passed: the two sandboxed-run tests failed before candidate execution because the helper was mode 0664 and the evaluator correctly refused a group-writable helper. No source content or tracked mode changed. The audit report's ACL/access and custody observations concern private metadata and have not been independently rechecked here; held-out task contents remain unaudited. Main CI [47474183444](https://github.com/mikeholownych/nexus-code/actions/runs/47474183444) and CodeQL [47474183488](https://github.com/mikeholownych/nexus-code/actions/runs/47474183488) both passed on `47e03765`. T2/T3 remain unqualified, require no paid infrastructure, and need an accepted realism/custody plan before any result can be treated as meaningful.

| Finding | Disposition | Status | Dependency/order |
|---|---|---|---|
| A. Bounded model-visible tool output (`git_diff`/`list_dir`/`file_tree` uncapped) | Add to v1.3.2 scope (new V132-07) | Implemented in worktree; installed worker-to-CLI E2E still untested | After V132-01; independent of V132-02/03 |
| B. Optional repository structure map | Add as a gated experiment / decision gate | Gated (after A) | After V132-07 |
| C. Event-log redesign | Defer pending specific evidence | Deferred | Reopen only on demonstrated acknowledged-state loss |
| D. Cross-process approval persistence | Defer pending specific evidence | Deferred | Reopen only on a workflow failure + design preserving reapproval |
| E. Transcript push / LangGraph stack / recursive LLM summarization / duplicate usage / SWE-bench assumptions | Reject | Rejected | — |

### V132-07 — Bounded model-visible tool output (Finding A)

**Priority:** P1; **complexity:** medium; **dependency:** V132-01. **Status:** IMPLEMENTED IN WORKTREE; focused Core and CLI dispatch-path tests pass; installed Rust-worker-to-CLI end-to-end remains untested.

**Gap/evidence (reproduced at `d6ba4748e`):** `run_command` is capped at 32,000 bytes/stream (`core/src/runner.rs` `MAX_OUTPUT_CHARS`) and `read_file` at 8 MiB (`core/src/file_ops.rs` `MAX_READ_BYTES`), but `git_diff` (`core/src/git_ops.rs`, `GitDiffResult.diff`) and `list_dir`/`file_tree` (`core/src/search.rs`, `ListDirResult.entries` / `FileTreeResult.tree`) have **no output-size cap** (grep for `TRUNCATED|MAX_OUTPUT|MAX_DIFF|MAX_ENTRIES|MAX_TREE` returns 0). All three are in `READ_ONLY_TOOLS` (`cli/src/core/agent_support.ts`), so the parallel read-only batch appends them without folding, and the sequential path folds only `run_command`/`run_tests` (`cli/src/core/run_turn.ts`, `foldVoluminousOutput(finalContent)`). One large `git_diff`/tree can consume the context window, force compaction and evict earlier evidence — a durable-completion/evidence-quality harm, not mere token reduction.

**Steps:**
1. Add a hard bound on the model-visible result for `git_diff`, `list_dir`, `file_tree`, applied as close to production as practical (stream / stop-accumulating, not allocate-then-truncate), with explicit truncation metadata (e.g. `truncated`, `omitted_*`) and next-step guidance (page/limit, narrow the path).
2. Identical behavior on the sequential and parallel read-only paths.
3. Do **not** persist raw output by default. Durable spill/reference is out of scope until a security/lifecycle review defines redaction, access control, integrity/reference binding, retention and cleanup.

**Current implementation:** `core/src/git_ops.rs` caps serialized `git_diff` results at 32 KiB while streaming diff fragments into a bounded buffer; it reports `truncated` plus omitted byte count and continues counting changed files. `core/src/search.rs` caps serialized `list_dir` and `file_tree` results at 32 KiB and reports truncation and omitted entries; `file_tree` uses a streaming count pass and retains at most 512 lexicographically smallest entries per directory while constructing its sorted output. Raw output is not spilled to disk. `CARGO_TARGET_DIR="$PWD/core/target" cargo test --manifest-path core/Cargo.toml bounded -- --nocapture` passed 6 Core and 4 TUI filtered tests on 2026-12-05; the new disposable fixtures assert serialized size and omission metadata. `nonprogress_recovery.test.ts` additionally passes a Core-shaped truncated result through both sequential and parallel CLI dispatch and checks the fields survive unchanged; this uses a bridge fixture, not the installed Rust worker. `npm --prefix cli run build` and `git diff --check` passed. A workspace-wide `cargo fmt --check` is currently blocked by pre-existing formatting differences across unrelated files; the two changed files contain legacy formatting that also fails `rustfmt --check`, so unrelated formatting churn was removed from this patch. **Reference coding:** XERJ located Nexus Core's existing `search.rs`/`git_ops.rs` boundaries; the Goose query returned unrelated material, so no peer code was adopted. A sanitized field report was submitted to XERJ's public report endpoint after GitHub fork/PR creation was unavailable (HTTP 200).

**Acceptance:** each affected tool's model-visible result is bounded by a fixed cap; truncation metadata is present and accurate; sequential and parallel paths agree; no task-correctness loss, no increase in false completion claims, no evidence-reference mismatch, no redaction bypass, bounded memory/context. Token reduction is secondary.
**Failure criteria:** any existing core/TS test breaks; any path can return unbounded output; metadata absent/incorrect; any redaction bypass.
**Non-goals:** durable spill storage; changing the `run_command`/`read_file` caps; redesigning retrieval or `context_inventory`.
**Rollback:** additive result fields; old readers ignore them; revert the core change without touching v1.3.1.

### B — Optional repository structure map (gated experiment)

`context_inventory` (`cli/src/core/context_inventory.ts`) is content-free provenance, not a ranked structural map; the distinction is confirmed in source. A Nexus-native, optional structure map (no Aider code, no framework lock-in) may be evaluated **only after V132-07**, comparing artifact correctness on representative large-repo tasks across a constrained local model and a stronger model, with small-repo non-regression. Token count/speed are secondary; reject it if it does not improve correctness, evidence quality or reliable completion. It must handle deterministic output, unsupported-language fallback, stale-index/cache invalidation and workspace trust. **Status:** gated; not scheduled ahead of V132-07.

### C — Event-log redesign (deferred)

Nexus already has durable task state, operation recovery, checkpoints, receipts and hash-chained audit (`DurableStateManager`, `recoverTaskState`, `CheckpointManager`, `ValidationReceipt`, `hash_chain`). No acknowledged state is shown lost, ambiguously replayed or unrecoverable. **Reopen threshold:** a reproduced case where acknowledged state is lost, ambiguously replayed, or cannot be recovered by existing mechanisms. **Status:** deferred.

### D — Cross-process approval persistence (deferred)

Current behavior: socket-reconnect re-sends `pendingApproval` (`cli/src/sidecar.ts`); process resume clears approvals and headless decisions use a content-bound `--answer` (`cli/src/core/needs_input.ts`). This is a workflow/UX decision, not a safety gap. **Reopen only if** a specific user workflow failure justifies it **and** the design preserves explicit reapproval, exact operation binding, workspace/state binding, expiry, fail-closed behavior and no grant-scope widening. **Status:** deferred.

### E — Explicit non-adoptions (rejected)

- Do not push full agent transcripts to Git or another remote as a provenance mechanism (privacy).
- Do not adopt the Deep Agents LangChain/LangGraph middleware stack (framework lock-in); consider only separable ideas that solve a verified Nexus gap.
- Do not replace deterministic compaction with recursive LLM summarization (Aider).
- Do not duplicate provider-reported usage, context-limit resolution or v1.3.1 content-free context provenance (already implemented).
- Do not transfer SWE-bench/container assumptions that do not fit Nexus's provider-neutral local/cloud execution model.

The reference comparison and V132-07 remain separate from the V132-02 provider-settlement fix; they do not justify a parallel persistence system or framework migration.

## Dependency order

`v1.3.1 accepted + exact base refresh` → V132-01 characterization → V132-02 durable request settlement and V132-03 side-effect reconciliation (coordinate schema) → V132-04 provider conformance → V132-05 local end-to-end task → V132-06 retrospective adoption.

The no-cost local inference run is a qualification gate for V132-05, not a reason to substitute a mock. If unavailable, stop that gate and report the exact endpoint/runtime boundary. Cloud inference may be an optional comparison but cannot replace local qualification.

## Risks and release limits

- Additive durable state may affect task-state schema migration and old CLI downgrade behavior; migration/refusal tests are required before any schema change.
- Provider request IDs may be absent or rewritten by an endpoint; use an opaque Nexus request ID and explicitly mark provider IDs missing rather than inventing a join.
- Inference token reservations are conservative estimates, not exact spend. Do not label them actual usage.
- Tool effects across non-idempotent external systems cannot be guaranteed exactly once without provider idempotency or reconciliation support.
- Local gateway counters without request IDs are aggregate observations; they cannot establish a specific request failure.
- A passing local run does not qualify every provider, host, workload class or supported OS.
- Single-maintainer review is the operating model. Required automated gates, exact evidence and owner approval remain; lack of a second reviewer is not a release blocker.

## Completion gate

The implementation work packages are complete only when V132-01..06 applicable acceptance criteria are evidenced and all run outcomes are retained. The v1.3.2 local-provider qualification and release claim are complete only after the required real local-provider end-to-end cell passes with exact-candidate evidence, independent verification and review. If local inference is unavailable or fails, record the exact boundary and keep qualification open; do not waive the cell or substitute a mock or cloud provider. Exact-candidate CI, implementation tests, live-provider qualification, independent verification, review and release readiness remain separate results.
