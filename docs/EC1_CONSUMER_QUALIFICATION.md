# EC-1 qualification record

## Evidence boundaries

Release baseline `7473bc61b0f71a116a078a30d59510979720d72c` and initial draft
head `604e741404b6da0e977b109501b0aa8139565a43` are distinct. The initial
[PR CI](https://github.com/mikeholownych/nexus-code/actions/runs/52264172844)
passed on its merge candidate `e81cb41174fd471d8ba7b7ca0ca04124ce7c45a8`.
The [release qualification record](NXE_RELEASE_QUALIFICATION_7473BC61.md)
preserves the first failed Node 24 shard and successful retry. The marker
publication race remains a hypothesis. PR 1680 governance failures remain
outside this slice and are not bypassed.

The proposal audit is source inspection, not interoperability. The exact
source inventory and unresolved decisions are in
[the conformance plan](EC1_CONSUMER_CONFORMANCE.md). The proposal audit checks
fixture envelopes and mapped requests. It does not validate response semantics,
receipt signatures or provider state transitions. Its source-tree association
relies on the GitHub Git API; blob hashes and the scoped inventory are checked
locally. A jointly accepted contract digest is unavailable.

## Invariant and mutation traceability

C63–C65 run in `cli/test/ec1_v2_inventory.test.ts`. C68 checks extra files in
`cli/test/ec1_contract_proposal.test.ts`. C69 checks late rejections and C70 checks late snapshot isolation in
`cli/test/ec1_async_scenario.test.ts`. Other C identifiers name tests in
`cli/test/ec1_mutation_invariants.test.ts` or
`cli/test/ec1_boundary_mutation_invariants.test.ts`. The mutation registry
binds the identifier to the production test target, source edit and assertion
marker. A kill requires passing baseline and restored baseline, one intended
assertion failure and no other test failure. The CI gate executes the complete
registry with an isolated read-only source mount and no network.

| Invariant | Test and mutation |
| --- | --- |
| Repository, revision, manifest digest | C01, C02, C03 |
| File digest, inventory, byte bound | C04, C05, C06 |
| Duplicate JSON keys, unknown schema semantics | C07, C08 |
| Positive and negative schema coverage, canonical bytes | C09, C10 |
| Required scenarios, response order | C11, C12 |
| Final state, effects, cleanup | C13, C14, C15 |
| Reject asynchronous schemas and inherited required properties | C16, C17 |
| Reject ambiguous decimal tokens and invalid Unicode | C18, C19 |
| Bind proposal inventory and stop after timeout | C20, C21 |
| Reject asynchronous cleanup in the synchronous checker | C22 |
| Reject unsupported nested schema dialects and referenced literals | C23, C24 |

Existing D01–D12 cover durable intent, ownership, synchronization, state
progression, conflicting evidence and unknown effects. A01–A09 and A11 cover
canonical admission, approval, policy, candidate and budget checks. R01–R06
cover cancellation and recovery. E01, E02 and E04 cover verification
boundaries. Their exact test names and source edits remain in
`scripts/mutation/registry.json`. A10, E03 and E05 remain BLOCKED and are
never counted as kills. Mutation evidence is supporting evidence, not proof
of provider enforcement.

## Production consumer evidence

`cli/test/ec1_nexus_consumer.test.ts` invokes the real client, canonical
authority, candidate identity, durable operation store and tool budget
reservation. It observes persisted state and transport calls. The test seeds
a real objective and supplies a simulated transport and approval prompt.
It covers denial, changed candidate, duplicate and changed requests, lost
reply, cancellation acknowledgement loss and budget exhaustion.

Reopening a store in this test occurs in the same process. Separate process
termination and competing claims are exercised in
`cli/test/remote_execution_store.test.ts`. No complete shared fixture suite
has been mapped to the production consumer. Active driver integration,
provider authentication and server fencing remain NOT ESTABLISHED. The
asynchronous observer bounds waits and requests cancellation and cleanup.
It cannot prove cleanup for an uncooperative adapter or prevent a currently
running operation from having effects.

## Independent findings and dispositions

| Finding | Disposition |
| --- | --- |
| Ajv asynchronous validator returns a truthy promise | Fixed by rejecting asynchronous validators and adding C16. |
| Inherited properties can satisfy required fields | Fixed with own-property validation and C17. |
| Decimal rounding and unpaired surrogates can obscure fixture identity | Fixed for the local fixture parser with C18 and C19. The JCS candidate retains standard binary64 behavior. |
| Candidate drift test also denied approval | Fixed by restoring approval before changing the candidate. |
| Timeout could continue invoking a closed adapter | Fixed by checking cancellation after each awaited invocation, with C21. In-flight effects remain uncertain. |
| Installed dependency bytes were not bound to evidence | Snapshot and hash installed dependencies, bind lockfile digest, reject escaping links. Clean CI installation uses the lockfile. Local tree digest alone does not prove package provenance. |
| Inventory cannot prove upstream tree completeness by itself | Record the independently inspected source tree and scope. Do not treat the proposal inventory as an accepted pin. |
| Synthetic scenario labels can pass without testing their named invariant | Retained as synthetic harness tests only. Shared behavioral qualification remains BLOCKED. |
| Synchronous cleanup can return a rejected promise | Block asynchronous cleanup and observe its rejection. C22 exercises the complete bundle. |
| Nested schema resources can declare an unsupported dialect | Check schema positions and resolved references while preserving literal data. C23 and C24 cover both paths. |

Repository names and public evidence links in provenance records identify the
actual sources. Invented identities remain required for fixtures and examples.

## Dependency and reference provenance

Ajv 8.21.0, ajv-formats 3.0.1 and canonicalize 2.1.0 are exact development
dependencies with lockfile integrity records. The earlier Ajv 8.17.1
selection triggered [GHSA-2g4f-4pwh-qvx6](https://github.com/advisories/GHSA-2g4f-4pwh-qvx6);
the updated audit reported zero vulnerabilities. Python rfc8785 0.1.4 is
hash-pinned and used only for independent test vectors. These libraries do
not establish agreement on EC-1 wire bytes.

XERJ lexical search under `opencode` located serialization context at
`packages/ai/src/protocols/open-responses-continuation.ts:45-76`.
The search index revision was not established. Separately inspected
`sst/opencode` revision `f843ad66500c69e8238cb68542367836b12ab83a`,
MIT. Its structural equality deliberately ignores undefined values and
normalizes non-finite values. We rejected those semantics for JSON evidence
and used strict JSON validation. No implementation code was copied.
The native XERJ submission boundary remains unqualified. A sanitized
no-autofill preview was reviewed. GitHub-only submission failed for missing
Git identity and the sanitized endpoint fallback returned HTTP 405. No
private paths or source content were submitted.

For the nested dialect correction, the XERJ lexical query did not locate a
useful traversal implementation. The installed Ajv dependency led to
`epoberezkin/json-schema-traverse` revision
`6b45983cd76270042cc79527da5c8972f13599ec`, MIT, `index.js:37-83`.
Its separation of schema positions from literal values informed the change.
Its older keyword list does not cover Draft 2020-12, so the implementation
uses the applicable schema positions and resolves references independently.
No code was copied. A sanitized GitHub-only field report could not be sent
from the isolated HOME because GitHub authentication was unavailable.

## Gates

| Gate | Status | Evidence or remaining condition |
| --- | --- | --- |
| Local schema and JCS vectors | PARTIALLY VERIFIED | Fixed independent vectors and strict offline validation. Proposed schema compilation succeeds. |
| Consumer authority and durability | PARTIALLY VERIFIED | Real local store and admission, simulated transport. Existing process-restart tests remain separate. |
| Mutation catalogue | NOT ESTABLISHED | Requires complete exact-head execution and 100% attributable kills of applicable critical entries. |
| Provider fencing and cancellation | BLOCKED | Requires durable provider admission and tombstones. |
| Authenticated receipts and artifacts | BLOCKED | A10, E03 and E05 remain future controls. |
| Shared EC-1 conformance | BLOCKED | No agreed immutable contract or qualified independent provider. |
| Installed qualification | NOT ESTABLISHED | No installed runtime acceptance performed. |
| Live interoperability | BLOCKED | No live worker or credentials used. |
| Production readiness | NOT ESTABLISHED | Remote routing remains disabled. |

## Commands

All tests use a throwaway HOME and XDG directories. Run focused tests with
Node 22 and 24. The mutation runner requires Linux bubblewrap and a clean
committed source snapshot. It must not be run with isolation disabled.

```bash
(
set -eu
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch" XDG_CONFIG_HOME="$scratch/config" XDG_STATE_HOME="$scratch/state"
export XDG_CACHE_HOME="$scratch/cache" XDG_DATA_HOME="$scratch/data"
npm --prefix cli run build
cd cli
node scripts/run_tests.mjs test/ec1_*.test.ts test/remote_execution_{store,authority,client,runner,binding,discovery}.test.ts test/remote_candidate_plan.test.ts
cd ..
npm audit --prefix cli --audit-level=low
node --test scripts/mutation/{harness,dependencies,workflow,retrospective}.test.mjs
node scripts/mutation/run.mjs
)
```

CI runs the independent Python vector check with the hash-pinned requirement
and uploads commit-bound mutation evidence. Exact final commit and hosted
results are recorded in the draft PR.

## Current remediation and proposal audit

[The d598 reconciliation](EC1_PROPOSAL_D598_RECONCILIATION.md) records
the earlier proposal. The separately reviewed
[49df proposal](EC1_PROPOSAL_49DF_RECONCILIATION.md) supersedes it for
current comparison.
It does not establish joint agreement. C25–C28 cover cleanup failure
precedence, rejection observation, relative resource identity and
ambiguous identifiers. C29–C35 cover proposal digest, operation mapping,
revision, intended negative validation, message identity, completeness and schema probes.
C36–C37 cover the newer proposal's evidence and probe expectations.
The historical C22–C24 controls remain required.

The final remediation also covers asynchronous cleanup precedence, original
schema-reference targets and synchronous response rejection with C38–C40.
C41 rejects an asynchronous session opening through the synchronous checker.
C42 covers cleanup of a late-opened session. Rejected openings are observed.
C43 observes unsupported asynchronous canonical encoders. C44 rejects schema
map prototype keys that the validator can silently ignore. Use the asynchronous
checker for asynchronous scenario adapters. Canonical encoders remain synchronous.
C45 covers callable late-session cleanup and C46 covers the asynchronous
runner's late opening after timeout. See [review dispositions](EC1_REVIEW_DISPOSITIONS.md).
An XERJ lexical search of the OpenCode corpus located JSON pointer traversal.
The independently inspected MIT revision
`9c6b33783c7c2e5ed6ba04dd929b3e7360588070`,
`packages/codemode/src/openapi/spec.ts:29-65`, follows references with a
visited set. The index revision was not established. Nexus independently
implements bounded resource-aware traversal and retains its stricter dialect
checks. No source was copied.
