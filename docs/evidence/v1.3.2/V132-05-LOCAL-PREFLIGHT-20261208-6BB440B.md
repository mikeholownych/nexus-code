# V132-05 Exact-Head Local-Provider Preflight (2026-12-08)

**Classification: `NOT_ESTABLISHED`.** The preflight failed before inference dispatch. This is a provider-readiness blocker, not a failed coding task and not a completed V132-05 qualification.

## Candidate identity

- Release candidate: `release/v1.3.2` at `6bb440b14f5ec1569cee9680e283dbbf606da403`.
- Candidate tree: `3e91f54270fab1f0d6925cfb54d6624f48cc8bd7`.
- Preflight executable reported version `1.3.1`, commit `6bb440b14f5e`, and `dirty: false`.
- The source checkout was a separate, clean worktree. The qualification worktree was not modified to retain this report.

## Preparation completed

On the exact candidate worktree:

- `npm ci --prefix cli` — passed (the package install printed its esbuild install-script advisory).
- `CARGO_TARGET_DIR="$PWD/core/target" make build` — passed; this built the Rust worker and TypeScript CLI in the worktree.
- `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest scripts/test-configure-github-community.py` — 7 tests passed.
- `node cli/bin/nexus.js --version` — reported `1.3.1 (6bb440b14f5e, codex/v132-local-qualification-20261208-exact)`.

The inference endpoint configuration and custom CA check passed. No credential value was printed or copied into this record.

## Preflight result

Command:

```sh
nexus doctor --deep --read-only --json
```

The raw output was captured at `/tmp/nexus-v132-attempt24/doctor.json` (SHA-256 `4be20c6329f81dad3c153b08c8894ecd5f557fb3dd2935cd9801f22ad5c35ad6`). A sanitized, reviewable extract is checked in alongside this report as [`V132-05-LOCAL-PREFLIGHT-20261208-6BB440B-DOCTOR-SUMMARY.json`](V132-05-LOCAL-PREFLIGHT-20261208-6BB440B-DOCTOR-SUMMARY.json), SHA-256 `00701280636a97f687e61982cc3b652c16670c05edb02eec2515254b767fd160`. The doctor ran at `2026-12-08T07:25:46.525Z` and exited `2` with 17 passes, 3 warnings, 1 failure, and 17 skips.

Relevant checks:

| Check | Result | Observation |
|---|---|---|
| `endpoint.configured` | pass | Configured endpoint was `https://10.0.8.5:8443/v1`. |
| `config.custom_ca` | pass | The configured CA was accepted. |
| `endpoint.reachable` | fail | `ECONNREFUSED 10.0.8.5:8443`. |
| `endpoint.authenticated` | skip | Not reached after endpoint reachability failed. |
| `model.available` | skip | Not reached. |
| `inference.verified` | skip | Not reached. |

No model inference request was made, no coding task was started, and no provider result can be inferred from this preflight. In particular, this result does not establish a TLS failure: the configured CA check passed and the observed failure was connection refusal before an HTTPS connection could be made.

## Disposition

V132-05 remains `NOT_ESTABLISHED` on this candidate. Local-provider qualification must resume only after the endpoint is reachable and a fresh preflight passes. A subsequent task run must still demonstrate persisted finite limits, a controlled restart and explicit resume, independent verification, and the required current-candidate review records. Do not treat this preflight or the successful build/unit test as substitutes for that end-to-end result.

The inference host was under separate investigation when this record was prepared. No host configuration or service was changed as part of this preflight or this evidence update.
