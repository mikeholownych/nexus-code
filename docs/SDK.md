# Nexus SDK — integrator note

This page is the integrator-facing compatibility note. The specification is [`v1.4.0/SDK.md`](v1.4.0/SDK.md). This page does not restate that API.

## Transport

A client starts the sidecar as a child process and speaks newline-delimited JSON on its stdin and stdout. A sidecar started with `--listen` also accepts an opt-in unix socket. There is no TCP, HTTP, or WebSocket listener. The message reference is [`PROTOCOL.md`](PROTOCOL.md).

The TypeScript entry point that does this today is `cli/src/lib.ts`.

## Supported versions

The compatibility mapping and deprecation policy are owner-decided in [`v1.4.0/SDK.md`](v1.4.0/SDK.md) §7.

| SDK API | Supported Nexus Code | Sidecar protocol |
|---|---|---|
| SDK API v3 | Nexus Code 1.4.x | Sidecar protocol v1 |
| SDK API v2 | Nexus Code 1.4.x | Sidecar protocol v1 |

| Ledger | Field | Value |
|---|---|---|
| docs/protocol/LIB_API_VERSIONS.json | newest api_version | 3 |
| docs/protocol/VERSIONS.json | newest protocol | 1 |

SDK API v3 first ships with Nexus Code 1.4.1. SDK API v2 first ships with Nexus Code 1.4.0. A client speaks an inclusive protocol range. A sidecar that shares no version with that range answers `initialize` with `UNSUPPORTED_PROTOCOL`, and `SidecarClient.initialize()` surfaces that code. There is no silent downgrade. `NexusClient.connect()` maps that mismatch to `PROTOCOL_ERROR`. The current protocol range is 1 to 1. Nexus Code versions outside the table are unsupported for this SDK API.

Removing or changing an export needs a new ledger entry and a migration note. A deprecated export remains available for at least two SDK API releases or 90 days, whichever is longer. For a major incompatibility, roll back to the last compatible release, fail closed for incompatible protocol pairings, mark the affected version deprecated, and publish an advisory and corrected release when publishing is authorized.

## Runnable example

[`examples/sdk/sdk.mjs`](../examples/sdk/sdk.mjs) drives a verified task end to end through `NexusClient` (`connect`, `runTask`, `receipt`, and optional experimental `verifyReceiptChain`) against `cli/dist/lib.js` and exits `0` only when the outcome is `VERIFIED`. `cli/test/sdk_example.test.ts` runs it in CI against a local scripted gateway. See [`examples/sdk/README.md`](../examples/sdk/README.md).

## Sandbox and network residual limits

- Sandboxed commands have no network by default. Linux Bubblewrap's allowlisted network profile routes traffic through the host proxy over a private Unix socket and rejects direct routes, in-box DNS, private-address rebinding, and CONNECT/SNI mismatches. This implementation is limited to Bubblewrap on Linux; Docker and Seatbelt network opt-ins fail closed until equivalent proxy-only enforcement is available.
- `--sandbox-network` and `NEXUS_SANDBOX_NETWORK` request allowlisted proxy access on Linux Bubblewrap. Operators can extend the defaults with comma-separated DNS names or explicit wildcard rules in `NEXUS_SANDBOX_NETWORK_ALLOWLIST`. The proxy rejects off-list connection targets. For plain HTTP it checks the host on the first plain HTTP request and forwards later bytes to the same pinned destination without rechecking subsequent request headers. For HTTPS it checks CONNECT and the initial TLS server name without inspecting encrypted requests. An authenticated upload or publish to an allowed registry host can send data to that host. See [the v1.4.0 security scope](v1.4.0/SECURITY_SCOPE.md) and [S-2 qualification evidence](evidence/v1.4.0/S2_PROXY_QUALIFICATION.md). The full ecosystem and platform matrix remains pending.

## Read the worktree verification gate

With a connected API v3 client, call `await client.gateStatus({ cwd })` with
the active workspace directory. Use `{ cwd, branch }` to select a checked-out
branch in the same repository. The method requires the `gate.status` capability.
The response reports the current verification match, its reason and the
checked branch, commit, tree and timestamp. It cannot approve a merge.
API v2 clients continue to work without this method.

To protect Nexus sessions from a security layer, see the [integration guide](INTEGRATION_GUIDE.md).
