# EC-1 proposal d598 reconciliation

## Status

The offline audit verifies the proposed bytes and schema examples. It grants no
execution authority and does not accept or pin a wire contract. The five
approved architecture decisions remain HTTPS with bounded JSON, mTLS,
Ed25519 receipts, configurable 30-day event retention and renewable
one-hour default leases. Provider runtime enforcement and joint agreement
remain BLOCKED.

Source is [Homelab-AI d598a73e0972ea9f571e0625f3220318f86648ef](https://github.com/mikeholownych/homelab-ai/commit/d598a73e0972ea9f571e0625f3220318f86648ef).
The proposed and independently reproduced digest is
`sha256:d18c91102b0da7526c9ab67d907e12a108cdd9a23532292c6f299bc6bad3f526`.
The audit enumerates the pinned Git tree, compares all scoped paths with the
manifest, hashes raw Git blob bytes and canonicalizes the object containing
only format and files. The manifest is excluded, and the Git revision is
bound separately. The 38 entries include both specifications, five ADRs,
nine schemas, fixtures, vectors and qualification tools. The audit reads
Git objects without running provider code. The earlier 66fe proposal is
historical evidence and is not substituted for this proposal.

## Reproduction

With a public clone containing the exact revision and its HTTPS origin set
to the public repository, set `PUBLIC_CLONE` to its absolute directory and run from `cli`.

```sh
(
  set -eu
  : "${PUBLIC_CLONE:?Set PUBLIC_CLONE to the public clone directory}"
  isolated=$(mktemp -d)
  trap 'rm -rf -- "$isolated"' EXIT
  export HOME="$isolated" XDG_CONFIG_HOME="$isolated/config" XDG_STATE_HOME="$isolated/state"
  export XDG_CACHE_HOME="$isolated/cache" XDG_DATA_HOME="$isolated/data"
  node --import tsx test/ec1_proposal_d598_audit.ts "$PUBLIC_CLONE"
)
```

The command verifies the inventory, compiles the schemas with local Ajv
without external retrieval, explicitly selects operation and response
definitions, checks the common header and full request, and checks request
and candidate digests. The version-negative case must fail only at the
version constraint. Five canonical vectors and the Ed25519 receipt vector
are checked. A separate Python standard-library encoder checks the same
bytes and digests and exercises lexical integer and invalid-input cases.
The receipt signature is checked with Node crypto and the vector's public
test key. A zero exit establishes the listed structural checks only.

## Fixture compatibility

All 15 fixtures and 16 request steps were inspected. All requests map to
an explicit schema and match the expected header and request validation
outcome. All request and candidate digests match. The expected responses
are outcome descriptions, not complete wire responses. Every behavioural
row remains BLOCKED until independently implemented enforcement is tested.

| Fixture category | Request | Structural result | Behavioural limitation |
| --- | --- | --- | --- |
| incompatibility | discover_capabilities | Expected version rejection | Negotiation enforcement unqualified |
| unauthorized | submit_job | Valid | Provider authorization unqualified |
| stale_capability | submit_job | Valid | Freshness enforcement unqualified |
| wrong_candidate_or_policy | submit_job | Valid | Effective policy binding unqualified |
| same_key_duplicate | submit_job | Valid | Durable idempotency unqualified |
| changed_key_payload | submit_job | Valid | Conflict fencing unqualified |
| expired_lease | submit_job | Valid | Lease enforcement unqualified |
| replayed_lease | submit_job | Valid | Consumed and expired are both set |
| lost_submit_reply | submit_job, query_status | Valid | Durable recovery unqualified |
| worker_restart_mid_job | query_status | Valid | Restart enforcement unqualified |
| cancel_race | cancel_job | Valid | Atomic cancellation unqualified |
| cross_session_artifact_isolation | fetch_artifact | Valid | Session isolation unqualified |
| read_only_violation | write_artifact | Valid | Read-only enforcement unqualified |
| output_truncation | fetch_artifact | Valid | Output enforcement unqualified |
| receipt_tamper | verify_receipt | Valid | Runtime receipt verification unqualified |

## Discrepancies and decisions

- The canonical profile restricts RFC 8785 to safe integral numbers and
  Unicode scalar strings. It is not unrestricted JCS. TypeScript accepts
  parsed 2.0 and 2e0 as integer 2. The proposed Python encoder accepts
  only Python int and rejects float values produced by those lexical
  forms. The independent Python profile normalizes exact integral values.
  Agree ingress semantics before accepting a wire pin.
- The common message ID pattern accepts a final newline under Python
  regular-expression matching and rejects it under ECMAScript matching.
  Specify a portable whole-string constraint. The full operation schema
  may allow wider identifiers than the common header, so both are required.
- The response and artifact documents are definition containers. Empty
  objects pass their roots. Select the intended definition explicitly and
  require response type and request binding. The receipt vector authenticates
  the specified preimage, but job-to-worker, tenant, attempt and effective
  policy binding require an independently authenticated association.
- The qualification tool uses Python assertions, which disappear under
  optimized execution, and ordinary JSON loading, which accepts duplicate
  keys. Date-time checking also depends on the installed format checker
  support. Require explicit checks, strict parsing and a negative
  date-time control in the qualified environment.
- The replayed-lease fixture sets both expired and consumed flags and
  expects expired_lease. Add an unexpired consumed fence case and a distinct
  stale epoch case. ADR 004 allows new submissions after idempotency expiry,
  while the protocol requires replay protection throughout the replay
  window. Define durable tombstone lifetime and fail-closed recovery.
- Verify cancellation before admission, during admission, after completion,
  lost acknowledgement, restart and stale cancellation against durable
  provider enforcement. Missing history cannot establish non-execution.
  Specify event digest fields and the first-chain value, expiry behaviour,
  transfer-token presentation and scope before joint acceptance.

The [provider coordination thread](https://github.com/mikeholownych/homelab-ai/pull/68#issuecomment-8150541801)
records the proposal discussion. No provider source is modified here.

## Reference and review

The XERJ lexical search for public schema traversal returned unrelated
results. The independently inspected MIT
`epoberezkin/json-schema-traverse` revision
`6b45983cd76270042cc79527da5c8972f13599ec`, `index.js:37-83`,
informed the distinction between schema positions and literal data.
The current traversal independently handles the newer dialect and resolved
resource identities. No code was copied. The native XERJ submission boundary
remains unqualified. A sanitized no-autofill preview was reviewed, and the
GitHub-only submission from an isolated environment lacked authentication.

Independent read-only review identified incomplete audit evidence and
operation binding. The audit now checks exact fixture and vector counts,
operation identity, intended negative errors and expected schema probes.
C27 and C33–C35 exercise these boundaries. The referenced-literal resource
base scenario was independently checked with a nested resource and a
cross-document reference.
