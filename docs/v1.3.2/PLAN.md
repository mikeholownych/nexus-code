# Nexus Code v1.3.2: Durable Completion Plan

**Status: DRAFT / DEFERRED.** The plan began against provisional v1.3.1 candidate `271bcd8de92c6c5a9147bdd91fadae47a042826f` and was refreshed against release source `4059a47a4e03fb767f187ae192d3149fc9cf06d0`, forwarded to `main` at `5602c2a2e8cbc0d02fa1d484c716ae404428f20f` by PR #1084. Exact-main CI `46821970208` and CodeQL `46821970196` passed. Tag `v1.3.1-rc.1` points to main and its Release workflow `46823591675` succeeded; the RC prerelease was published 2026-12-02 07:05 UTC. Release branch commit `8d1fc8be74f1ecddff0652a60b351c925f6ed3b8` (PR #1085) added RC artifact validation, and remains ahead of main pending the authorized release-forward step. I independently verified the downloaded archive checksum and GitHub provenance, then passed the package and installer smoke scripts against the exact RC artifact. These are artifact and packaging results, not local-provider qualification or exact-RC product acceptance. The original PA-3 T2/T3 work began on this host. The committed manifests and custody reports remain in the repository. Metadata-only checks confirm `/home/mike/nexus-heldout-v2`, `/home/mike/nexus-heldout-t3`, and `/home/mike/nexus-heldout-v2-quarantine` exist; all are `root:root`, mode `0700`, and inaccessible to UID 1000. Their corpus identity, integrity, and current custody acceptance remain unverified. T2/T3 uses the local E4 gateway and requires no paid service. No corpus contents were opened and no access controls were changed. Implementation remains deferred until the owner identifies the accepted v1.3.1 baseline. No source or test changes are included here.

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

## Work packages and dependencies

### V132-01 — Baseline refresh and boundary characterization

**Priority:** P1; **complexity:** medium; **dependency:** v1.3.1 accepted and landed.

**Gap/evidence:** The existing operation admission and unknown-outcome controls are strong, but prior PA-3 attempts include invalid budget setup, provider stream loss, core RPC failure, phase ownership and verifier-binding failure. We need a current baseline and a reproducible boundary map before changing implementation.

**Reuse/integration:** `docs/releases/v1.3.1-READINESS.md`, PA-3 acceptance records, `OperationStore`, provider recovery, existing `p10_*_recovery` and workflow tests.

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

**Gap/evidence:** Local-provider stream loss has been observed. Current provider dispatch records reservation, dispatched/pending state and unknown outcome, but the durable join among operation/unit, provider/model, request identity, terminal result and task checkpoint must be validated across restart. A separate temporary HTTPS probe confirmed a result-classification mismatch at candidate `271bcd8`: TLS validation failed before the server received an HTTP request and the typed failure was `execution=NOT_EXECUTED`, yet `LocalLlmClient` settled the durable admission scope as `unknown` because it chooses settlement from `dispatchMarked` before classifying the transport error. The probe reproduced the streaming path (`cli/src/client.ts:2106-2111`); source inspection found the same settlement pattern in non-streaming and native paths (`client.ts:1932,2312`). The `client.ts` file is unchanged between that candidate and release head `4059a47a`, so the gap remains in landed source. Those three paths still need adversarial settlement tests. The classifier is at `cli/src/core/provider_recovery.ts:138-144`; the unknown counter is at `cli/src/core/operation_runner.ts:781-785`. The existing TLS test checks typed classification and no retry, but not enclosing admission settlement (`cli/test/inference_transport.test.ts:327-349`).

**Reuse/integration:** `OperationRunner` admission callbacks, `LocalLlmClient`, provider recovery controller, task-state persistence, existing request/receipt records and `p10_provider_crash_recovery.test.ts`. Do not add an independent retry subsystem.

**Steps:**

1. Add a minimal sanitized attempt record or extend existing state only if V132-01 finds a missing durable join. Record operation, unit, attempt ordinal, opaque request ID, provider/model identity, dispatch state, finish/error class and usage provenance; never store credentials or full prompt content in the record.
2. Persist dispatch intent immediately before network dispatch. On fetch rejection, classify first, then settle the admission outcome from that same typed result: `NOT_EXECUTED` is a known no-send outcome; `UNKNOWN` remains unknown. Keep conservative submission/token reservations charged unless a separate, explicit budget policy proves a refund is safe.
3. Ensure a terminal response is durably attached to the step before a later model request is allowed.
4. Keep unknown outcomes charged; no automatic retry after partial bytes unless the adapter contract proves the provider rejected execution before generation.
5. Ensure retry count/backoff is finite and shares the persisted operation submission cap across nested/resumed work.
6. Inject state-save failure before intent and before result settlement; both must stop safely and produce truthful user-facing status.

**Tests/fault injection:** Kill child process before dispatch, after dispatch, mid-stream, after finish frame, after settlement before task save; inject TLS validation failure, DNS/connect-never-completed failure, network timeout, malformed event, cancellation and persistence failure; restart and inspect operation/task files. Exercise the non-streaming, streaming and native request paths. With a loopback HTTPS server and private test CA, assert each path receives zero HTTP requests, surfaces `NOT_EXECUTED`, and does not count an unknown outcome. Separately drop a response after accepting the HTTP request and assert each applicable path remains unknown. Verify no false success or silent replay.

**Acceptance:** Each attempt is exactly one of not-dispatched, dispatched/unknown, response-received-unsettled, settled-success, settled-failure, or safely-retryable with documented proof. Across non-streaming, streaming and native request paths, a transport classification of `NOT_EXECUTED` cannot increment the operation's unknown-outcome counter; genuinely uncertain post-dispatch failures still do. Submission/token reservations remain within the documented budget semantics. No resume submits beyond persisted caps. No incomplete response is accepted as success. Durable evidence joins request to operation and outcome.

**Rollback:** Preserve old reader compatibility; additive versioned optional fields with migration tests; downgrade must refuse newer schema without overwriting it.

### V132-03 — Side-effect intent and reconciliation

**Priority:** P1; **complexity:** high; **dependency:** V132-01; coordinate with V132-02 state representation.

**Gap/evidence:** Release source now has tested fail-closed behavior at selected tool boundaries. `cli/src/core/spine.ts:652-708` converts timeout/cancellation/`outcomeUnknown` into an `UNKNOWN` execution receipt and treats possible workspace mutation as a candidate change. `cli/test/p10_operation_journal_fail_closed.test.ts` verifies a mutating call is not dispatched when its start journal cannot be written, and that when `write_file` takes effect but the end journal fails, the receipt and recovered task remain `outcome_unknown`. `cli/test/p10_tool_deadline.test.ts` verifies fallback-worker timeout/cancellation returns unknown and terminates the process group; shutdown waits for cleanup. These tests cover important local-file and subprocess cases, but not every top-level side-effect family, RPC loss, host restart, or external/MCP ambiguity. The user-facing status must distinguish “not run” from unknown external result.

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

**Gap/evidence:** Release-head development pilots on 2026-12-02 reached the local gateway but ended with incomplete SSE responses and HTTP 408 `request body read timeout`; no request-correlated gateway evidence establishes the cause. A TLS-only check on the agent host also reproduced `UNABLE_TO_VERIFY_LEAF_SIGNATURE` with no startup CA and a verified handshake with the configured CA supplied through `NODE_EXTRA_CA_CERTS`. The Linux/source launchers export this value before Node starts, but the npm `bin` points directly to `dist/index.js`; the test suite only proves explicitly passing the CA in a spawned child environment, not the installed npm launch path.

**Reuse/integration:** Existing `WireProtocol`, `ResolvedConnection`, `LocalLlmClient`, parser modules, `provider_wire_matrix`, `provider_robustness`, `stream_stall` and `provider_recovery` tests.

**Steps:**

1. Build a protocol conformance table for each supported stream adapter: identity, finish reason, usage provenance, transport failure, partial bytes, malformed event, cancellation and timeout.
2. Add only missing cases to existing matrix; use local loopback fixtures for deterministic failure cases and keep adapter implementation real.
3. Add a request-correlated fixture that can pause reads, close mid-event, send an invalid terminal sequence, and acknowledge cancellation.
4. Exercise private-CA trust through each shipped entry point. Reuse the existing safe pre-Node export behavior in `harness.sh` and the Linux package; for npm, either provide an equivalent shell launcher or state the shell environment requirement clearly. Test the installed command, not only a direct `LocalLlmClient` child with a hand-constructed environment. Never disable certificate verification.
5. Preserve routing/authentication/retry inside the existing provider configuration/client boundary; do not add provider-specific orchestration branches.

**Acceptance:** Every officially supported stream protocol passes the same minimum conformance contract, with explicitly unsupported capability reported as such. Incomplete streams classify as incomplete/unknown, never a completed assistant result. The installed npm command passes a local HTTPS fixture signed by the configured private CA through its documented setup path; the same test without that CA fails verification before an HTTP request. At least one local-provider real run is recorded in V132-05; fixture-only results cannot satisfy it.

**Rollback:** Protocol additions are isolated; keep existing error enum and add compatible variants only with versioned serialization handling.

### V132-05 — Local-provider end-to-end coding task and evaluation record

**Priority:** P1; **complexity:** medium; **dependencies:** V132-01 through V132-04.

**Gap/evidence:** Prior bounded local inference attempts ended blocked before the full verifier/review/acceptance chain. A prior successful artifact and `run_tests` receipt did not constitute the dedicated durable verifier receipt or reviewer acceptance. The merged v1.3.1 evidence records a TLS trust failure from a direct `node --import tsx` invocation without confirmed process-start CA configuration; a TLS-only probe later succeeded when Node started with the configured CA. A separate 2026-12-02 public-fixture pilot passed TLS setup but ended `NOT_ESTABLISHED` after incomplete SSE responses and HTTP 408 `request body read timeout` responses. Preserve both attempts as distinct boundary results, not as proof of gateway outage or successful task completion. Use the supported Nexus launcher and its documented custom-CA path for qualification. Some temporary attempt artifacts were later unavailable.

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
