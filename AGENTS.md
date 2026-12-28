# nexus-code agent guide

TypeScript CLI (`cli/`), Rust core (`core/`), eval harness (`eval/`). Current release: v1.4.0 (`docs/v1.4.0/SDK.md`); the previous plan is `docs/v1.3.2/PLAN.md`. Per-release records live in `docs/releases/` and `docs/evidence/`.

## External contributors and their agents
This section is for anyone outside the maintainer's own workflow. Below it, "Build and test" and "Release branches" apply to you too; the rest of "Maintainer agents" (XERJ reference coding, claims, merging and releasing) is internal process you do not need.
- Read `CONTRIBUTING.md` first. Find the lanes of the paths you change there; the path list is `.github/contribution-lanes.json`. A fix may bring its test and documentation with it. Never edit maintainer-owned or generated files, and get a proposal accepted first where any of your paths' lanes requires one.
- Base your branch on the current release branch named under "Release branches" below, and open the PR against it.
- Build and test as described under "Build and test". A throwaway `HOME` for every test and probe is mandatory. Never disable sandbox or isolation features to make a test pass; report the blocker and the exact command.
- Use the PR template for your lane. Record exact commands, results and the commit they ran on. Sign off every commit (`git commit -s`).
- Before posting any PR text, comment or issue, read the exact outgoing text and remove local paths, home directories, host names, IP addresses, user names, credentials, tokens and private context. Do not post transcripts, shell history, prompts or planning notes. Fixtures and examples use invented names.
- Disclose material AI assistance in the PR. Never post `@coderabbitai` commands: the maintainer triggers the second review.

# Maintainer agents
The sections below are the maintainer's process. "Build and test" and "Release branches" also apply to external contributors.

## Critical mutation qualification

For safety-critical changes, maintain targeted mutations against production
enforcement paths and run the mandatory gate described in
[Critical mutation testing](docs/CRITICAL_MUTATION_TESTING.md). Require all
designated critical cases to be killed. Invalid, blocked and surviving cases
cannot establish acceptance. Obtain independent review of the harness,
registry, assertions and exact-head CI evidence.

## Build and test
- Build: `make build` (core, then `tsc` in `cli/`). Everything: `make test`; the CI-equivalent run: `make test-ci`. Lint the core with `cargo clippy`; `cli/` has no lint script, `npm --prefix cli run build` type-checks it.
- One TypeScript test file: `cd cli && node scripts/run_tests.mjs test/<name>.test.ts`. The runner gives the test a throwaway `HOME` and keeps it away from your keyring (the D-Bus session). A throwaway `HOME` is mandatory: a test that touched the real `HOME` once overwrote `~/.config/nexus/config.env`.
- Done = the affected test files pass, plus `tsc` for TypeScript changes. CI is the arbiter; a failure that appears only locally comes from host state first (an unbuilt `cli/dist` or Rust core, a stray `/tmp/.git`), so rule that out before calling it a defect.
- Test-runner or process-handling changes run on Node 22 and 24: the two emit different `node:test` events.
- Rust builds use an isolated `CARGO_TARGET_DIR` per worktree.
- Preserve existing comments and unrelated changes.

## Reference coding with XERJ (required)
- Before writing non-trivial code that has a peer-project analogue (feature, protocol, parser, worktree or provider handling, tool, test harness), read what mature projects do: query the local XERJ node, then record what you took, borrowed or rejected in the PR's "Reference coding" section. Exempt: trivial edits, doc-only changes, fixes fully specified by a failing test.
- Node, commands, corpora, licence and privacy rules, the field report, and the fallback when XERJ is unavailable ("XERJ unavailable: <reason>" plus `git grep`): `docs/XERJ_REFERENCE_CODING.md`. Read it when you start that first query.

## Concurrency, claims and release authority
- Several agents can work here: follow `docs/v1.0.0/CONCURRENCY.md`. Claim a slice or hot file under `$(git rev-parse --git-common-dir)/nexus-claims/` before editing; one worktree and branch per slice (`~/nexus-wt/`), never `~/nexus-code` itself; isolate `HOME` for every test or probe; stop a process by its own pid, never `pkill -f`; check `git log` for foreign commits before each commit.
- Take the `GATEWAY` claim for any inference run; the key comes from the environment (`~/.config/nexus/config.env`) and is never printed. The gateway is the only live provider.
- Push, tag and publish only on an explicit owner instruction; release authority is the owner's.

## Autonomous multi-agent handoff
When running hands-off loops across `claude`, `opencode`, and `codex`, coordinate strictly through GitHub Issues, Pull Requests, `nexus-claims`, and state labels. Never approve or merge your own PR, and never touch another agent's active worktree or claim.

### Roles and routing
- **`claude` (`agent:claude`)**: Multi-file architecture, Rust `core/` runtime/TUI slices, and cross-cutting refactors. Branch: `claude/<issue-num>-<slug>`.
- **`opencode` (`agent:opencode`)**: Targeted bug fixes, `cli/` or `eval/` slices, test coverage, and Dependabot/chore PRs. Branch: `opencode/<issue-num>-<slug>`.
- **`codex` (`agent:codex`)**: Independent read-only gatekeeper and release-branch integrator. Never pushes commits to feature branches.

### State machine and transitions
Agents only pick up items matching their role label and current state label, updating labels atomically on start and completion:

| Current state | Owner | Required action | Next state |
| :--- | :--- | :--- | :--- |
| `status:ready` | Dev (`claude` or `opencode` matching `agent:*`) | Acquire `nexus-claims` lock, create worktree in `~/nexus-wt/` off `origin/release/v1.4.2`, open **Draft** PR against `release/v1.4.2`, run XERJ query (if required) and local checks (`make test-ci`, `cargo clippy`, throwaway `HOME`), mark ready (`gh pr ready`). | `status:in-review` |
| `status:in-review` | Reviewer (`codex`) | Audit non-draft PR against `AGENTS.md` rules, diff, and checks. Post structured verdict pinned to `headRefOid`. | `status:changes-needed` OR `status:ready-to-merge` |
| `status:changes-needed` | Owning Dev (`claude` or `opencode`) | Read all `review_meta.blockers` from Codex's latest review, push fix commits to the same branch (never rebase/force-push), re-verify locally. | `status:in-review` |
| `status:ready-to-merge` | Integrator (`codex`) | Confirm `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64`, and `APPROVE` on exact `headRefOid` (one PR per subsystem at a time), merge via `gh pr merge <n> --merge --match-head-commit <full-sha>`, release claim. | `status:done` |

### Concurrency, conflicts, and circuit breakers
- **Claim alignment**: Hold the `$(git rev-parse --git-common-dir)/nexus-claims/` slice lock from `status:ready` until `status:done` (or `status:needs-human`).
- **Branch updates**: If a PR enters `CONFLICTING` (`mergeable == CONFLICTING`), the owning dev agent merges `origin/release/v1.4.2` into the PR branch (never rebase or force-push a pushed branch), re-runs tests, and sets `status:in-review`.
- **SHA idempotency**: `codex` checks its latest review commit SHA before running. If `reviewed_sha == headRefOid`, skip immediately.
- **Max review cycles**: Track rounds with `rev-cycle:1`, `rev-cycle:2`, `rev-cycle:3`. If `rev-cycle:3` still requires changes, apply `status:needs-human` and halt automation on that PR.

### Mandatory PR handoff footer (Dev -> Codex)
Before transitioning `status:ready` or `status:changes-needed` -> `status:in-review`, append this exact YAML block to the end of the PR description (sanitized of all local paths, hostnames, IPs, and tokens):

```yaml
---
handoff_meta:
  issue_id: "<number>"
  owner_agent: "<claude|opencode>"
  subsystem: "<core|cli|eval|docs|ci>"
  target_branch: "release/v1.4.2"
  head_sha: "<full-40-char-sha>"
  claim_file: "<slice-claim-name>"
  xerj_status: "<queried|exempt|unavailable: reason>"
  checks_run:
    - cmd: "make test-ci"
      result: "pass"
    - cmd: "cargo clippy"
      result: "pass"
```

### Mandatory review verdict footer (Codex -> Dev)
When codex finishes reviewing, submit a GitHub PR review (COMMENT when blocking, APPROVE only when all checks pass and zero blockers exist) ending with this exact YAML block:

```yaml
---
review_meta:
  reviewed_sha: "<full-40-char-headRefOid>"
  verdict: "<APPROVE|CHANGES_NEEDED>"
  cycle: <1|2|3>
  blockers:
    - path: "<repo-relative/path>"
      line: <line-number>
      category: "<correctness|tests|clippy|concurrency|privacy|scope>"
      fix: "<exact change required>"
```

## Release branches (from v1.3.0)
- All development work lands on the release branch, `release/v<major>.<minor>.<patch>` (now `release/v1.4.2`). Branch each slice from `origin/release/v1.4.2` and open its PR against that branch.
- Nothing is merged into `main` until the release is ready to be tagged. `main` then receives the release branch through one merge-commit PR, because `release.yml` requires the tagged commit to be an ancestor of `main`.
- When a PR targets `main` by mistake: retarget it (`gh pr edit <n> --base release/v1.4.2`), do not merge it.
- When a slice needs newer release-branch content: merge the release branch into it. Never rebase or force-push a pushed branch.
- The merge rules below apply to the release branch as they did to `main`: the same three required checks, one PR at a time per subsystem, then the CI run on the release branch.

## Merging and releasing
Bias to correct: a green PR is not a green `main`, and a pushed tag cannot be taken back.
- When merging: required checks are `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64`; read each check's conclusion (empty or in-progress is not success). Merge with a merge commit, `gh pr merge <n> --merge --match-head-commit <full-sha>`. PRs that touch one subsystem merge one at a time, each followed by the CI run on `main`: two PRs green alone can break `main` together.
- When a PR's checks look wrong after `main` moved: PR checks run on GitHub's merge commit, so confirm the run checked out the current `merge_commit_sha` (`gh api repos/<owner>/<repo>/pulls/<n> --jq .merge_commit_sha`); a stale one tests old content.
- When cutting a stable release: make a version-only commit directly on the accepted RC (`node scripts/check-version-only-diff.mjs <rc-ref> <stable-ref>`), land it on `main` through a merge-commit PR, and only then tag, because `release.yml` requires the tagged commit to be an ancestor of `main`. Version tags are immutable: re-run a failed run, or move to the next RC or patch. Then follow `docs/RELEASE_PROCESS.md`.
- When reporting a gate or a result: state it as measured ("ledger closed, qualification pending"), record failed runs unaltered, and make no frontier-grade claim without external qualification.
- Before tagging or merging, check: required checks green at the exact head? CI on `main` green after the previous merge? Tagged commit an ancestor of `main`? Claims match the evidence?

## Second review (CodeRabbit)
- CodeRabbit is on the free plan: one review per hour. Slice PRs into a release branch do not get a CodeRabbit review; the review is spent on the PR that lands the release branch into `main` (owner decision, 2026-12-13). Record "CodeRabbit deferred to the release-landing PR" in a slice PR's "Second review (maintainer)" section. Every PR that targets `main` still gets a manually triggered review before merge (owner decision, December 2026, "for now"). Dependabot: major-version bumps and GitHub Actions updates only; patch and minor npm and cargo bumps merge on green CI.
- When a PR that targets `main` is otherwise ready, post `@coderabbitai full review` alone on its own line. After any later push, post `@coderabbitai review` so the review covers the head being merged. An automatic review does not count; CodeRabbit reviews are disabled for release base branches.
- Disposition every finding, including findings in the review body, with a fix commit or a written reply, then resolve the thread. Never use `@coderabbitai resolve` or `@coderabbitai approve`; if anyone does, re-run `@coderabbitai full review`.
- Record the reviewed head, the review link and the dispositions in the PR's "Second review (maintainer)" section. CodeRabbit's review is not a GitHub approval and is never described as a human review.
- Contributor PRs that need privileged CI follow `docs/releases/INTAKE.md`.
