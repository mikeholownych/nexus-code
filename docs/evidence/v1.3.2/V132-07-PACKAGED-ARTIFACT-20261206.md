# V132-07 packaged artifact evidence — 2026-12-06

## Result

PASS for the release artifact's bundled CLI runtime and Rust worker on both sequential and parallel tool dispatch. The exact Linux artifact was produced by [CI run 47685858404](https://github.com/mikeholownych/nexus-code/actions/runs/47685858404), whose source revision is `5ccdbc22eaefc2c882c875b2e28fdbb47b926adc`. The archive is `nexus-linux-x86_64-v1.3.1.tar.gz`, SHA-256 `2ff13428a29d50e0704587b7bdf88494530a3aa138e2afdf19f5012c87e2f943`. Its `compatibility.json` identifies the same revision and reports CLI, Core, TUI, and harness version `1.3.1`.

The run used Node `v24.11.1`, extracted the archive into a disposable temporary directory, imported the packaged `lib/cli/dist/agent.js`, and set the agent's Core binary to the packaged `lib/core/harness-core`. A loopback OpenAI-compatible fixture returned tool calls; no live provider or external service was used. The harness created a temporary Git repository, changed a tracked file to produce a 5,000-line diff, and added 1,000 directory entries. It ran one session with sequential tool calls and a second session with the three calls together.

| Model-visible result | Sequential bytes | Parallel bytes | Truncated | Omission metadata |
|---|---:|---:|---|---|
| `git_diff` | 32,677 | 32,677 | yes | `omitted_bytes > 0` |
| `list_dir` | 22,825 | 22,825 | yes | `omitted_entries > 0` |
| `file_tree` | 13,484 | 13,484 | yes | `omitted_entries > 0` |

Each result was at most 32,768 bytes. Parsed result JSON was byte-identical between sequential and parallel dispatch. Both turns ended with `execution=COMPLETED`. The script also checks the worker reports `harness-core 1.3.1`.

## Reproduction

Download the artifact named `nexus-linux-x86_64` from CI run 47685858404. Verify it using the adjacent `SHA256SUMS`, then extract it into a temporary directory so that `<prefix>/nexus/` exists. From a checkout containing this evidence script, run:

```sh
PREFIX=$(mktemp -d)
tar -xzf nexus-linux-x86_64-v1.3.1.tar.gz -C "$PREFIX"
TEST_HOME=$(mktemp -d)
HOME="$TEST_HOME" node scripts/verify-packaged-tool-output.mjs "$PREFIX"
```

Expected result: exit code 0 and a JSON summary with the three byte counts and `truncated: true`. The script removes its generated repository and closes its local server. `HOME` must be disposable because the packaged agent may consult or write user configuration/state.

## Scope limits

This validates the CLI runtime and worker binaries from the release archive together. It imports the packaged agent module directly; it does not launch the shell wrapper or run the installer in this test. It does not validate Node 22, a live local inference gateway, provider transport behavior, user-level policies, or end-to-end engineering task correctness. The pre-existing source-level CLI test remains useful for regression diagnosis; this evidence is specific to the exact artifact and revision above.
