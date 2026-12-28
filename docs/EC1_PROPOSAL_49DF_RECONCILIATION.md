# EC-1 proposal 49df reconciliation

This is a separate offline review of
[Homelab-AI 49dfec6ba4cdb94760020d1d9845c4c67ea3f884](https://github.com/mikeholownych/homelab-ai/commit/49dfec6ba4cdb94760020d1d9845c4c67ea3f884).
The earlier d598 review remains reproducible. Neither revision is an accepted
consumer pin. The five approved architectural decisions remain unchanged.

## Evidence

The proposed and independently computed digest is
`sha256:2d26fa4823eba15daba3852cde0f725f3a7d8ee9414e89872051405074e7aa0a`.
The inventory contains 39 raw Git blobs. An independent Python standard-library
check enumerated the contract paths, compared every file hash, and hashed the
UTF-8 canonical manifest body with its digest excluded. The manifest itself is
excluded from the inventory and the source revision is bound separately.

Fetch the exact revision into a public Git clone, then run from `cli/`

```sh
(
  set -eu
  : "${PUBLIC_CLONE:?Set PUBLIC_CLONE to the public provider clone}"
  audit_home=$(mktemp -d)
  trap 'rm -r -- "$audit_home"' EXIT
  export HOME="$audit_home" XDG_CONFIG_HOME="$audit_home/config"
  export XDG_CACHE_HOME="$audit_home/cache" XDG_DATA_HOME="$audit_home/data"
  export NEXUS_HOME="$audit_home/nexus" NEXUS_STATE_DIR="$audit_home/state"
  export CARGO_TARGET_DIR="$PWD/../.cargo-target"
  node --import tsx test/ec1_proposal_d598_audit.ts "$PUBLIC_CLONE" 49df
  node --import tsx test/ec1_proposal_d598_audit.ts "$PUBLIC_CLONE" d598
)
```

The audit reads Git objects without executing provider code. It checks nine
schemas, seven operation mappings, 16 fixtures and 17 requests for 49df. The
independent TypeScript and Python encoders pass five supplied canonical vectors
and reproduce the receipt preimage. TypeScript verifies the Ed25519 signature.
The common header is projected from the flat
request, and response and artifact definitions are selected explicitly.
The schema containers alone accept empty objects, so they cannot be used as
receipt validators. Both language regex probes reject the trailing newline
that differed in d598. These checks qualify the supplied examples, not a
deployed provider or a complete wire implementation.

## Changes and remaining decisions

| Area | 49df disposition |
| --- | --- |
| Canonical numbers | Integral float representations are normalized by the proposed Python encoder. Safe-integer bounds and UTF-16 ordering remain part of the restricted profile. Agree on ingress handling of numeric precision loss and duplicate keys before accepting a wire contract. |
| Schema mapping | All declared operations and supplied request examples pass the independent audit. Container schemas require explicit definition selection. Production response selection and bounded input parsing remain unqualified. |
| Lease cases | The consumed-but-unexpired and stale-epoch fixtures are now distinct. Provider-side durable fencing and atomic admission still require runtime tests. |
| Cancellation | The proposal specifies a bound durable tombstone and attempt-based status lookup. Admission ordering, lost acknowledgements and restart behaviour require independently executed provider tests. |
| Retention and artifacts | The ADR now requires reconciliation before an uncertain replay. The protocol specifies token binding and artifact content checks. Enforcement, retention expiry and cross-session isolation remain unqualified. |
| Receipts and events | The supplied signature vector verifies. The proposed event preimage and initial chain rule are documented. Runtime trust-root scope, key rotation and revocation, and event chain recovery remain unqualified. |

Provider review threads remain open. The provider's qualification tooling and
runtime are not executed by this audit. In particular, a passing vector cannot
establish authenticated receipt acceptance or provider enforcement. Record
joint agreement only after both sides explicitly qualify the same immutable
revision and digest.

The proposal-specific completeness and probe expectations are covered by
mutations C36 and C37 alongside the existing catalogue. No remote routing is
enabled.

The 49df audit also checks the supplied write-artifact bytes, canonical
base64url, length and digest, idempotency identity and content comparison, and
the distinct expired, consumed and stale lease fixture preconditions.
C47–C54 exercise these offline fixture checks. C55–C58 exercise their
dispatch through the audit. They qualify the audit's
interpretation of the examples, not artifact application, provider admission,
lease enforcement or authenticated receipt validation.
