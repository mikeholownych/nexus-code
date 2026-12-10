# Nexus SDK — integrator note

This page is the integrator-facing compatibility note. The specification is [`v1.4.0/SDK.md`](v1.4.0/SDK.md). This page does not restate that API.

## Transport

A client starts the sidecar as a child process and speaks newline-delimited JSON on its stdin and stdout. A sidecar started with `--listen` also accepts an opt-in unix socket. There is no TCP, HTTP, or WebSocket listener. The message reference is [`PROTOCOL.md`](PROTOCOL.md).

The TypeScript entry point that does this today is `cli/src/lib.ts`.

## Supported versions

These two rows are the versions a client can rely on today. Which Nexus release each library API version supports, and whether an SDK version tracks a Nexus minor or bumps its own major on a breaking change, are not decided (Q6). The deprecation minimum and the rollback procedure before the first publish are not decided (Q15).

| Ledger | Field | Value |
|---|---|---|
| docs/protocol/LIB_API_VERSIONS.json | newest api_version | 2 |
| docs/protocol/VERSIONS.json | newest protocol | 1 |

A client speaks an inclusive protocol range. A sidecar that shares no version with that range answers `initialize` with `UNSUPPORTED_PROTOCOL`, and `SidecarClient.initialize()` surfaces that code. There is no silent downgrade. `NexusClient.connect()` maps that mismatch to `PROTOCOL_ERROR`. The current protocol range is 1 to 1.

Removing or changing an export needs a new ledger entry. How many releases an export stays deprecated before removal is not decided (Q15).

## Runnable example

[`examples/sdk/sdk.mjs`](../examples/sdk/sdk.mjs) drives a verified task end to end through `NexusClient` (`connect`, `runTask`, `receipt`, and optional experimental `verifyReceiptChain`) against `cli/dist/lib.js` and exits `0` only when the outcome is `VERIFIED`. `cli/test/sdk_example.test.ts` runs it in CI against a local scripted gateway. See [`examples/sdk/README.md`](../examples/sdk/README.md).

## Sandbox and network residual limits

- Default network allowlist hosts (`registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `index.crates.io`, `static.crates.io`, `proxy.golang.org`, `sum.golang.org`, `github.com`, `raw.githubusercontent.com`) and any operator-configured allowlisted registry hosts can still receive data through authenticated upload or publish operations; this residual risk remains with network access enabled.
- `--sandbox-network` is an explicit unrestricted-network escape hatch for sandboxed commands and overrides domain allowlisting when enabled.
