# Q1 changed-line coverage baseline

## Baseline and threshold

The cumulative v1.4.0 CLI source diff from v1.3.2 contains 660 coverable added lines. The Node 22 T0 unit tier covered 42 of those lines, for `42 / 660 * 100 = 6.363636...%`. CI sets the required changed-line floor to **6.37%**, the ceiling of that measured rate to two decimal places, so rounding cannot place the gate below the baseline. This static changed-line floor is separate from SDK-0 Q19's specified NF-11 parity scenario coverage.

The measurement is complete: c8 `--all` emitted LCOV records for all 360 CLI TypeScript source files. All six changed source files have LCOV records, including files with no executed coverage. The diff reporter fails a positive threshold when any changed source file is missing from LCOV; a complete diff with no coverable added lines is not applicable.

| Changed source file | Added lines | Coverable lines | Covered lines |
| --- | ---: | ---: | ---: |
| `cli/src/acp/mapping.ts` | 1 | 1 | 0 |
| `cli/src/nexus_client.ts` | 450 | 450 | 0 |
| `cli/src/protocol.ts` | 33 | 33 | 25 |
| `cli/src/session.ts` | 2 | 2 | 1 |
| `cli/src/sidecar.ts` | 120 | 120 | 16 |
| `cli/src/sidecar_client.ts` | 54 | 54 | 0 |
| **Total** | **660** | **660** | **42** |

Baseline reference: v1.3.2 commit `fe9d993d1211af931bdffa138bef48b9283876f6`; v1.4.0 release head at measurement `f0cd0e26207d4683ed6919dee8d70960a1305568`.

## Reproduction

Runtime was Node `v22.24.0`, matching CI's Node 22 coverage job. The T0 suite passed 122/122 tests and c8 exited 0. The generated JSON report had `complete: true`, `eligible: 660`, `covered: 42`, `percent: 6.36`, and `unmeasuredFiles: []`.

```sh
Q1_TEST_HOME=$(mktemp -d /var/tmp/nexus-q1-home-XXXXXX)
TMPDIR=/var/tmp/nexus-q1-tmp \
HOME="$Q1_TEST_HOME" \
XDG_CONFIG_HOME="$Q1_TEST_HOME/.config" \
XDG_DATA_HOME="$Q1_TEST_HOME/.local/share" \
XDG_STATE_HOME="$Q1_TEST_HOME/.local/state" \
XDG_CACHE_HOME="$Q1_TEST_HOME/.cache" \
CARGO_TARGET_DIR=/home/mike/nexus-wt-targets/q1-static-quality \
NEXUS_CORE_BIN=/home/mike/nexus-wt-targets/q1-static-quality/release/harness-core \
npm exec --yes --package=node@22 -- node cli/scripts/run_coverage.mjs --tier=unit --out coverage/unit-lcov.info

node cli/scripts/diff_coverage.mjs \
  --lcov cli/coverage/unit-lcov.info \
  --base fe9d993d1211af931bdffa138bef48b9283876f6 \
  --min 0 \
  --json /var/tmp/q1-complete-baseline-node22.json
```

The zero threshold above was used only to generate and inspect the baseline report. CI enforces `--min 6.37` and aggregates `diff-coverage` into the required `test-matrix` check.
