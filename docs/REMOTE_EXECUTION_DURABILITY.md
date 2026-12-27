# NXE durable execution goal

This is the persistent implementation and acceptance record for PR #1672.
Keep the goal open until each gate has its own evidence. The existing draft
targets v1.4.2 while the accepted NXE milestone follows that release. The owner
must resolve the target before retargeting or merging. No release is authorized.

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
| Durable restart | NOT ESTABLISHED | Separate process crash and restart against OperationStore |
| Concurrent dispatch | NOT ESTABLISHED | Competing processes and deterministic barriers |
| Canonical authority | NOT ESTABLISHED | Offline integration with existing admission and approval |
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
| NXER-01 | Existing journal creation does not fence recovery against a paused submitter. Introduce a locked, durable submission claim and refuse replay after it. |
| NXER-02 | The original journal records only a recovery action. Retain bounded monotonic observations and conflict evidence. |
| NXER-03 | Existing fake tests do not establish process recovery. Exercise the actual operation store from separate processes. |
| NXER-04 | Request hash covers existing fields. Resource, network, artifact and capability constraints need resolution from trusted policy before approval. Keep wire format provisional. |
| NXER-05 | Distinguish pre-invocation denial from possible effects. A failed persistence operation must prevent submission or success reporting. |
| NXER-06 | Prior automated XERJ report reportedly included a local path. The incident-specific outbound payload and recipient cannot be independently established from repository evidence. Offline synthetic probes show explicit report fields can echo private values. Use generic allowlisted fields, disable autofill and inspect dry-run output. Native XERJ must enforce redaction at its submission boundary. Do not reproduce the path. |
| NXER-07 | Accepted plan places NXE after v1.4.2. Existing draft targets v1.4.2. Owner decision requested. Preserve draft target without merging or retargeting. |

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
| Idempotency and fencing | Local durable claim planned | Atomic provider admission, lease fencing and replay rejection |
| Cancellation and status | Local uncertainty handling planned | Durable cleanup and retention semantics |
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
