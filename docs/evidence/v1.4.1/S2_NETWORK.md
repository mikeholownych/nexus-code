# S-2 network qualification, 2026-12-13

**G-7 remains ledger closed, qualification pending.** This source run covers
`2741de615956ea37b23227297dce9ce7e6cc7c4c` on Ubuntu 24.04.5 x86_64 with
Node 24.11.1 and Bubblewrap 0.13.1. It does not qualify a release artifact.
See [the S-2 matrix](../../v1.4.0/SECURITY_SCOPE.md) and [PL-Q2](../../v1.4.1/PLAN.md#6-owner-decisions-2026-12-13).

## Default network policy

Each probe launched through `wrapSandboxedCommand` in Bubblewrap mode with
network access through the default allowlist, a throwaway home and a disposable
workspace. Elapsed milliseconds include startup and, where noted, lock creation.
They are single observations. They do not establish overhead.

| Ecosystem | Default | Observation and follow-up | Corporate upstream | Private registry |
| --- | --- | --- | --- | --- |
| npm | PASS | CLI manifest and lock, `npm ci --ignore-scripts --no-audit --no-fund`, 5499 ms | NOT RUN | NOT RUN |
| pnpm | FAIL | Corepack aborted. Standalone 10.34.10 hit EROFS creating a link in the default store. A workspace store passed lock creation and frozen install in 3308 ms. | NOT RUN | NOT RUN |
| Yarn | FAIL | Corepack aborted. Standalone 1.22.22 received 403 for registry.yarnpkg.com. Using registry.npmjs.org passed lock creation and frozen install in 1805 ms. | NOT RUN | NOT RUN |
| pip | PASS | Pinned requirements with idna 3.10, no dependencies, workspace target, 7117 ms | NOT RUN | NOT RUN |
| uv | PASS | Python 3.12, idna 3.10, lock then frozen sync without installing the project, 973 ms | NOT RUN | NOT RUN |
| Poetry | PASS | Same Python fixture, lock then install without the root package, 10646 ms | NOT RUN | NOT RUN |
| Cargo | PASS | Generated a lock for itoa 1.0.15, installed with `cargo install --path . --locked` and ran the executable in 1200 ms. Initial rustup invocation lacked a default compiler. Explicit compiler and workspace cache passed locked fetch of core dependencies for Linux x86_64 in 3215 ms. | NOT RUN | NOT RUN |
| Go | PASS | Initial read-only install required indirect dependencies and tidy rejected a nested module cache. With a separate module directory, tidy and `go install -mod=readonly .` passed in 11392 ms. Explicit Go executable downloaded and verified rsc.io/quote v1.5.2 dependencies in 3042 ms. | NOT RUN | NOT RUN |

The standalone JS managers used a private fixture with is-number 7.0.0 and
scripts disabled. Tool provisioning first failed on a read-only npm cache.
An explicit workspace cache fixed provisioning. No allowlist changes were made.
No corporate proxy or private registry was supplied for these runs. An
authenticated publish can still upload data to an allowed registry host.

## Suite evidence and remaining rows

- **PASS** on Linux for the focused proxy, allowlist, bridge and sandbox profile
  tests. From `cli`, run `NEXUS_TEST_LIVE_SANDBOX_EGRESS=1 node --import tsx --test test/sandbox_network_proxy.test.ts test/sandbox_network_allowlist.test.ts test/sandbox_network_bridge.test.ts test/sandbox_profiles.test.ts`.
  90 passed, including live HTTP and HTTPS. Six Seatbelt cases skipped.
- **PASS** for `node scripts/real_project_smoke.mjs --require-all --json` with a
  scripted gateway. All four results were REGRESSION_FREE. The JavaScript,
  Makefile, deeply nested and Python fixtures took 5171, 3680, 5530 and 4527 ms.
  The first invocation stopped at the missing release binary. The retry used
  `cargo build --release --locked --manifest-path core/Cargo.toml --bin harness-core --bin nexus-tui`
  and `npm --prefix cli run build`.
- **NOT RUN** for the evaluator suites, T4 fault injection, matched command
  and install overhead, Ubuntu 22.04, Debian 12, Fedora 40 and macOS Seatbelt.
  Ubuntu 24.04 remains partial as shown above. Platform support is unchanged.
