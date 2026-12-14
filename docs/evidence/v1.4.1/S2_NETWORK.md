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

## Second source run, 2026-12-14

**G-7 remains ledger closed, qualification pending.** This run covers
`d21ede9f6` (the `release/v1.4.1` tip after #1364) on Ubuntu 24.04.5 x86_64 with
Bubblewrap 0.13.1. The host `node` was v26.15.0, which is newer than the
supported Node 22 and 24; the sandboxed installs used the tools named below. It
does not qualify a release artifact.

**Method.** `scripts/s2_install_matrix.mjs` runs each lockfile install through
the production path, `nexus verify --sandbox bwrap --sandbox-network`, from a
throwaway `HOME` that exposes the toolchains the way the sandbox expects (under
`HOME` and on `PATH`). Each ecosystem has a one-dependency fixture with a
committed lockfile (is-number 7.0.0, idna 3.10, itoa 1.0.15, rsc.io/quote
v1.5.2), caches in the workspace, and scripts disabled. "Corporate upstream" sets
`HTTPS_PROXY` and `HTTP_PROXY` for the operator process to a local CONNECT-only
proxy that logs each target. Every cell below is three runs with identical
results. The baseline is the same command, unsandboxed, in a fresh copy with a
cold cache.

| Ecosystem | Default | Corporate upstream | Operator-configured registry |
| --- | --- | --- | --- |
| npm 11.21.3 | PASS | PASS | PASS with `registry.npmmirror.com` and `cdn.npmmirror.com` allowlisted. With only the first host the tarball redirect to the second was refused (E403). |
| pnpm 10.34.10 | PASS (workspace store and XDG directories) | PASS | NOT RUN |
| Yarn 1.22.22 | **FAIL**: `yarn.lock` resolves through `registry.yarnpkg.com`, which is not a default host; every attempt is refused and the run ends after about 14 s | PASS with `registry.yarnpkg.com` added | NOT RUN |
| pip 24.0 | PASS | PASS | PASS with `pypi.tuna.tsinghua.edu.cn` allowlisted; refused without it |
| uv 0.5.9 | PASS | PASS | NOT RUN |
| Poetry 2.4.1 | PASS | PASS | NOT RUN |
| Cargo 1.95.0 | PASS | PASS | NOT RUN |
| Go 1.24.0 | PASS | PASS | NOT RUN |

Yarn with `registry.yarnpkg.com` added through `NEXUS_SANDBOX_NETWORK_ALLOWLIST`
passed in all three runs. No default allowlist change was made. Whether Yarn's
registry host belongs in the default set is an owner decision.

**Findings**

- **Corepack-managed pnpm and Yarn fail.** Corepack downloads the package
  manager itself with its own HTTP client. On Node 26 that client fails with
  `invalid onError method` when a proxy is configured. On Node 24 it ignores the
  proxy and fails the in-box DNS lookup (`EAI_AGAIN`), and with
  `NODE_USE_ENV_PROXY=1` the request is cancelled. The standalone binaries
  above avoid Corepack and pass. A project that pins its package manager through
  Corepack needs the manager provisioned before the sandboxed install.
- **Toolchains under `HOME` must be exposed.** A rustup-managed Cargo is not
  found when `HOME` is replaced by an empty directory, because the sandbox
  mounts toolchains by their path under `HOME`. This is the earlier "no default
  compiler" observation; it is not a network failure.
- **A corporate upstream proxy sees IP addresses, not host names.** The sandbox
  proxy resolves the name, checks the address and connects to the pinned
  address, so the upstream receives `CONNECT <ip>:443` (for example
  `104.16.0.34:443`, `151.101.0.223:443`). A corporate proxy that filters by
  host name will refuse these. This follows from pinning against DNS rebinding.
- **An internal registry on a private address is refused by design** (the
  proxy connects only to public addresses). No live private-address registry was
  run; the refusal rests on the existing proxy tests.
- Unauthenticated installs only. An authenticated publish to an allowed
  registry host can still upload data.

**Overhead.** Median of three runs, verifier duration inside the sandbox against
the unsandboxed install on the same machine. The sandboxed figure includes
starting the sandbox and routing every connection through the host proxy. One
machine, one network, small fixtures: these are observations, not a bound.

| Ecosystem | Unsandboxed ms | Sandboxed ms | Added ms |
| --- | --- | --- | --- |
| npm | 1016 | 5661 | 4645 |
| pnpm | 1617 | 3602 | 1985 |
| Yarn (registry allowed) | 862 | 2574 | 1712 |
| pip | 2912 | 6992 | 4080 |
| uv | 162 | 1342 | 1180 |
| Poetry | 2995 | 15618 | 12623 |
| Cargo | 302 | 1751 | 1449 |
| Go | 858 | 3373 | 2515 |

**Other Linux distributions (focused tests only).** The proxy, allowlist,
bridge and sandbox-profile tests (`sandbox_network_proxy`,
`sandbox_network_allowlist`, `sandbox_network_bridge`, `sandbox_profiles`) were
run with `NEXUS_TEST_LIVE_SANDBOX_EGRESS=1` in privileged containers with
Node 22. These are not the ecosystem install matrix above.

| Platform | Bubblewrap | Git | Result |
| --- | --- | --- | --- |
| Ubuntu 24.04 (host, from the first run) | 0.13.1 | 2.43 | 90 pass, 0 fail, 6 skipped |
| Debian 12 | 0.8.0 | 2.39 | 96 tests: 90 pass, 0 fail, 6 skipped |
| Fedora 40 | 0.10.0 | 2.49.0 | 96 tests: 90 pass, 0 fail, 6 skipped |
| Ubuntu 22.04 | 0.6.1 | 2.34.1 | **one failure, fixed in #1366**; then 99 tests: 93 pass, 0 fail, 6 skipped (the three added are the new tests) |

The skipped six are the Seatbelt cases. On Ubuntu 22.04 the worktree-inspection
test failed because `git worktree list` has no `-z` before Git 2.36; that broke
every `nexus worktree` command on that platform, not only the test (#1366).
The minimal Ubuntu and Fedora images also lacked `git` and, for Ubuntu,
`curl`; the live probes need both, and the first runs failed for that reason
alone. After installing them the sandbox itself behaved identically on all
four distributions: direct TCP, IPv6, UDP and DNS were blocked, and the
allowlisted proxy path worked. Platform support is unchanged.

**Still NOT RUN:** the evaluator suites, T4 fault injection and macOS Seatbelt;
the lockfile install matrix on the three other distributions; an
operator-configured registry for pnpm, Yarn, uv, Poetry, Cargo and Go; a
private-address registry.
