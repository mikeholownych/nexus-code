# Offline EC-1 consumer qualification

Nexus remains local by default. This slice adds offline test tooling, not a
transport, routing option, credential configuration or accepted wire pin.
The [NXE plan](REMOTE_EXECUTION_PLAN.md) remains authoritative for release
scope and production gates.

## Contract identity and decisions

[Homelab-AI PR 68](https://github.com/mikeholownych/homelab-ai/pull/68) remains
at `150d6edf9ef8b81fd888d72cb10abecc4692ad8f`. The separately inspected
remediation revision `66fe9d18815008521a52d9680a42e1670f7e83a8` is a descendant
proposal, not an agreed contract. Its Git tree is
`b3912621a59de068e16932945cb1d8a3e8f1ae9b`.

The [review inventory](EC1_PROPOSAL_66FE_INVENTORY.json) lists 29 source
blobs and their Git object IDs, sizes and SHA-256 values. The GitHub Git API
provided the commit-to-tree and tree-to-path associations. Each downloaded
blob was checked against its Git object ID and SHA-256. The inventory digest
is `e4c95d6bd3ba051dc3fab1ab000c441e787d7fa3ec40334a8a5bc92d79972190`.
It hashes compact UTF-8 JSON of the ordered file entries with keys
`gitBlob,path,sha256,size`. The inventory lives in Nexus, outside the
upstream commit, so it does not require a self-referential hash. It records
the stated scope of the review and is **not** an accepted EC-1 contract pin.
Completeness of that scope depends on the reviewed upstream tree inventory.

The five owner-approved decisions remain HTTPS with bounded JSON, mTLS,
Ed25519 receipts, configurable event retention with a 30-day default, and
renewable configurable individual leases with a one-hour default. Wire
encoding, signature preimage, trust-root rotation and behavioral agreement
remain open.

| Area | Status | Required resolution |
| --- | --- | --- |
| Immutable identity | PARTIALLY VERIFIED | Review inventory verifies source bytes. Provider must publish an agreed complete inventory and both sides must pin it. |
| Canonical encoding | BLOCKED | Proposal specifies UTF-8 key order and slash escaping. [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) uses UTF-16 code-unit ordering and leaves slash unescaped. Agree the profile and numeric rules. |
| Schema | PARTIALLY VERIFIED | Eight proposed Draft 2020-12 schemas compile offline with strict Ajv. Of 14 fixture envelopes, 10 mapped request steps include 9 invalid requests and 4 steps have no mapped schema. Envelope validity does not establish behavioral conformance. |
| Receipt | BLOCKED | ADR 003 requires limits and observation timestamps in signed evidence. The proposal's preimage omits them and response schemas allow missing security fields. Agree domain separation, signature bytes, key IDs, scoped trust and rotation. |
| Negotiation | BLOCKED | Reject incompatible versions and unknown required features. Optional features need explicit negotiation without downgrade. |
| Identity and policy | BLOCKED | Agree coverage for request, candidate, worker, endpoint, lease, effective limits, network, artifacts and deadline. Local operation hashes are not wire digests. |
| Admission and recovery | BLOCKED | Require durable idempotency, lease fences, status retention and explicit unknown effects. |
| Cancellation | BLOCKED | Atomic provider admission and durable cancellation tombstones must prevent late submission across restart. Local checks cannot close the distributed race. |
| Artifacts | BLOCKED | Define bound authenticated read/write and integrity checks, cross-session denial and controlled application. |

The [coordination comment](https://github.com/mikeholownych/homelab-ai/pull/68#issuecomment-8146851101)
records the requested corrections. No provider acceptance is implied.

## Offline tools

`cli/test/ec1_proposal_audit.ts` verifies the pinned review inventory against
locally supplied source bytes before compiling the eight schemas and checking
fixture envelopes and mapped requests. It exits nonzero for findings. It
does not validate response semantics or execute provider scenarios. It has
no network fetch or extraction path. Reproduce with a directory containing
the listed source files.

```sh
(
set -eu
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch" XDG_CONFIG_HOME="$scratch/config" XDG_STATE_HOME="$scratch/state"
export XDG_CACHE_HOME="$scratch/cache" XDG_DATA_HOME="$scratch/data"
cd cli
node --import tsx test/ec1_proposal_audit.ts "${PROPOSAL_DIR:?Set an absolute proposal directory}"
)
```

Ajv 8.21.0 and ajv-formats 3.0.1 are pinned test dependencies. The validator
uses Draft 2020-12, strict schema checks, own properties and full formats.
Only supplied schemas are registered. Unresolved references, unknown
keywords or formats, asynchronous schemas and other unsupported semantics
fail closed. Size, depth and node limits bound the inventory. Schema regex
execution still requires an isolated process for untrusted schemas.

The RFC 8785 candidate is qualified against fixed UTF-8 and SHA-256 vectors
in TypeScript and independently with Python `rfc8785` 0.1.4. The Python
wheel is hash-pinned in `cli/test/ec1-jcs-requirements.txt`. These vectors
cover non-BMP ordering, escaping, nested values, negative zero and exponent
forms. This is a candidate standard check, not a wire-format decision.
The local fixture parser additionally rejects unsafe integers and decimal
tokens that do not round-trip through the shortest binary64 representation.
It rejects duplicate keys and unpaired surrogates. RFC 8785 itself permits
rounding of parsed numbers.

The synchronous fixture runner remains for synthetic regression tests.
The asynchronous runner bounds opening, observations and cleanup, keeps
expected values away from adapters, and distinguishes mismatch from
infrastructure failure. A timeout requests abort and cleanup. It cannot
prove termination of an uncooperative adapter. An adapter that returns
fabricated observations can still fool an in-process harness. Scenario
labels alone do not establish coverage. The real Nexus tests exercise
canonical admission, candidate checks, durable budget reservation, the
operation store, lost replies and cancellation with a simulated transport.
They do not qualify a complete shared fixture bundle, active driver
integration, authenticated transport or provider behavior. Separate process
crash and competing claims are covered by
`remote_execution_store.test.ts`.

## Cancellation and recovery

The provider must serialize admission and cancellation against the same
operation, attempt, endpoint, worker and lease identity. A durable tombstone
or equivalent fence must precede acknowledgement of cancellation before
submission. During admission, the provider must either reject the submission
or stop the admitted process tree and report cleanup separately from external
effects. Duplicate bound cancellation is idempotent only when the provider
guarantees it. Reject stale identity or lease changes. Lost acknowledgements,
restarts, conflicting terminal evidence and expired retention require
reconciliation of the original identity. Missing status cannot establish
non-execution. Never replay uncertain effects automatically.

## Qualification and limits

The [qualification record](EC1_CONSUMER_QUALIFICATION.md) maps invariants to
tests, mutations and remaining gates. A10, E03 and E05 remain blocked.
Authenticated receipts, provider-side fencing, installed qualification,
live interoperability and production readiness remain unestablished.
