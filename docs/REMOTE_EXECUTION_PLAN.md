# Optional remote execution

## Status and authority

The owner accepted the NXE scope on 2026-12-27 and explicitly included NXE in
v1.4.2. This supersedes the earlier separate-milestone decision. PR #1672
targets release/v1.4.2. The owner approved merging it there once its required
checks pass and every review point is settled. That does not authorize tagging,
publishing, live execution or release qualification. See
[the durable execution record](REMOTE_EXECUTION_DURABILITY.md) for current gates.

Nexus owns tool admission, approvals, candidate identity, operation state,
verification and user-facing results. The execution provider owns worker
provisioning, isolation, capacity, leases and cleanup. Inference routing is
independent. Local execution remains the default and has no remote dependency.

The initial implementation provides internal, unconnected client boundaries
and deterministic tests. It installs no transport, configuration flag, SDK
method or dispatch route. Remote execution is unavailable to users until the
remaining gates below are met. The internal types are not an EC-1 wire format.

## Decisions

* Reuse canonical capability and authority checks before dispatch and again
  before effects. Never turn denial into backend fallback. A discovery result
  establishes eligibility only. The provider must independently authorize and
  reserve resources under a fenced lease.
* Bind approvals to normalized arguments, operation and attempt, endpoint and
  worker, workspace and candidate, policy, profile, deadline and lease epoch.
  Keep raw arguments out of persisted bindings. The internal hash is not a
  signature and is not a cross-repository canonicalization standard.
* Persist intent through the existing operation store before submission.
  Reconcile the same operation after a lost reply. An existing intent is never
  resubmitted by the client. Cancellation requests cleanup and leaves unknown
  effects unresolved until evidence establishes the outcome.
* Transfer only an explicitly authorized candidate delta against a separately
  authenticated base. The metadata planner never reads or exports files and
  never claims to describe a complete snapshot. A transport must securely open,
  rehash and revalidate every file and check for concurrent edits before export.
* Receipt authentication establishes provenance of a report. Existing Nexus
  verification and independent review establish acceptance. Separate verifier
  identity, trusted verifier artifacts and enforced read-only isolation are
  required for independent verification.
* Browser interaction requires a task-scoped authenticated session and real
  observations. HTTP fetch remains distinct. No shared profiles, public CDP,
  VNC, personal credentials or simulated screenshots.

## Existing seams and gaps

The following references were reviewed at release base
`54cbbb6f7a24b62a1b5aac1ddc7eca26b5ce7846`. Tests named here are existing
regression coverage, except where the implementation column names new tests.

| Area | Current behavior and evidence | Required work |
| --- | --- | --- |
| Admission | `cli/src/core/capability_availability.ts:89` applies role, read-only, trust and live CDP posture. `cli/src/core/dispatch_tool_call.ts:58` resolves approval. `cli/src/core/tool_pipeline.ts:902` handles operator confirmation. | Bind the selected backend after the same checks. Preserve command rules and deny unknown tools. Existing `cli/test/authority.test.ts` and `cli/test/approval_policy.test.ts` cover local policy. |
| Process and sandbox | `cli/src/core/capability_definitions/proc.ts:3` defines command execution and `:52` test execution. `cli/src/tools.ts:2131` and `:2197` enforce local process and read-only paths. `cli/src/sandbox_profile.ts:8` names profiles. | Remote guarantees require independent enforcement and qualification. Local sandbox settings do not confine a remote worker. Unsupported background services and profiles remain refused. |
| Candidate | `cli/src/core/candidate.ts:41` binds base, tracked and untracked changes. Its `:846` hashes the manifest. `cli/test/candidate_git_paths.test.ts` exercises path handling. | The new delta planner checks exact export allowlists, modes, hashes and limits. It excludes symlinks and type changes. It does not prove a complete base or transfer bytes. Recheck identity and secure file handles at transfer and application time. |
| Durable operations | `cli/src/core/operation_runner.ts:534` reconciles interrupted runs. `cli/src/core/operation_runner_persistence.ts:156` owns durable storage. `cli/src/core/operation_identity.ts:18` fingerprints arguments. | The client accepts a journal interface. A production adapter to the existing store, fencing and recovery transitions remain required. The test journal is in-memory. |
| Verification | `cli/src/core/verify.ts:692` constructs sandboxed verifier commands. `cli/src/core/verify_service.ts:241` owns verification service behavior. `cli/src/core/job_receipt.ts:267` validates job receipts. | Authenticate provider receipts, bind candidate and policy, and protect verifier inputs. Existing code quality, security and AI-slop checks retain their authority. No remote receipt grants acceptance. |
| Browser | `cli/src/browser.ts:76` defines live CDP operations and `:194` owns the driver. `cli/src/core/capability_availability.ts:125` rejects absent interactive CDP. | Add an authenticated per-task adapter only after session lifecycle and artifact controls qualify. Preserve actual screenshot bytes and unknown effects. |
| Delegation and workflows | `cli/src/core/delegation_contract.ts:4` defines authority and limits, `cli/src/core/delegation_preflight.ts:38` prepares inputs, and `cli/src/core/operation_runner.ts:835` treats interrupted work as uncertain. | Carry candidate and role bindings through goals, loops and batches without increasing budgets or authority. Verify restart and stop behavior. |
| Quality and security | `cli/src/core/quality_gate.ts:193` evaluates existing quality evidence. `cli/src/core/quality_disposition.ts:12` governs finding disposition. `cli/src/core/operation_runner.ts:229` names the code, security and AI-slop reviewers. | Preserve existing reviewer contracts and candidate-bound evidence. Never treat a worker's success as review acceptance or allow deleted assertions to satisfy a gate. |
| Usage and retrospective | `cli/src/core/operation_usage.ts:24` aggregates existing token records and marks incomplete accounting. `cli/src/core/operation_runner_diagnostics.ts:12` reports operation diagnostics. | Attribute environment recovery and interventions without inventing token totals or exporting private transcripts. |
| SDK and diagnostics | `cli/src/sidecar.ts:43` binds turn receipts to candidate verification. `cli/src/doctor.ts:62` defines structured findings. `docs/v1.4.0/SDK.md` defines the versioned protocol. | Negotiate additive status fields through the existing protocol. Report configured, observed, admitted and verified separately. No readiness claim from configuration alone. |

## Work packages and acceptance

| Package | Current state | Next acceptance cells |
| --- | --- | --- |
| NXE-01 | Source slice implemented | `remote_execution_discovery.ts` checks freshness, identity, profile, resources and guarantees. Operator configuration, authenticated discovery and server reservation BLOCKED on contract and transport. |
| NXE-02 | Source slice implemented | `remote_execution_client.ts` accepts explicit authority and journal adapters, binds and rechecks requests, and never falls back. Canonical dispatch integration and effective policy enforcement NOT ESTABLISHED. |
| NXE-03 | Metadata slice implemented | `remote_candidate_plan.ts` binds a scoped delta and refuses unsafe paths. Secure transfer, base verification, concurrent-edit checks and controlled application BLOCKED. |
| NXE-04 | Client and local store implemented | Lost replies reconcile by operation identity. Cancellation requests bounded cleanup and returns unknown effects. `RemoteExecutionStore` keeps intent, claim and observations in the operation store, and a separate recovery process reconciles without submitting again. Provider lease fencing and worker cleanup proof BLOCKED. |
| NXE-05 | BLOCKED | Task-scoped browser sessions, actual artifacts, effect reconciliation and revocation require EC-1 and qualified browser isolation. Native desktop is optional. |
| NXE-06 | BLOCKED | Authenticated receipts, independent identities and protected verifier artifacts require provider support and integration with existing verification. |
| NXE-07 | NOT ESTABLISHED | Add version-negotiated SDK/status/doctor fields after routing is wired. Track bounded environment recovery, retries, intervention and verified completion without exporting prompts or code. |
| NXE-08 | Source tests only | Run pinned shared fixtures, independent review, isolated runner and approved lab tests separately. Live interoperability and paired inference qualification remain BLOCKED. |

## EC-1 agreement

The [consumer conformance plan](EC1_CONSUMER_CONFORMANCE.md) records the
offline fixture harness, compatibility matrix and cancellation ordering
requirements. Its synthetic tests do not establish shared conformance.
The [release-head report](NXE_RELEASE_QUALIFICATION_7473BC61.md) records
exact evidence and remaining governance and interoperability blockers.


The companion design describes EW-01 enrollment and read-only diagnostics.
It does not establish a runner API. EW-02 through EW-08 remain separate work.
No wire schema or fixture digest has been agreed for this client.

The provider owner should publish an immutable specification and digest with
schemas, examples, compatibility matrix, error taxonomy, transition table,
canonical encoding and domain-separated signature rules. Nexus will pin and
validate those artifacts before adding a transport. The client and provider
must pass the same positive and negative fixtures at exact commits and profile
digests.

The owner approved HTTPS with bounded JSON, mutual TLS, Ed25519 receipt
signatures, configurable event retention defaulting to 30 days, and renewable
individual leases defaulting to one hour. These architectural decisions do
not establish a wire contract or a qualified implementation.

Open implementation decisions for the companion owner

1. Specify identity issuance, trust roots, credential scopes and key rotation.
2. Publish canonical encoding and identity, policy, limits and lease vectors.
3. Demonstrate atomic admission, idempotency, fencing, durable cancellation
   tombstones and status retention across provider restart.
4. Define authenticated artifacts, bounded events, cursors, truncation and revocation.
5. Qualify read-only verification, network policy and process-tree cleanup.

Unknown required features and incompatible versions must fail closed. The
internal discovery version and hashes in this slice are local design choices,
not proposed wire encodings. No endpoint, credentials or live lab access is
configured.

## Threat model

Candidate files, tool arguments, provider messages and worker reports are
untrusted. The operator controls policy, endpoint identity and export scope.
The transport must authenticate and bound messages. A compromised worker can
lie about execution, so receipt authentication alone cannot establish
correctness. Independent verification must use trusted artifacts and distinct
identities. Remote jobs must lack host management credentials, ambient HOME,
SSH agents and other workspaces. Network access requires explicit policy.

A changed candidate, policy, profile, endpoint, attempt or lease invalidates
the bound approval. Reject missing or stale discovery, insufficient capacity,
unqualified isolation and mismatched status. Discovery is not a reservation.
On disconnect, cancellation or crash, reconcile before retrying. Never
automatically replay uncertain Git pushes, browser actions or other external
mutations. No exactly-once guarantee is made for external systems.

The metadata planner accepts only exact authorized paths, regular files and
deletions. It rejects traversal, symlinks and selected sensitive names.
The revalidation helper recomputes the candidate from the workspace and compares
the entire proposed plan. A caller-supplied candidate object alone is not proof.
Filename checks cannot detect arbitrary secrets. A future exporter must require
explicit scope and secret review, use race-resistant opens, verify base and
content hashes, bound archive expansion and reject unsafe links. Returned
changes require existing Nexus approval and conflict checks. No automatic
synchronization is implemented.

## Reference coding

The local XERJ lexical searches used `process cancellation session execution
permission` with the `goose` prefix and `permission tool execute abort session`
with the `opencode` prefix. Goose returned
`crates/goose/src/acp/provider.rs` and session display passages. OpenCode returned
`packages/cli/src/acp/turn.ts:151` and transport passages. The indexed revision
was not reported by the search results. Separately inspected Goose at
`250d77def390b48065d22aa8841e1404361b69d8` (Apache-2.0),
`crates/goose/src/acp/agent_session.rs:63`, and OpenCode at
`f843ad66500c69e8238cb68542367836b12ab83a` (MIT),
`packages/cli/src/acp/turn.ts:39` and `:197`. These revisions are not
asserted to be the indexed revisions. The useful pattern is separate pending
cancellation and session state. No peer code was copied, and neither result
establishes remote isolation.

The t3os reference at `d40d76f0d684dceb67251a382da00bfffab57d78` is MIT licensed.
`bin/t3os-doctor:97` bounds subprocess probes and kills the owned process group.
`stick/root/usr/local/bin/t3os-space:2` describes session-owned screens and a
reconnect grace period. Its `:218` uses process identity checks before signals.
`stick/root/usr/local/lib/t3os/desktop_mcp.py:68` scopes the connection and
`:95` describes daemon restart. `stick/root/usr/local/lib/t3os/agent-shell.sh:5` selects session identity.
`tests/test_agent_shell.py:14`, `tests/test_desktop_mcp.py:35` and
`tests/test_doctor.py:22` cover observable behavior. The slice limits and
`docs/security.md:8` also show the limits of shared host authority.

Adopt bounded diagnostics, explicit session ownership, cleanup and observed
results. Reject unrestricted sudo, shared identity and credentials, broad LAN
trust, unauthenticated desktop access, automatic latest updates and weaker
confinement. No installer was executed and no source was copied. XERJ feedback
must omit private paths and inventory.

## Qualification

Source tests for this slice cover discovery rejection, approval and target
binding, lost replies, duplicate intents, cancellation, failed journal writes,
input bounds and candidate delta metadata. The fake transport and journal
exist only in tests. These tests do not qualify a server, real durable store,
artifact transfer, sandbox or installed product.

| Gate | Status |
| --- | --- |
| Default local behavior | NOT ESTABLISHED for remote integration. No local dispatch path changed. |
| Source compilation and focused tests | Record exact results in the PR for the tested commit. |
| Authority and policy enforcement | Source guard tests only. Canonical integration and remote enforcement BLOCKED. |
| Candidate transfer and artifacts | Metadata tests only. Transfer and concurrency qualification BLOCKED. |
| Durable restart and cancellation | Local durable restart VERIFIED with separate processes and a fake transport ([record](REMOTE_EXECUTION_DURABILITY.md#evidence-gates)). Provider fencing and worker cleanup BLOCKED. |
| Receipts and independent verification | BLOCKED pending authenticated format and separate qualified verifier. |
| Browser and SDK compatibility | NOT ESTABLISHED. No new public surface. |
| Shared EC-1 fixtures and live lab | BLOCKED pending pinned contract, server and owner-approved lab scope. |
| Paired task quality and installed acceptance | BLOCKED pending explicit inference authorization and installed evidence. |

The intent journal is connected to the operation store, and a test with separate
processes proves that a restart never resubmits an uncertain effect. The next
slices are canonical authority dispatch integration and a pinned EC-1 fixture
adapter. Production qualification remains BLOCKED. Live testing requires
separate approval.

### Independent source review

A read-only reviewer identified unbounded recursion before validation, recovery
blocked by expired approval or drained discovery, a cancellation race, and
unverified candidate metadata. The slice now validates input before cloning,
exposes read-only reconciliation, classifies aborted transport errors and
recomputes the candidate plan from the workspace. Regression tests cover each
case. The reviewer rechecked the fixes and reported no further concrete defects.
Independent deployed isolation and artifact qualification remain blocked.

### Source validation for the initial slice

On Linux, Node 22.24.0 and 24.11.1 each passed 220 tests with six
platform or sandbox availability skips in the existing sandbox profile suite.
Each test file ran separately with a throwaway HOME and XDG configuration
directory. The command was `node --import tsx --test test/<name>.test.ts`
from `cli`, with a per-worktree Cargo target directory.

The names were `remote_execution_discovery`, `remote_execution_binding`,
`remote_execution_client`, `remote_candidate_plan`, `authority`,
`approval_policy`, `candidate_git_paths`, `delegation_preflight`,
`operation_reconcile_effect`, `sandbox_profiles`, `quality_gate`,
`quality_change_schema`, `quality_reviewer_runtime` and `capabilities`.
The four new suites passed 25 tests on each Node version. The existing
sandbox profile suite passed 61 and skipped six on each version.

`npm --prefix cli run typecheck` and `npm --prefix cli run build` exited
zero. Installed acceptance and live execution were not run. The full local
CI-equivalent fixture setup requires privileged mounts.
No Rust files changed. The PR records the source commit and review scope.


A further source review found that individually bounded arguments could exceed
a safe aggregate size. The binding now counts UTF-8 JSON encoding bytes before
hashing, with regression coverage for multibyte and escaped strings. Discovery
freshness is checked again before submit, while the provider remains responsible
for current capacity and fencing.

### Coverage gate correction

Hosted CI on `f163c36196485a7c03b3940726085002dac276cb` passed its test
matrices but failed diff coverage at 0/487 lines. The new test files were
missing from the explicit unit tier. They are now included in that tier.
The coverage command initially failed locally because the isolated core
binary was outside the default lookup path. Repeating with `NEXUS_CORE_BIN`
pointing at the built binary passed 1604 tests with seven skips and zero
failures on Node 22.24.0. The commands were
`node cli/scripts/run_coverage.mjs --tier=unit --out coverage/unit-lcov.info`
and `node cli/scripts/diff_coverage.mjs --lcov cli/coverage/unit-lcov.info --base origin/release/v1.4.2 --min 6.37`.
The latter measured 483/487 added lines (99.18%). Each used a throwaway HOME
and a per-worktree Cargo target. Hosted results for the correction must be
checked against its exact head.

The corrected head passed hosted diff coverage and Linux checks. The macOS
retry failed the real Git candidate test because descriptor-relative traversal
is Linux-only. The test now asserts the existing fail-closed behavior on
unsupported hosts and retains all binary and deletion checks on Linux. The
targeted test passed on Linux with Node 22.24.0 and 24.11.1, and TypeScript
typechecking passed. The next hosted run must establish macOS behavior.

## Offline EC-1 qualification continuation

See the [qualification record](EC1_CONSUMER_QUALIFICATION.md) for the
proposed contract inventory, consumer tests, mutation traceability and
remaining provider-dependent gates. No runtime route or accepted wire pin
is enabled by this work.

## Offline EC-1 proposal reconciliation

The [d598 proposal audit](EC1_PROPOSAL_D598_RECONCILIATION.md) records the
independent inventory and schema checks and outstanding provider decisions.
The proposal remains unaccepted. Remote routing and provider-dependent
controls A10, E03 and E05 remain disabled or blocked.
