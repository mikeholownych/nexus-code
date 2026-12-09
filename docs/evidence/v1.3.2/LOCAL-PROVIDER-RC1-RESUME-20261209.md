# RC1 packaged CLI local-provider resume attempt

## Disposition

**NOT QUALIFIED.** This record preserves one bounded local-provider run on the exact RC1 package. Nexus produced the requested candidate diff and the operator verifier passed when rerun independently, but the task itself exited 2 and its verification receipt explicitly did not establish complete test discovery, independence, or deliverable binding. Do not count this as a task-completion pass or combine it with other attempts.

## Artifact and source identity

- Signed tag: `v1.3.2-rc.1`, target `a8c37afa7980ec3590aa743755321ce499837625`, tree `55b4dd28ac229d78efb7b3c6a843374d8019cd57`.
- Tag-triggered workflow: [run 48233361292](https://github.com/mikeholownych/nexus-code/actions/runs/48233361292). Linux x86-64 and Linux ARM64 packaging completed; macOS ARM64 was cancelled and publish was skipped.
- Local-provider input: retained `release-linux-x86_64` artifact ID `16252803605`, archive `nexus-linux-x86_64-v1.3.2-rc.1.tar.gz`, SHA-256 `3305fb5e8c698e2f6169dec48b6b25b0a52b863f49bd6b167ad9ac41a692ea71`. `sha256sum -c SHA256SUMS` passed. The adjacent `compatibility.json` identifies revision `a8c37afa7980ec3590aa743755321ce499837625`, version `1.3.2-rc.1` for all components, and build time `2026-12-09T04:48:41Z`.
- Source workspace: isolated worktree at the exact tag target above; no files in the owner checkout were changed.
- The task used the packaged Nexus CLI, the operator's configured local inference gateway, an isolated HOME/XDG directory, and `--sandbox auto`. No credential values are retained here.

## Task and process-resume evidence

Task `task-4ae36abd` began at `2026-12-09T06:07:53Z`. The objective was:

> In this isolated Nexus repository, fix the known release packaging runner defect: GitHub rejected the macOS ARM64 runner configured as macos-14. Change the release workflow to the supported macos-15 label and update the matching assertion in cli/test/multiplatform_packaging.test.ts. Keep the change to those two files only. Run the operator-supplied authoritative verifier; only claim success if it passes. Do not push, open a PR, tag, publish, or modify anything outside this workspace. Leave the changes uncommitted and reviewable.

The first process paused after requesting approval for a read-only directory listing. A fresh CLI process resumed the persisted task with `nexus run --resume task-4ae36abd`; it then changed exactly the two requested files. The task record reports 22 cumulative inference submissions, 27 tool invocations, and 0 unknown inference outcomes. It reached a terminal task record, but that record is not a successful acceptance:

| Field | Recorded result |
|---|---|
| Task status | `completed`, `success: false`, exit code `2` |
| Execution outcome | `COMPLETED` / `REGRESSION_FREE` (does not mean the requested task passed acceptance) |
| Workspace changed | `yes` |
| Configured verifier | `PASSED` |
| Deliverable bound | `false` |
| Independent | `false` |
| Independence detail | Test files could not be completely discovered; test-oracle boundary unknown |

The candidate diff changed `.github/workflows/release.yml` from `macos-14` to `macos-15` and updated the corresponding assertion in `cli/test/multiplatform_packaging.test.ts`. The patch SHA-256 was `31dd537b626ca3c312d2dd28d398a7820d473ffc307d0c35878dc5724905cf24`. Candidate file SHA-256 values were:

- `.github/workflows/release.yml`: `0167e2b61a2d96d0db42bc230bb14e25366c505502ddca0de58d43abfe36e08b`
- `cli/test/multiplatform_packaging.test.ts`: `ddf4c2662ac2448ae882e7a33007ef2e0136a8bd6300c38c4a2482310bb03f5e`

## Independent verifier execution

After the Nexus process exited, the verifier was run from the same isolated candidate worktree with:

```bash
bash .nexus/qualification/runner-verifier.sh
```

The verifier content was:

```bash
#!/usr/bin/env bash
set -euo pipefail
node --experimental-strip-types --test cli/test/multiplatform_packaging.test.ts
grep -Eq '^    runs-on: macos-15$' .github/workflows/release.yml
grep -Fq 'assert.match(workflow, /^ {4}runs-on: macos-15$/m);' cli/test/multiplatform_packaging.test.ts
git diff --check
```

Observed result: **exit 0; 6 tests passed, 0 failed**. The workflow label and the test assertion both matched. This independently verifies the narrow two-file candidate; it does not repair the Nexus task's incomplete internal test-discovery/acceptance record.

## Unavailable checks and limits

- The task's TypeScript typecheck was `UNAVAILABLE` because `tsc` was not installed in the isolated packaged-CLI environment.
- Its Rust check was `ENVIRONMENT` failure: rustup tried to download the configured Rust 1.95.0 channel file and DNS resolution failed. No Rust source file was changed.
- This reproduced a release-runner correction that was already merged separately; it was not a new product implementation. The task did not reach accepted completion and does not qualify the later RC2 candidate or current release branch.
- Reproduction of the source check: run the verifier above from an isolated checkout containing the candidate diff. Reproduction of the live task requires the retained RC1 archive, an operator-configured local inference gateway, a fresh isolated HOME, and the objective text above. The original isolated task state is host-local; this report intentionally omits raw model messages and credentials.
