# S-2 proxy enforcement qualification

**Status:** Linux Bubblewrap bridge and focused bypass checks pass. The complete S-2 ecosystem and platform qualification matrix remains pending; this record does not claim that matrix is complete.

## Test environment

- Ubuntu 24.04.5 LTS, x86_64
- Node.js v24.11.1
- Bubblewrap 0.13.1
- Tests used a throwaway `HOME` and `CARGO_TARGET_DIR`.

## Bridge and bypass results

Command:

```sh
HOME=$(mktemp -d) CARGO_TARGET_DIR=$(mktemp -d) node --import tsx --test \
  test/sandbox_network_proxy.test.ts \
  test/sandbox_network_allowlist.test.ts \
  test/sandbox_profiles.test.ts \
  test/sandbox_network_bridge.test.ts
```

Result: **92 tests, 85 passed, 0 failed, 7 skipped**. Six skips require macOS/Seatbelt; one live registry test is opt-in and was run separately below.

The live Bubblewrap bypass probe measured:

| Attempt from `--unshare-net` | Result |
| --- | --- |
| Direct TCP to `1.1.1.1:80` | `ENETUNREACH` |
| Direct IPv6 TCP to `2606:4700:4700::1111:80` | `ENETUNREACH` |
| UDP send to `8.8.8.8:53` | `ENETUNREACH` |
| In-box DNS lookup for `registry.npmjs.org` | `EAI_AGAIN` |
| `curl --noproxy '*'` direct request | Exit 7 (connect failed) |
| Non-allowlisted HTTP request through the bridge | Exit 22; proxy returned 403 |
| Proxy variables inside the sandbox | All HTTP(S) aliases use `127.0.0.1`; `NO_PROXY` and `no_proxy` are empty |

The host proxy listens on an owner-only Unix socket (`0600`) inside a private temporary directory (`0700`). Bubblewrap bind-mounts that directory read-only and always uses `--unshare-net`. A small in-namespace forwarder binds only to loopback and carries bytes to the UDS. Docker and Seatbelt network opt-ins currently refuse rather than grant direct networking.

## Proxy policy checks

The focused proxy tests passed for private and special DNS answer rejection, allowlist and explicit wildcard matching, CONNECT/SNI matching, SNI mismatch rejection, off-list follow-up redirects, HTTP absolute-form forwarding, corporate HTTP CONNECT chaining, and corporate HTTPS CONNECT chaining with proxy authentication. The CONNECT proxy does not intercept TLS or install a custom CA. A corporate proxy was exercised with local test fixtures; no production corporate proxy or private registry was available for qualification.

Live registry command:

```sh
HOME=$(mktemp -d) CARGO_TARGET_DIR=$(mktemp -d) \
  NEXUS_TEST_LIVE_SANDBOX_EGRESS=1 node --import tsx --test \
  --test-name-pattern='allowlisted HTTPS and HTTP' test/sandbox_network_bridge.test.ts
```

Result: **1 passed, 0 failed**. Both `https://registry.npmjs.org/` and `http://registry.npmjs.org/` (which redirects to HTTPS) completed through the proxy.

## Measured process startup overhead

Fifteen `true` launches per profile were measured with `performance.now()`, comparing network-disabled Bubblewrap with proxy-enabled Bubblewrap on this host. Results are startup wall time, not package-install overhead:

| Profile | Samples | Median | P90 | Minimum |
| --- | ---: | ---: | ---: | ---: |
| Bubblewrap, network disabled | 15 | 15.76 ms | 20.94 ms | 14.37 ms |
| Bubblewrap, proxy bridge enabled | 15 | 217.74 ms | 224.25 ms | 204.10 ms |
| Added median startup time |  | **201.98 ms** |  |  |

## Residual risk and remaining qualification

An authenticated request to an allowed registry or GitHub host can still upload workspace data; S-2 restricts destinations and network paths, not the meaning or size of allowed uploads.

The default lockfile install matrix for npm, pnpm, yarn, pip, uv, poetry, cargo, and go; real-project smoke tests; evaluator suites; T4 fault injection; per-install overhead; private-registry operation; and the Ubuntu 22.04, Debian 12, Fedora 40, and macOS Seatbelt platform matrix were **not run** here. They remain required qualification work before release readiness can be claimed.
