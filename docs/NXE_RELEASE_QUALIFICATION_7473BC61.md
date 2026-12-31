# NXE release-head qualification at 7473bc61

## Identity and scope

- Release head `7473bc61b0f71a116a078a30d59510979720d72c`
- Previous qualified head `35f5b858179a35031d17c787a43041ff2d8746a4`
- NXE merge `6f82c6abc56259a8fc1601da3c93848a3ac7cac2`
- Intervening merges #1615, #1678, #1644 and #1679 changed sandbox,
  authority, operation and goal tests and implementation, and release docs.
  The remote execution implementation and mutation registry were unchanged.
- The report covers this release head. The consumer fixture slice is separate
  and requires its own exact-head CI and independent review.

## Hosted evidence

| Check | Result |
| --- | --- |
| [Release CI](https://github.com/mikeholownych/nexus-code/actions/runs/52258104765) | First attempt failed `test-shard (24, 2)` and both aggregate checks. Attempt 2 passed the failed shard and both aggregate checks. The completed workflow reports success. |
| [Critical mutation](https://github.com/mikeholownych/nexus-code/actions/runs/52258104765/artifacts) | Passed on the exact release head. 31 required killed, A10, E03 and E05 blocked. |
| [CodeQL](https://github.com/mikeholownych/nexus-code/actions/runs/52258104731) | Passed. |
| Linux, macOS, diff coverage | Passed on the first attempt. macOS retry jobs skipped after the primary passed. |
| [Release-landing PR 1680](https://github.com/mikeholownych/nexus-code/pull/1680) | Its [lane check](https://github.com/mikeholownych/nexus-code/actions/runs/52258228257) and [security review gate](https://github.com/mikeholownych/nexus-code/actions/runs/52258228099) failed closed on the 988-file comparison exceeding the 300-file limit. This is a governance limitation of the release-to-main comparison. It does not establish security review. |

The first CI attempt's [failed shard](https://github.com/mikeholownych/nexus-code/actions/runs/52258104765/job/161605027693)
failed the V132-02 mid-stream SIGKILL test at
`cli/test/v132_02_acceptance_closure.test.ts:443`. The expected partial
marker contained an empty string when read. The test observes file existence
before reading a file written by the child, so a publication race is possible.
The log does not establish the root cause. The targeted test passed three
times on each local Node version. The retry passed on the same commit. No unrelated component was changed to
obtain a green run.

The hosted mutation report has registry SHA-256
`4e4fd5e0948a6eb5df55a7cb7f8c2cb6ad88e4b9ee8e29d19b0fc6805c5cf652`
and report SHA-256
`c96bd5b46e851027b157aca7b6acd4ca926dcccce5d45918f4aa5c64ca46d747`.
The artifact binds results to the release commit. Its three future controls
are excluded from the 31 required detections.

## Local evidence

Each command used a throwaway HOME and XDG directories. No live inference or
worker was contacted.

```sh
(
set -eu
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
toolchain=$(rustup show active-toolchain)
export RUSTUP_TOOLCHAIN=${toolchain%% *}
test -n "$RUSTUP_TOOLCHAIN"
export HOME="$scratch" XDG_CONFIG_HOME="$scratch/config" XDG_STATE_HOME="$scratch/state"
export XDG_CACHE_HOME="$scratch/cache" XDG_DATA_HOME="$scratch/data"
export CARGO_TARGET_DIR="$scratch/target"
npm --prefix cli run build
make lint
make security-scan
make audit
make sbom
node --test scripts/mutation/harness.test.mjs scripts/mutation/workflow.test.mjs scripts/mutation/retrospective.test.mjs
node scripts/mutation/run.mjs
cd cli
node --import tsx --test --test-name-pattern='V132-02: mid-stream SIGKILL' test/v132_02_acceptance_closure.test.ts
)
```

All commands above exited 0. The audit reported zero vulnerabilities and the
SBOM validated. Static checks ran with a separate Cargo target directory.
The build and mutation command exited 0. The local mutation report SHA-256 is
`16528912c11b6a4162b4df9fe522857b9798a16c8a043570e1a07caaf96641cd`.
The selected V132-02 test passed on Node 22.24.0 and 24.11.1 in three runs each.

Focused execution, authority, candidate, goal, verification, mutation invariant
and regression suites passed 237 tests on Node 22.24.0 and 240 on Node 24.11.1,
with no failures, cancellations or skips. The command used
`node --import tsx --test --test-concurrency=1` from `cli/` with the files
listed below. The reproduction command uses the isolated serial test runner.
Test-runner event counts can differ by Node version.

```bash
(cd cli && node scripts/run_tests.mjs \
  test/remote_execution_{client,store,authority,binding,discovery,runner}.test.ts \
  test/remote_candidate_plan.test.ts test/nxe_mutation_{invariants,retrospective}.test.ts \
  test/{authority,approval_policy,candidate_git_paths,delegation_preflight,quality_gate,quality_reviewer_runtime,goal_durable,operation_reconcile_effect,operation_semantic_conflict,git_mutation_guard}.test.ts)
```

The historical totals include a changing consumer fixture that is absent from
the release head. The release-only command above excludes that fixture. To
run it separately in a checkout of consumer revision
`99cf4a2518ef9df223c704a93db0edebbd7ea0bb` with locked dependencies, use

```sh
(cd cli && node scripts/run_tests.mjs test/ec1_consumer_conformance.test.ts)
```

The conformance fixture was separately tested on both Node versions. The consumer slice's exact-head
CI remains a separate requirement. Installed qualification, live interoperability
and production readiness are not established.
