# Nexus SDK — integrator note

This page is the integrator-facing compatibility note. The specification is [`v1.4.0/SDK.md`](v1.4.0/SDK.md). This page does not restate that API.

## Transport

A client starts the sidecar as a child process and speaks newline-delimited JSON on its stdin and stdout. A sidecar started with `--listen` also accepts an opt-in unix socket. There is no TCP, HTTP, or WebSocket listener. The message reference is [`PROTOCOL.md`](PROTOCOL.md).

The TypeScript entry point that does this today is `cli/src/lib.ts`.

## Supported versions

The compatibility mapping and deprecation policy are owner-decided in [`v1.4.0/SDK.md`](v1.4.0/SDK.md) §7.

| SDK API | Supported Nexus Code | Sidecar protocol |
|---|---|---|
| SDK API v2 | Nexus Code 1.4.x | Sidecar protocol v1 |

| Ledger | Field | Value |
|---|---|---|
| docs/protocol/LIB_API_VERSIONS.json | newest api_version | 2 |
| docs/protocol/VERSIONS.json | newest protocol | 1 |

SDK API v2 first ships with Nexus Code 1.4.0. A client speaks an inclusive protocol range. A sidecar that shares no version with that range answers `initialize` with `UNSUPPORTED_PROTOCOL`, and `SidecarClient.initialize()` surfaces that code. There is no silent downgrade. `NexusClient.connect()` maps that mismatch to `PROTOCOL_ERROR`. The current protocol range is 1 to 1. Nexus Code versions outside the table are unsupported for this SDK API.

Removing or changing an export needs a new ledger entry and a migration note. A deprecated export remains available for at least two SDK API releases or 90 days, whichever is longer. For a major incompatibility, roll back to the last compatible release, fail closed for incompatible protocol pairings, mark the affected version deprecated, and publish an advisory and corrected release when publishing is authorized.

## Runnable example

[`examples/sdk/sdk.mjs`](../examples/sdk/sdk.mjs) drives a verified task end to end through `NexusClient` (`connect`, `runTask`, `receipt`, and optional experimental `verifyReceiptChain`) against `cli/dist/lib.js` and exits `0` only when the outcome is `VERIFIED`. `cli/test/sdk_example.test.ts` runs it in CI against a local scripted gateway. See [`examples/sdk/README.md`](../examples/sdk/README.md).

## Sandbox and network residual limits

- Sandboxed commands have no network by default. The current `--sandbox-network` and `NEXUS_SANDBOX_NETWORK` options enable unrestricted network access; the runtime does not yet enforce a registry-host allowlist. When unrestricted network is enabled, approved commands can send any data they can read to arbitrary destinations, including through authenticated upload or publish operations.
- The v1.4.0 plan requires a default registry allowlist with an explicit unrestricted-network escape hatch. Do not treat that allowlist as implemented until the proxy and bypass-resistance validation in `docs/v1.4.0/SDK.md` has passed.
