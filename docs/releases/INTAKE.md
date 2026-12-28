# Landing an outside contribution through an intake branch

Most outside pull requests merge directly: they run the pull-request workflows, receive the second review, and the maintainer merges them. This procedure is for the cases where that is not possible:

- the change needs a workflow that never runs on pull requests (below), or
- the contributor's fork does not allow maintainer edits, and a change the maintainer must make (a regenerated file, a pin) cannot be pushed to the PR branch.

## Which workflows run on a pull request

Checked against `.github/workflows/` when this page was written. Pull requests from forks are written to use GitHub-hosted runners only. The Linux jobs of `ci.yml` use self-hosted runners for branches of this repository, except `test-shard`, which always uses GitHub-hosted ones. A pull request can edit `ci.yml` itself, so read its workflow changes before approving its run. That works only while the repository's Actions settings require approval for all outside contributors: under the first-time-contributors setting, anyone with a merged change starts a run without approval.

| Workflow | Runs on a pull request? | Notes |
| --- | --- | --- |
| `ci.yml` | Yes (`pull_request`) | Required checks `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64` |
| `codeql.yml` | Yes (`pull_request`) | |
| `docs-pages.yml` | Yes (`pull_request`) | |
| `lane-check.yml` | Yes (`pull_request`, `pull_request_target`) | The `pull_request_target` job runs base-branch code only and never checks out the PR |
| `real-project-smoke.yml` | No (schedule, manual) | Can be dispatched on a branch |
| `lsp-real-servers.yml` | No (schedule, manual) | Can be dispatched on a branch |
| `repro.yml` | No (schedule, manual) | Dispatch from `main` only; rebuilds a published tag |
| `flake-report.yml` | No (schedule, manual) | |
| `npm-publish.yml` | No (manual) | Publishing; never run for contributor code |
| `release.yml` | No (version tag push) | Release; never run for contributor code |

A workflow added later must be classified here before it runs contributor code with any permission beyond `contents: read`.

## Procedure

1. **Check the lane first.** Confirm `lane-check / ownership` passed on the PR, or that every changed path is in the contributor's lane (`.github/contribution-lanes.json`). Anything outside the lane needs your own review of the diff before step 4 runs any code from it.
2. **Fetch the contributor's exact commits.** `git fetch origin pull/<n>/head:intake/pr-<n>`. Do not cherry-pick, squash or rewrite them: their SHAs must remain ancestors so authorship and sign-off are preserved.
3. **Merge the current release branch into it.** `git switch intake/pr-<n> && git merge origin/release/v<current>`. Resolve conflicts in generated files by regenerating them, not by hand.
4. **Add your changes on top** (regenerated files, pins), each in its own commit, and push `intake/pr-<n>` to this repository.
5. **Open the intake PR** against the release branch. Link the original PR, and list what you added. Run the branch-capable validation workflows against the intake branch (`gh workflow run real-project-smoke.yml --ref intake/pr-<n>`, and the same for `lsp-real-servers.yml`), and record the run links. The others cannot validate an intake branch: `repro.yml` must be dispatched from `main` and rebuilds a published release tag, so it runs only after release; `flake-report.yml` reports on past runs; `npm-publish.yml` and `release.yml` publish and never run for contributor code.
6. **Second review.** Post `@coderabbitai full review` on the intake PR and disposition every finding, as for any PR.
7. **Merge with a merge commit** (`gh pr merge <intake-pr> --merge --match-head-commit <full-sha>`). Because the contributor's commits are ancestors of the merge, GitHub marks the original PR as merged. Comment on the original PR with a link to the intake PR.

Several contributions can share one intake branch (`intake/batch-<date>`) when they need the same regeneration; merge each contributor's head into it in turn and list every original PR in the intake PR.

This procedure is adapted from the intake script in hashgraph-online/hol-guard (`scripts/intake_contribution_pr.py`), simplified for a single maintainer.
