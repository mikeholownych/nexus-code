# Lessons

- 2026-10-12 — Concurrent edits in the checkout after a rate-limit pause may come from an agent the operator started
  to continue *my* work, not from an unrelated actor. Before treating them as foreign (splitting them off, excluding
  them from commits), ask whether a continuation agent was used and read its summary; then fold its work into the
  plan and verify it like my own.
- 2026-10-13 — Another agent (Cursor) committed to the same branch while I worked; my evidence commit then replaced its
  newer evidence. A clean `git status` is not enough: before every commit, check `git log -1` against the commit I last
  made (and `git log ORIG..HEAD` for foreign commits); if HEAD moved, stop and reconcile — never commit generated
  artefacts (evidence, dist) over a branch that moved.

## 2026-10-13 — eval harness (self-caught)
- Paths handed to a spawned agent (CA bundles, output dirs) must be absolute: the agent runs with another cwd. Resolve
  `--out` once at startup.
- Set `PWD` (and XDG dirs) explicitly for spawned tools: some take the project from an inherited `$PWD`, not the
  process cwd — OpenCode edited the task fixture this way.
- Never `pkill -f <pattern>` from a shell whose own command line contains the pattern (it kills itself); node runners
  show as `MainThread` in `comm`, so filter by PID from `ps -eo pid,args`.
- Monitor filters on outcomes: `VERIFIED` is a substring of `UNVERIFIED`; anchor (`: VERIFIED `).
- Run a smoke pass of every adapter with the exact runner invocation (relative paths included) before scored runs.

## 2026-10-13 — compaction/continuity session
- Repeated the `pkill -f <pattern>` self-kill (exit 144) despite the 2026-10-13 lesson above. Rule: never use `pkill -f`
  at all; stop background work with TaskStop, or kill by PID taken from `ps -eo pid,args` filtered with `grep -v grep`.
- HEAD of the operator's checkout moved (reset to origin/main, stash, foreign uncommitted edits) during a usage-limit
  pause. Verified what landed before acting, then worked in an isolated worktree instead of on top of edits I could not
  attribute.
- A full test run reads `src/` live (tsx): editing sources while it runs contaminates results. Run long suites on a
  snapshot copy of the tree, and keep editing the worktree.

## 2026-10-15/16 — v1 implementation with a second agent
- Running targeted test files while a full suite ran on the same machine produced a false failure (an extra provider
  request after a load-induced timeout). Rule: one test run at a time per machine; take the `SUITE` claim
  (docs/v1.0.0/CONCURRENCY.md) and leave other runs until it is released.
- During a usage-limit pause, a continuation agent took over my worktrees and branches, following the claims protocol.
  Before resuming, read `git log` on every v1 branch and the claims log, and fold that agent's work in rather than
  redoing it; never fast-forward or commit over a branch without checking who moved it.
- 2026-10-16: I ran targeted tests and live calls while another agent's `SUITE` claim was held, because I checked
  only for my own runs. Rule: check `ls $(git rev-parse --git-common-dir)/nexus-claims` immediately before every test
  or live run, not only before full suites.

- 2026-11-05 housekeeping: before removing a worktree, check a detached HEAD is reachable from some ref (otherwise
  removal orphans the commits), and archive dirty trees (binary diff + untracked tarball) first. `git branch -d` also
  refuses branches merged to main but not to their upstream; verify with `git branch --merged main` before `-D`.

- 2026-11-09 (WP-1310/1312 review rounds): Entire flagged my tests twice for the same two habits. Do not prefix test names
  with review-finding IDs (they mean nothing to later readers; keep the finding-to-fix map in the PR body and
  FINDINGS.md), and do not write a test that greps a source file for a string (use the type checker or lint for
  dead code, a behavioural test for behaviour). Also: after `mkdir` on a claim, re-read `owner.json` before editing; a
  second agent overwrote my PR_446 claim and worked in the same worktree, so check `git status` for foreign edits and
  `git log origin/<branch>` before every commit and push.

- 2026-12-15 (v1.4.2 unbounded-execution audit): (1) Sample CI, not my memory of which tests matter. I ran the files I thought were
  related and missed seven failures that the eight CI shards found; after touching shared config or defaults, run every file that
  reads the changed symbol (`git grep` its name in `cli/test`) one at a time before pushing. (2) The `rtk` hook rewrites
  `git diff` and `diff` and returned empty output for a file that had changed; use `rtk proxy git diff` or `cmp` before
  concluding "no change". (3) A new test file is invisible to the diff-coverage gate unless it is in `UNIT_FILES`
  (`cli/scripts/test_tiers.mjs`); add pure-logic tests there. (4) Never accept a candidate that deletes a value after reading
  it ("cannot silently enable limits"): an explicit operator setting that disappears fails open. (5) Run test files one at a
  time with a matching built core and a throwaway `HOME`; concurrent files give false "State store is busy" failures. (6)
  zsh needs `${=var}` to split; a `pgrep -f` waiter matches itself and never exits.

- 2026-12-19 (v1.4.2 merge drive): (1) Never `git stash`, and never kill by name; stop only your own processes by pid.
  (2) Read each required check at the exact head SHA: an empty, queued, in-progress or cancelled check is not success, and
  `mergeable` can be stale. (3) Slice PRs must not edit a shared plan or ledger file: every merge appended to
  `docs/v1.4.2/PLAN.md` and conflicted every other open PR, costing a re-sync plus a ~20 minute CI cycle each time. Status
  and evidence belong in the PR body; one docs PR regenerates the plan at the end. (4) Before pushing to a branch another
  session also writes, `git fetch` and read `git log <head>..origin/<branch>`: a PR can gain commits (here a context-overflow
  change that broke two existing tests) after its independent review; review the new head, not the one you remember.
  (5) Time only the property under test: a regex `.*` between literal alternatives on an uncapped upstream error body is
  quadratic (426 KB took 33 s); bound the gap and add a timing regression test. (6) Run rustfmt before pushing Rust, run
  test files under `FORCE_COLOR=1` as well as plain, and use a temp dir outside any git repo for checkout-trust tests (a
  stray repository above the temp dir makes a checkout look untrusted). (7) Assertions on text that passes through the
  secret redactor must not include random temp paths (they are masked as high-entropy strings); assert the stable part.
  (8) When a hypothesis about a flake is not reproduced by a standalone experiment, say so on the issue and capture
  evidence in CI instead of changing a timeout.
