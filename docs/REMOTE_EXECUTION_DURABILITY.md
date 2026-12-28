# NXE durable execution goal

This is the persistent implementation and acceptance record for PR #1672.
Keep the goal open until each gate has its own evidence. The existing PR
targets v1.4.2. On 2026-12-27 the owner explicitly included NXE in v1.4.2,
superseding the earlier separate-milestone decision. Later that day the owner
approved merging this PR into `release/v1.4.2` once its required checks pass and
every review point is settled. Tagging and publishing stay with the owner.

## State transitions

The following are local Nexus states, not EC-1 messages. The operation store
lock serializes cooperating writers on one host and filesystem. It supplies no
remote fencing or distributed lock. Provider lease enforcement remains required.

| From | Actor and precondition | Durable evidence and next state | Restart and cancellation |
| --- | --- | --- | --- |
| Requested | Nexus canonical admission and approval | No execution evidence until authorized | Reevaluate authority |
| Authorized | Nexus, exact binding and current constraints | Persist intent with request hash and lease | No submission on write failure |
| Intent | Dispatcher, exclusive store transition | Record unique owner and submission-possible before invoking transport | Compete for the same transition only after fresh authorization |
| Submission-possible | Recorded owner, fresh authority and deadline | Invoke once; record bound provider observation | Restart reconciles only, never resubmits |
| Submission-possible | Owner proves invocation never began and authority failed | Record denied-before-submit | No external effect established |
| Submission-possible | Recovery or dispatcher, authenticated status required in production | Accepted or running, terminal observed, or unknown effects | Missing status remains unknown; ownership cannot be reassigned |
| Accepted / running | Bound provider observation, current epoch | Advance monotonically to running or terminal observed | Stale observations cannot regress state |
| Cancellation requested | Nexus, bound existing operation | Await cleanup confirmation | Cancellation alone proves no cleanup or absence of effects |
| Terminal observed | Nexus receipt verifier | Receipt pending, then verified or failed completion | Never repeat execution to obtain a receipt |
| Any uncertain state | Nexus recovery | Record reconciliation required and bounded reason | No automatic replay or fallback |
| Conflicting terminal observations | Nexus recovery | Preserve first terminal observation and record conflict | Block acceptance until independent reconciliation |

A receipt is execution evidence. Existing Nexus verification and acceptance
remain authoritative. Local state cannot authenticate a worker, prove cleanup,
or establish exactly-once external effects. No production route is installed.

## Evidence gates

| Gate | Status | Evidence required |
| --- | --- | --- |
| Baseline assessment | VERIFIED | PR and release refs, source review and independent read-only assessment |
| Durable restart | VERIFIED | Separate dispatcher and recovery processes against OperationStore with fake transport |
| Concurrent dispatch | VERIFIED | Competing processes and deterministic barriers for the local store |
| Canonical authority | PARTIALLY VERIFIED | Offline canonical admission, confirmation and budget tests; production dispatch remains unconnected |
| Provider fencing | BLOCKED | Agreed provider enforcement and fixtures |
| Receipt authentication | BLOCKED | Agreed signature and identity contract |
| Artifact transfer | BLOCKED | Authenticated scoped transfer and confinement |
| Independent verifier isolation | BLOCKED | Separately qualified read-only profile |
| EC-1 interoperability | BLOCKED | Immutable contract, shared behavioral fixtures and provider qualification |
| Installed qualification | NOT ESTABLISHED | Installed artifact evidence |
| Live worker qualification | BLOCKED | Owner-approved scope and qualified worker |
| Production readiness | NOT ESTABLISHED | All applicable gates and owner release decision |

## Baseline findings

| Finding | Impact and disposition |
| --- | --- |
| NXER-01 | Remediated in RemoteExecutionStore. A locked, synced claim grants one local dispatcher authority. Existing intents require explicit fresh authorization to resume. |
| NXER-02 | Remediated. Monotonic phases, bounded observations, sticky conflicts and cancellation, and guarded publication reject stale ordinary saves. |
| NXER-03 | Remediated for process crash recovery. A killed dispatcher records a fake external effect; a new process reconciles without submitting again. Power-loss testing remains unperformed. |
| NXER-04 | Internal policy digest resolves effective resources, network, artifacts, output and deadline. Canonical authority rechecks candidate, role, tools and sandbox. Provider enforcement and EC-1 encoding remain blocked. |
| NXER-05 | Remediated for the offline boundary. Pre-submit denial is distinct from submission-possible. Lost replies reconcile without replay. Cancellation remains uncertain; repeat delivery requires an explicitly idempotent transport. |
| NXER-06 | Prior automated XERJ report reportedly included a local path. The incident-specific outbound payload and recipient cannot be independently established from repository evidence. Offline synthetic probes show explicit report fields can echo private values. Use generic allowlisted fields, disable autofill and inspect dry-run output. Native XERJ must enforce redaction at its submission boundary. Do not reproduce the path. |
| NXER-07 | Resolved by explicit owner scope change on 2026-12-27. Include NXE in v1.4.2 and keep that target. Later that day the owner approved merging this PR into `release/v1.4.2` once its required checks pass and every review point is settled. Tagging and publishing stay with the owner. |

## EC-1 compatibility

The companion PR #68 at `150d6edf9ef8b81fd888d72cb10abecc4692ad8f`
proposes EC-1 v1.0.0. It has no agreed immutable consumer pin. Its review
flags canonical ordering and vectors, schema-valid negative fixtures,
request and receipt bindings, idempotency, artifact fetch and fixture digest
reproduction. Transport, trust and signature format, retention and lease bounds
remain unresolved. Schema validation alone cannot qualify behavior.

| Area | Nexus evidence | Provider dependency |
| --- | --- | --- |
| Encoding and identity | Local hash only | Agreed domain separation and shared vectors |
| Idempotency and fencing | Local durable claim implemented | Atomic provider admission, lease fencing and replay rejection |
| Cancellation and status | Local uncertainty handling implemented | Durable cleanup and retention semantics |
| Receipts and artifacts | No authenticated adapter | Signed bindings, integrity, access and bounds |
| Versions and errors | Internal only | Negotiation, taxonomy and negative behavior fixtures |
| Trust and isolation | No live route | Scoped credentials, authenticated endpoint and independently qualified profiles |

## Reference coding and privacy

XERJ lexical searches used `session cancellation abort recovery` with
`opencode` and `session persistence retry cancellation` with `goose`.
Search results did not identify their indexed revisions. Separately inspected
OpenCode `f843ad66500c69e8238cb68542367836b12ab83a` (MIT),
`packages/cli/src/acp/turn.ts:419`, separates interrupt from turn wind-down.
Goose search returned `crates/goose/src/acp/provider.rs` and
`crates/goose-roaming/src/directory.rs`. The prior independently inspected
Apache-2.0 revision and limitations are recorded in the remote execution plan.
Adopt explicit cancellation ownership and observed state, using the existing
Nexus operation lock and persistence conventions. Peer code provides no
distributed fencing proof. No peer code was copied.

XERJ submission can open a public PR or use an external HTTP fallback.
The previous session reported HTTP 200 after fallback and a path included in
an automatically populated field. The exact payload is not retained here.
Synthetic offline tests found explicitly supplied paths and token markers
are echoed in report fields. Avoid autofill and private input. Native XERJ
needs submission-time validation and tests for generated filenames, commands
and body content. No incident path is included in this record.

## Implementation boundaries and qualification

The internal adapter uses the existing OperationStore and its cooperative
single-host lock. Local schema 27 remains the default. An operation containing
remote evidence upgrades to schema 28 and cannot be downgraded by an ordinary
save. The transition and directory are synced before dispatch ownership is
returned. Directory sync errors stop dispatch even if publication already
occurred. Filesystem and hardware guarantees still apply.

The adapter must run outside driveOperation's non-reentrant operation lock.
The isolated runner opts into the journal internally and shares the publication
guard without recursively acquiring its driver lock. No production route, option
or live transport is installed. Local parent operation
identity scopes the journal. Provider-side global idempotency and fencing
remain mandatory. An owner that may have invoked transport is never replaced
by another submitter. Concurrent candidate changes after the final check still
require immutable candidate transfer and provider enforcement.

A cancellation request persists before transport invocation. Delivery can be
retried only when a transport explicitly guarantees bound cancellation is
idempotent. A missing response never establishes cleanup. A terminal report
requires independent receipt qualification and cannot accept a goal.

## NXE work packages

| Package | Status | Evidence and remaining work |
| --- | --- | --- |
| NXE-01 | PARTIALLY VERIFIED | Internal discovery, policy resolution and binding tests. No installed configuration or transport. |
| NXE-02 | PARTIALLY VERIFIED | Canonical authority and approval exercised offline. The isolated runner seam has no production routing. |
| NXE-03 | BLOCKED | Metadata planner exists. Authenticated transfer, confinement and conflict application remain unqualified. |
| NXE-04 | PARTIALLY VERIFIED | Local durable claim, monotonic evidence, cancellation and separate-process recovery tests. Provider fencing remains blocked. |
| NXE-05 | BLOCKED | No authenticated browser session or graphical transport. |
| NXE-06 | BLOCKED | Terminal observations require receipt validation. Independent verifier isolation and authenticated receipts are unimplemented. |
| NXE-07 | NOT ESTABLISHED | No user-facing remote option, diagnostics or telemetry qualification. |
| NXE-08 | PARTIALLY VERIFIED | Offline fake transport and process tests only. Installed and live qualification remain blocked. |

## Privacy incident disposition

The prior report was generated by XERJ feedback autofill and reportedly
submitted through its HTTP fallback with status 200. Its exact payload and
recipient-side retention are unavailable. A path was reported exposed; the
path is intentionally omitted. Synthetic probes showed that supplied private
fields can be echoed. Native XERJ needs validation at the submission boundary
for generated fields and external fallback. Nexus now provides
`node scripts/preview-xerj-feedback.mjs` for a fixed public-field preview in
a throwaway home. It validates the preview against fixed public fields and rejects unexpected
lines. The commands that XERJ generates after `# Ready-to-run` must equal the fixed public template in that
script; anything else is refused. Synthetic tests cover paths, hostnames, email, IP and token markers.
The script cannot validate a separately generated outbound payload and offers
no submission mode. Native XERJ must enforce validation before transmission.
A generic
no-autofill report was separately submitted in this session and returned HTTP
200. No incident path was sent in that report.

## EC-1 decisions and blocked cells

| Decision | Current disposition |
| --- | --- |
| Contract pin and canonical vectors | BLOCKED pending immutable agreed specification and independently reproduced vectors |
| Version, errors and identity fields | NOT ESTABLISHED pending negotiated schemas and negative fixtures |
| Lease, replay and status retention | BLOCKED pending provider behavioral conformance |
| Cancel delivery and cleanup | NOT ESTABLISHED pending idempotency and termination semantics |
| Authentication and scoped credentials | BLOCKED pending trust model and implementation; mTLS is approved |
| Receipts and artifacts | BLOCKED pending authenticated binding, integrity and access rules |
| Verification isolation | BLOCKED pending independently qualified read-only profile |

The proposed companion contract is provisional. Internal Nexus hashes are
not an EC-1 wire encoding. No live interoperability or production support is
established. The single next test slice is shared behavioral fixture execution
against an immutable agreed contract and a separately qualified provider.

## Independent review dispositions

| Review area | Finding and disposition |
| --- | --- |
| Durable state | Ordinary saves could publish after a newer claim. OperationStore now validates and publishes under its state-store guard; stale snapshot tests exercise this exclusion. |
| Durable state | A claim needed file and directory sync before granting dispatch. The adapter now syncs both and rejects directory-sync failure. |
| Concurrency | Lost cancellation delivery could suppress later cancellation. Retry requires an explicitly idempotent bound cancellation transport. Non-idempotent delivery remains unresolved. |
| Authority | Budget persistence could outlive approval or candidate validity. Dispatch rechecks canonical authority after reservation and reads the final journal state synchronously. |
| Authority | A successful progress callback could be a no-op. Budget reservation requires a durable owner and reads the saved invocation count back. |
| Security | Cancellation could reach a repointed endpoint. Identity is rechecked after journal persistence and before invocation. |
| Test integrity | A new object in the parent did not prove restart. A separate recovery process now reconciles after the dispatcher is killed. |
| Privacy | Preview and submission could generate different payloads. The preview helper accepts fixed fields and has no submission mode. Native XERJ still requires a submission-boundary fix. |
| Release accuracy | The earlier release-plan exclusion conflicted with the owner decision. Both plan references now record the explicit scope change. |

## EC-1 interoperability evidence

The companion specification at revision
`150d6edf9ef8b81fd888d72cb10abecc4692ad8f` remains proposed. Its
`docs/specs/ec-1-canonical-encoding.md` section 6 gives the empty-string
SHA-256 for `{}` and an incorrect digest for the two-member object.
Independent UTF-8 SHA-256 calculations give
`44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a`
and `43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777`
for `{}` and `{"a":1,"b":2}` respectively. The proposed UTF-8 key sort
also differs from RFC 8785 UTF-16 ordering for some keys. These issues and
the remaining trust questions were reported in the companion PR coordination
thread. The client does not consume the proposed encoding.

| Companion fixture area | Local evidence | Shared behavioral conformance |
| --- | --- | --- |
| Incompatibility, authorization, stale discovery | Internal discovery and authority tests | BLOCKED |
| Duplicate and changed key, lost reply, restart | Local store and fake transport process tests | BLOCKED |
| Expired lease and fencing | Local binding mismatch rejection | BLOCKED |
| Cancellation race, unknown effects | Local cancellation and terminal conflict tests | BLOCKED |
| Truncation and artifact isolation | No authenticated artifact transport | BLOCKED |
| Receipt tamper and candidate or policy mismatch | Local request and candidate binding tests | BLOCKED |
| Read-only enforcement | Canonical local admission tests | BLOCKED |
| Versions, errors, authentication | No agreed transport or wire pin | BLOCKED |

Local tests do not establish provider-side lease enforcement, durable remote
retention, cryptographic receipts, or cross-session artifact isolation.

## Prior skipped tests

The earlier unit-tier run reported seven skips. Six are native Seatbelt
checks in `cli/test/sandbox_profiles.test.ts:515,553,673,735,833,884` and
require macOS or its sandbox executable. The seventh is the real-sandbox
DR19 evaluator case in `cli/test/evaluator.test.ts:267`, intentionally
excluded from the unit tier. Full-suite and hosted macOS outcomes are tracked
separately. None of these skips was added for NXE.

### Additional durable ownership reference

An independent checkout of etcd
`f85a0b355cd1fc7a80dd6bc58e0ecde7e41262c1` is Apache-2.0.
`client/v3/concurrency/mutex.go:111` uses a transaction and creation
revision for lock ownership. At `:96` it checks that the session key still
exists after waiting. `client/v3/concurrency/session.go:106` distinguishes
stopping keepalive from revoking the lease. These patterns support explicit
ownership and uncertainty about cleanup. Nexus uses its existing local store
lock and never claims etcd-style distributed fencing. No code was copied or
dependency added.

The XERJ autoindex attempt for this additional public reference stayed in
the starting phase with zero items for 120 seconds and was stopped by its
owned PID. The local XERJ service remained responsive to its HTTP health
probe. The reference was inspected directly at the revision above as the
documented fallback. Earlier XERJ lexical searches and separately inspected
revisions are recorded in the reference coding section.

## Qualification evidence

The merged source revision `56bcd3f4e239f7c426b42830355f7ee92f219ade`
includes release head `1fe38b52fb82b18241ee0aa780369d265d822fc6`.
The [hosted run](https://github.com/mikeholownych/nexus-code/actions/runs/52177599785)
completed successfully at that source revision. Both Node test matrices,
Linux x86_64, macOS arm64, diff coverage, TypeScript and security checks
succeeded. The retry jobs were skipped because the primary macOS job passed.
This is source qualification, and establishes no installed or live worker gate.

With isolated HOME and XDG directories, an isolated Cargo target, and matching
built binaries, `make build`, `make lint`, `make security-scan`,
`make audit` and `make sbom` all exited 0 on the merged source.
The audit reported zero vulnerabilities and the CycloneDX document validated.

The focused Node 24 run passed 245 tests without skips. The equivalent Node 22
run reported 229 passes and 16 cancellations following a pending promise in
the semantic-conflict suite. Running
`node --import tsx --test test/operation_semantic_conflict.test.ts`
separately on Node 22 passed all 17 tests. Earlier focused runs on the prior
source revision passed 127 tests on each Node version without skips.

The local `make test-ci` attempt at
`449d3eeb0d86d5fbee07f6fc436feaa8d00d6e61` reached its 5400-second
limit. Its Rust tests passed, and the CLI run reported failures in the progress
stress test, TUI launch check, pinned evaluator configuration and npm sandbox
inspection. This run is incomplete and is not a local full-suite pass.
After merging the release changes, matching installed binaries and a publicly
traversable temporary copy of the trusted Node/npm runtime were used without
changing sandbox policy. The following separate runs passed without skips.

- `node --import tsx --test test/code_evaluators.test.ts test/doctor.test.ts test/readonly_command_paths.test.ts` passed 138 tests on Node 24.
- `node --import tsx --test --test-name-pattern='a progressing objective runs beyond 300 steps' test/compaction_continuity.test.ts` passed the selected stress test on Node 24 in approximately 626 seconds.

The hosted source run supplies the full-suite and cross-platform evidence.
No local macOS execution or live inference was performed.

## Approved architecture and cancellation ordering

The owner approved bounded HTTPS JSON, mutual TLS, Ed25519 receipts,
configurable 30-day event retention and renewable one-hour leases by default.
These decisions remove the architecture-selection blocker. The contract,
canonicalization, implementation and interoperability remain unqualified.

NXER-09 remains BLOCKED for provider fencing. A separate process can persist
cancellation after the last local read and before submission. The deterministic
runner test demonstrates the race with and without a fake provider tombstone.
Provider admission must atomically check a durable cancellation tombstone bound
to the operation, attempt, endpoint and lease. Lost acknowledgements preserve
uncertainty. Duplicate cancellation must be idempotent, stale cancellation must
be rejected, and cancellation after completion must preserve terminal evidence.
A restart must retain the tombstone or establish an equivalent fence.

NXER-10 is PARTIALLY VERIFIED. The isolated runner test exercises the existing
operation driver and journal under its driver lock. Production routing remains
disabled. Candidate identity is a point-in-time Git check. Ignored files are
excluded, and a candidate may change after the check. A qualified provider must
execute an immutable scoped snapshot with explicitly bound inputs before any
candidate-bound execution claim is made.

## Permanent mutation qualification

See [Critical mutation testing](CRITICAL_MUTATION_TESTING.md). The initial
registry has 30 required cases and three future blocked controls. The first
complete run on `922f4688194d33b560ef15aefe082256a73b1f2a` killed 27 and
survived D05, D06 and A09. The stale publication test now exercises a fenced
write, the file-sync mutation targets the actual durable writer and the final
authority test reaches the last recheck. An equivalent wrapper removal was
replaced with a defect in the actual file synchronization path. The final
qualification result must be read from the exact-head CI artifact. A11, added
after review, caches an approval that arrives after cancellation: the registry
now has 31 required cases.

NXER-12 preserves the earlier incomplete local full-suite run separately from
hosted CI. The focused Node 22 and 24 runs reported 245 passing tests after
targeted reruns at the earlier reviewed revision. Hosted run 52180032126 is
separate evidence for its own head. Neither establishes a complete local
full-suite pass for a later commit.

NXER-13 remains unresolved upstream. A fixed-field, no-autofill preview was
reviewed before the same explicit public fields were submitted. The HTTP
fallback returned 200. No private values were supplied. Native submission
validation is still needed before automated autofill can be considered safe.

XERJ searches `mutation test subprocess exit assertion` with `opencode` and
`test process timeout cancellation` with `goose` returned lexical passages
without indexed revisions. Separately inspected OpenCode
`f843ad66500c69e8238cb68542367836b12ab83a` (MIT)
`packages/core/test/plugin/permission-assert.test.ts:15` separates permission
outcomes. Goose `250d77def390b48065d22aa8841e1404361b69d8` (Apache-2.0)
provides process and session cancellation context. The search hit
`crates/goose/src/acp/provider.rs:2456` was unavailable for separate file
inspection. No code was copied. The harness independently uses structured
test outcomes and rejects unrelated failures. No document text was sent for
reranking. The field report used fixed public fields with autofill disabled.

## Review after release reconciliation

Independent read-only review of the release merge identified three additional
issues. Their dispositions follow.

| Finding | Disposition and evidence |
|---|---|
| Late operator approval | Remediated. The bounded authorization signal reaches the confirmation handler. An answer after cancellation cannot enter the approval cache or reach confirmation side effects. The canonical authority test exercises a late answer. |
| Goal publication racing remote intent | Remediated. Goal journal, progress and seal publication hold the same state-store guard across read and write. A separate-process test pauses publication after the read and attempts a remote intent under the guard. |
| Private repository in preview instructions | Remediated. The preview accepts only the fixed public command template and rejects additional or altered instructions, including GitHub repository URLs. Native XERJ submission enforcement remains unresolved. |

The initial regression run against the merge reproduced all three findings.
The competing-claim worker also encountered a state-store busy refusal under
load. The test worker now retries only the lock-acquisition refusal and still
requires exactly one successful claim. The A01 mutation anchor was updated to
preserve the cancellation guard while removing final admission. The full
mutation gate must qualify that anchor on the exact committed head.
