# NXE durable execution goal

This is the persistent implementation and acceptance record for PR #1672.
Keep the goal open until each gate has its own evidence. The existing draft
targets v1.4.2. On 2026-12-27 the owner explicitly included NXE in v1.4.2,
superseding the earlier separate-milestone decision. The PR remains a draft.
No merge or release is authorized.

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
| NXER-07 | Resolved by explicit owner scope change on 2026-12-27. Include NXE in v1.4.2, retain the existing draft target and leave merging and release unauthorized. |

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
No production route, option or live transport is installed. Integration with
the outer operation runner remains a prerequisite. Local parent operation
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
| NXE-02 | PARTIALLY VERIFIED | Canonical authority and approval exercised offline. No production routing or outer runner integration. |
| NXE-03 | BLOCKED | Metadata planner exists. Authenticated transfer, confinement and conflict application remain unqualified. |
| NXE-04 | VERIFIED | Local durable claim, monotonic evidence, cancellation and separate-process recovery tests. Provider fencing remains blocked. |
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
lines. Synthetic tests cover paths, hostnames, email, IP and token markers.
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
| Authentication and scoped credentials | BLOCKED pending trust model and transport agreement |
| Receipts and artifacts | BLOCKED pending authenticated binding, integrity and access rules |
| Verification isolation | BLOCKED pending independently qualified read-only profile |

The proposed companion contract is provisional. Internal Nexus hashes are
not an EC-1 wire encoding. No live interoperability or production support is
established. The single next test slice is shared behavioral fixture execution
against an immutable agreed contract and a separately qualified provider.
