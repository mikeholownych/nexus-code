# nexus-code agent guide

TypeScript CLI (`cli/`), Rust core (`core/`), eval harness (`eval/`). Current plans: `docs/v1.2.1/PLAN.md`, then `docs/v1.3.0/PLAN.md`. Per-release records live in `docs/releases/` and `docs/evidence/`.

## Build and test
- Build: `make build` (core, then `tsc` in `cli/`). Everything: `make test`; the CI-equivalent run: `make test-ci`. Lint the core with `cargo clippy`; `cli/` has no lint script, `npm --prefix cli run build` type-checks it.
- One TypeScript test file: `cd cli && HOME=$(mktemp -d) node --import tsx --test test/<name>.test.ts`. A throwaway `HOME` is mandatory: a test that touched the real `HOME` once overwrote `~/.config/nexus/config.env`.
- Done = the affected test files pass, plus `tsc` for TypeScript changes. CI is the arbiter; a failure that appears only locally comes from host state first (an unbuilt `cli/dist` or Rust core, a stray `/tmp/.git`), so rule that out before calling it a defect.
- Test-runner or process-handling changes run on Node 22 and 24: the two emit different `node:test` events.
- Rust builds use an isolated `CARGO_TARGET_DIR` per worktree.
- Preserve existing comments and unrelated changes.
- Entire CLI: export `ENTIRE_TOKEN_STORE=file` before any `entire` command. The Entire gate no longer counts toward merging.

## Reference coding with XERJ (required)
- Before writing non-trivial code that has a peer-project analogue (feature, protocol, parser, worktree or provider handling, tool, test harness), read what mature projects do: query the local XERJ node, then record what you took, borrowed or rejected in the PR's "Reference coding" section. Exempt: trivial edits, doc-only changes, fixes fully specified by a failing test.
- Node, commands, corpora, licence and privacy rules, the field report, and the fallback when XERJ is unavailable ("XERJ unavailable: <reason>" plus `git grep`): `docs/XERJ_REFERENCE_CODING.md`. Read it when you start that first query.

## Invariants (read before changing execution, state, authority or review code)
- `docs/INVARIANTS.md` maps each rule to its enforcing code, its proving test and why it exists; `node scripts/check_invariants.mjs` keeps that map true. Cite the rule id (`I-EFFECT-1`) in the test header or code comment where you enforce it, and add the row in the same change.
- An outcome you cannot confirm is unknown, not failed: never retry an effectful call automatically after a timeout or crash. Authorization is checked at the boundary that performs the effect, not where the request starts. A reviewer's ACCEPT is evidence; the deterministic verifier and the operator decide acceptance.
- Change scope: the smallest change the task needs; no abstraction, layer or file that nothing in the change needs; a refactor keeps behaviour; before removing code that looks redundant find why it exists and keep that reason where it lives (comment, test, `docs/INVARIANTS.md`); update the comment, test or doc your change makes false. A significant change (core paths, five or more files, 300 or more lines) states purpose, evidence, boundary and invariant impact, failure behaviour, maintainability impact, validation and residual risk in its PR or review.
- Do not claim exactly-once, atomic or immutable without the test that shows it.

## Concurrency, claims and release authority
- Several agents can work here: follow `docs/v1.0.0/CONCURRENCY.md`. Claim a slice or hot file under `$(git rev-parse --git-common-dir)/nexus-claims/` before editing; one worktree and branch per slice (`~/nexus-wt/`), never `~/nexus-code` itself; isolate `HOME` for every test or probe; stop a process by its own pid, never `pkill -f`; check `git log` for foreign commits before each commit.
- Take the `GATEWAY` claim for any inference run; the key comes from the environment (`~/.config/nexus/config.env`) and is never printed. The gateway is the only live provider.
- Push, tag and publish only on an explicit owner instruction; release authority is the owner's.

## Merging and releasing
Bias to correct: a green PR is not a green `main`, and a pushed tag cannot be taken back.
- When merging: required checks are `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64`; read each check's conclusion (empty or in-progress is not success). Merge with a merge commit, `gh pr merge <n> --merge --match-head-commit <full-sha>`. PRs that touch one subsystem merge one at a time, each followed by the CI run on `main`: two PRs green alone can break `main` together.
- When a PR's checks look wrong after `main` moved: PR checks run on GitHub's merge commit, so confirm the run checked out the current `merge_commit_sha` (`gh api repos/<owner>/<repo>/pulls/<n> --jq .merge_commit_sha`); a stale one tests old content.
- When cutting a stable release: make a version-only commit directly on the accepted RC (`node scripts/check-version-only-diff.mjs <rc-ref> <stable-ref>`), land it on `main` through a merge-commit PR, and only then tag, because `release.yml` requires the tagged commit to be an ancestor of `main`. Version tags are immutable: re-run a failed run, or move to the next RC or patch. Then follow `docs/RELEASE_PROCESS.md`.
- When reporting a gate or a result: state it as measured ("ledger closed, qualification pending"), record failed runs unaltered, and make no frontier-grade claim without external qualification.
- Before tagging or merging, check: required checks green at the exact head? CI on `main` green after the previous merge? Tagged commit an ancestor of `main`? Claims match the evidence?
