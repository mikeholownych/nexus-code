# EC-1 consumer conformance

## Scope and authority

Nexus remains local by default. This work adds offline test infrastructure and
an agreement plan. It creates no transport, credentials, runtime route or
provider authorization. The local NXE request hash is not an EC-1 digest.
The companion [PR 68](https://github.com/mikeholownych/homelab-ai/pull/68)
at `150d6edf9ef8b81fd888d72cb10abecc4692ad8f` is proposed and EW-01
acceptance is not established. No consumer contract pin is approved.

The owner approved bounded JSON over HTTPS, mutual TLS, Ed25519 receipts,
configurable event retention with a 30-day default, and configurable renewable
individual leases with a one-hour default. These choices do not settle the
wire bytes, signature preimage, or provider behavior.

## Offline fixture infrastructure

`cli/test/helpers/ec1_consumer_conformance.ts` is test-only. Its manifest
format `nexus.ec1-consumer-fixtures.v1` is a local test inventory, not a
wire format or a provider contract. A caller must supply the independently
approved repository, full revision and manifest SHA-256. The helper checks
those values, the exact file inventory, per-file hashes, bounded sizes and
safe relative names before interpreting data. It rejects duplicate JSON
keys, invalid UTF-8, non-finite numbers and unsafe integers. It accepts bytes
in memory and never fetches or
extracts an archive.

The local inventory identifies schema, case, vector and scenario documents.
Cases must include positive and negative results for every schema. Vectors
require exact canonical bytes and their independently computed SHA-256.
A separately supplied canonical encoder must produce those bytes. No encoder
is supplied for EC-1. The schema checker uses the existing Nexus tool
validator only for an explicitly restricted subset. Unsupported keywords,
references, nullable types and other schema features block qualification.
The proposed companion schemas use features outside that subset. A full
qualified validator or a reviewed exact-dialect adapter is required before
those schemas can pass.

Each scenario opens an isolated adapter with initial state and fault inputs.
The harness compares ordered responses, final durable state and side effects,
and closes the session even after a mismatch. The adapter receives no expected
results. Required scenario names are local coverage labels. A future adapter
must map the agreed shared fixture format and exercise actual consumer
enforcement. Synthetic tests qualify harness behavior alone. They establish
neither shared fixture conformance nor provider behavior.

## Agreement and compatibility matrix

| Area | Companion evidence at the proposed revision | Nexus state and exit evidence |
| --- | --- | --- |
| Identity | Proposed schemas and canonical spec | BLOCKED until immutable repository revision, complete manifest digest, dialect and all fixture hashes are agreed independently. |
| Encoding | Canonical spec sections 2 and 6 | BLOCKED. Section 2 calls UTF-8 byte ordering JCS. RFC 8785 sorts UTF-16 code units. Test non-BMP keys, escaping, numbers and invalid Unicode after the owner resolves the profile. |
| Digest vectors | Section 6 lists a digest for `{}` that is the empty-byte SHA-256 | FAILED for the proposed vector. SHA-256 of UTF-8 `{}` is `44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a`. The proposed object vector also differs from SHA-256 of `{"a":1,"b":2}`, `43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777`. |
| Schema | Draft 2020-12 schema and proposed fixtures | BLOCKED for full dialect support. Qualify required fields, unknown fields, references, types and bounds against independent positive and negative vectors. |
| Negotiation | Proposed version and feature rules | BLOCKED until incompatible versions and unknown required features fail closed. Optional features require explicit agreement. |
| Identity and policy | Proposed request, candidate and limit digests | BLOCKED until effective arguments, resource and network limits, endpoint, worker, attempt, candidate, profile, deadline and artifact permissions are bound to authoritative policy. |
| Idempotency and leases | Proposed duplicate and changed-key fixtures | BLOCKED until same-key same-content, changed content, expired and replayed leases, restart and lost reply are exercised against durable provider state. |
| Cancellation | Proposed cancel race and lost-reply fixtures | BLOCKED pending the ordering requirements below and both implementations' evidence. |
| Errors | Proposed response and event schemas | BLOCKED until errors distinguish denial before submission, accepted, running, terminal, cleanup pending, lost and unknown effects. Unknown never proves non-execution. |
| Receipts and artifacts | Proposed receipt and integrity requirements | BLOCKED until Ed25519 verification binds the complete request, worker, lease, candidate, policy, limits, output completeness and artifact permissions. Cross-session access must fail. |
| Authentication | Approved mutual TLS | BLOCKED until trust roots, scoped client identity, authorization and rotation are qualified. No host management credentials in jobs. |
| Retention | Approved configurable 30-day event default | BLOCKED until cursor ordering, duplicate events, gaps, expiry and status retention are tested. Missing retained data leaves effects unknown. |

The proposed source is [canonical encoding](https://github.com/mikeholownych/homelab-ai/blob/150d6edf9ef8b81fd888d72cb10abecc4692ad8f/docs/specs/ec-1-canonical-encoding.md),
[protocol](https://github.com/mikeholownych/homelab-ai/blob/150d6edf9ef8b81fd888d72cb10abecc4692ad8f/docs/specs/ec-1-protocol.md)
and [fixture schema](https://github.com/mikeholownych/homelab-ai/blob/150d6edf9ef8b81fd888d72cb10abecc4692ad8f/schemas/ec1/conformance-fixture.schema.json).
These links identify review inputs only. They are not a negotiated pin.

## Consumer acceptance rules

Version negotiation must compare an explicitly supported protocol version
and the complete required feature set before admission. Unknown required
features, incompatible versions, malformed messages and unrecognized
security-relevant fields fail closed. Optional features need a mutually
recorded selection. Discovery and negotiation never grant execution authority.

For each receipt, a future consumer must verify the Ed25519 signature against
the configured, scoped and current trust root using the agreed byte
preimage. It must compare protocol version, operation, attempt, worker,
endpoint, lease epoch and fence, candidate and base, request and effective
policy/profile digests, limits, output and artifact digests, timestamps,
expiry and completeness. Missing, stale, conflicting or mismatched evidence
cannot establish verified completion. Signature validity establishes report
provenance only. Existing Nexus acceptance and independent verification still
decide correctness.

The consumer's internal outcomes must preserve these distinctions. Wire
error names remain subject to agreement.

| Observation | Consumer action |
| --- | --- |
| Denied before invocation | Record denial and its bound reason. No remote effect is inferred. |
| Accepted or running | Poll the same identity under the current lease and deadline. |
| Terminal report | Preserve the report and independently validate receipt and acceptance evidence. |
| Transport loss after invocation | Reconcile the original identity. Stop unsafe continuation while effects are unknown. |
| Cancel acknowledged | Record the acknowledgement. Require separate cleanup and effect evidence. |
| Missing status, expired retention or stale lease | Preserve uncertainty. Do not create a new attempt automatically. |

## Provider cancellation requirements

The provider must atomically serialize admission and cancellation against a
durable record bound to operation, attempt, endpoint, worker and lease.
A tombstone or equivalent fence must survive provider restart and prevent
later admission of the same cancelled attempt. Nexus's final local check
cannot close the distributed race.

| Situation | Required evidence and behavior |
| --- | --- |
| Cancel before submission | Persist a bound fence before acknowledging. Subsequent submit rejects without execution. |
| Cancel during admission | Atomically choose the admitted or cancelled transition. If admitted, request bounded process cleanup and report external effects separately. |
| Cancel after acceptance | Stop the intended process tree, report cleanup confirmation and preserve any already observed external effects. |
| Lost acknowledgement | Reconcile the same identity. Do not resubmit or claim cleanup from a missing reply. |
| Provider restart | Recover the admission and cancellation fence before accepting requests. |
| Duplicate or stale cancel | Same-bound duplicate is idempotent. Reject mismatched endpoint, attempt or lease without altering another job. |
| Completion race | Preserve authoritative terminal evidence and report the resolved outcome. Conflicting evidence requires reconciliation. |
| Retention expiry | Missing status or tombstone cannot establish non-execution. Refuse unsafe replay and surface unknown effects. |

## Qualification sequence

1. Resolve the encoding, vector, digest coverage and signature preimage
   questions with the provider owner. Require reproducible vectors including
   Unicode, escaping, numbers and domain separation.
2. Obtain immutable source revisions and a content manifest covering the
   specification, schemas, fixtures, transitions and security model. Verify
   the complete bytes independently. Never auto-update a pin.
3. Qualify the schema dialect and map shared fixture sequences to the actual
   Nexus consumer and independently implemented provider. Exercise version
   negotiation, authorization, cancellation, restart, retention and artifacts.
4. Bind evidence to both commits, worker profile, contract digest and tested
   capability subset. Preserve the existing 100% critical mutation gate.
   A10, E03 and E05 remain blocked until their production controls exist and
   independent behavioral mutations qualify them.
5. Request independent review of the adapters, fixture attribution, security
   boundaries and evidence. Require separate provider fencing, authenticated
   receipt, artifact and verifier-isolation qualification before any routing.
   Live interoperability and production readiness remain blocked.

## Reference coding

XERJ lexical search `canonical JSON schema validation fixture` under
`opencode` returned encoding context at
`packages/ai/src/protocols/open-responses-continuation.ts:45`. The search
did not establish an indexed revision. Separately inspected OpenCode
`f843ad66500c69e8238cb68542367836b12ab83a` (MIT). Its equality helper
illustrates why key ordering and special numeric values need explicit
semantics. We did not copy code or adopt its equality rules as EC-1
canonicalization. Nexus reuses its existing restricted validator and
requires the provider's independently agreed encoder.
