# Repository protections for the v1 release

The branch and release-tag rulesets below were observed active through the GitHub API on 2026-10-18.
Administrative changes require a connection with the relevant settings permissions.

## Recorded settings and observations

Rulesets were freshly verified on 2026-10-18. Collaborator, default-token, Actions-policy, and environment rows below are earlier recorded observations, not freshly verified by this change.

| Setting | Value |
|---|---|
| Rulesets | Active `v1-protected-branches` (25340146) and `v1-immutable-release-tags` (25340148) |
| Collaborators | `mikeholownych` (admin) only; every agent pushes as this account |
| Default workflow token | `read`; workflows request extra permissions themselves (`release.yml`: `contents`, `id-token`, `attestations` write) |
| Actions | all actions allowed; SHA pinning not required |
| Environments | none |

All agents share one GitHub identity, so GitHub cannot separate authors from reviewers. A rule requiring an approving
review would deadlock every PR, because an author cannot approve their own PR. Independent review therefore stays
where it is recorded today: separate reviewer agents, the claim log and the evidence directories. The rules below
enforce what GitHub *can* check: required CI, no history rewriting, and immutable release tags.

## Rules

**2026-12-09 change (owner decisions).** The live `v1-protected-branches` ruleset had allowed squash and rebase
merges since 2026-11-05, while this record said merge commit only. The owner restored merge-commit-only and turned on
conversation resolution; the API read-back after the change differed from the previous state in exactly those two
fields. The file below matches the live ruleset as of that read-back in every field it records; the live ruleset also carries fields this file omits (`required_reviewers: []`, `require_extra_approval_for_unattributed_changes: true`, `do_not_enforce_on_create: false`). The same day the owner turned on conversation resolution
in `v1-release-branches` (29035150, `release/*`), where pull requests actually merge; its read-back differed only in
that field. `rulesets/release-branches.json` records that ruleset as read back (merge commit only, the same three
required checks, conversation resolution on).

`rulesets/protected-branches.json` covers `main` and `v1/integration`:
- no deletion and no force-push;
- changes only through a pull request (0 required approvals, for the reason above), merged with a **merge commit
  only** (`allowed_merge_methods: ["merge"]`). A squash or rebase merge would create new commits, leaving the RC tag
  commit or the stable commit `S` off `main`;
- every review conversation resolved before merge (`required_review_thread_resolution: true`). This backs the
  maintainer-triggered CodeRabbit second review (GOVERNANCE.md, "Contributions and second review"): each finding is
  answered with a fix or a written reply, then resolved. It is a backstop, not proof of disposition, because
  `@coderabbitai resolve` can resolve threads without an answer;
- required checks: `test-matrix (22)`, `test-matrix (24)` and `linux-x86_64`, all from GitHub Actions. These are
  exactly the contexts the workflow produces (`.github/workflows/ci.yml`, matrix `node: [22, 24]`), and they match
  `rulesets/protected-branches.json`. The retired contest-contract check is not required. An earlier revision of this
  paragraph listed `test-matrix (20)`, which the workflow can never report; the list above is the authoritative one;
- the strict "branch must be up to date" policy is **off**. See the deadlock analysis below. CONCURRENCY §5.4
  (rebase onto the base, then rerun) remains the process rule.

`rulesets/release-tags.json` covers `refs/tags/v*`:
- tags can be created, but never moved or deleted.

**`lane-check / ownership` (not yet required).** The `enforce` job of `.github/workflows/lane-check.yml` sets this
commit status. GitHub runs `pull_request_target` workflows from the default branch's copy of the file whatever the
PR's base branch, so the status exists only once the workflow is on `main`, and an edit to the workflow governs the
status only after it reaches `main`. The job checks out the PR's base commit, so the script and
`.github/contribution-lanes.json` still come from the release branch. Before adding the status to either ruleset,
confirm it appears on the head of a PR against the current release branch, set its source to GitHub Actions, and push
to or edit each open PR so it reports the status.

No bypass actors are defined. To repair a mistaken tag, the owner disables the ruleset, records why, and enables it again.

## Lifecycle check (ACCEPTANCE §1.1)

1. **RC source to `main`.** PR #8 (`v1/integration` to `main`) needs the required checks. It is merged with a merge
   commit `M`. The RC tag `v1.0.0-rc.N` goes on `M`, which is on `main`, so `release.yml`'s ancestry check passes.
   Creating a tag is allowed.
2. **RC rebuild.** A fix is merged through PRs, and a new tag `rc.N+1` is created. Old RC tags stay as evidence.
3. **Stable promotion.** Commit `S` changes only the version and sits directly on the accepted RC commit `M`. A PR
   from a branch whose head is `S` targets `main`. While `main` is still `M`, `S` is already current, and the merge
   keeps `S` in `main`'s history. Tag `v1.0.0` goes on `S`. `release.yml` verifies it is version-only on `rc.N`.
   - With strict "up to date" checks, any merge to `main` between the RC and the stable commit would force an update
     merge into the PR branch. `S` would then no longer be directly on the RC, which is the deadlock that keeping
     strict mode off avoids.
   - Process rule: **nothing else merges to `main` between the accepted RC and the stable tag.**
4. **Publication.** `release.yml` creates the stable release as a draft. `gh release edit v1.0.0 --draft=false` is not
   affected by these rules.

## Not covered by rulesets (owner settings, optional)

- **Actions SHA pinning** (`sha_pinning_required`). This would break the current workflows, which pin actions by tag,
  until every `uses:` is pinned to a full SHA. This PR pins workflow action references; verify the merged default branch before enabling the setting. It is not automatically a new v1 prerequisite.
- **Release immutability.** This is a repository setting, not a ruleset. If enabled before publication, a published
  release's assets cannot be replaced.

## Apply, verify, roll back (owner)

```sh
R=repos/mikeholownych/nexus-code
# first: the required contexts must equal the check names of the latest green integration run (no output = equal)
diff <(gh api "$R/commits/$(git rev-parse origin/v1/integration)/check-runs" -q '[.check_runs[].name] | sort | .[]') \
     <(jq -r '[.rules[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context] | sort | .[]' \
         docs/releases/rulesets/protected-branches.json)
gh api -X POST "$R/rulesets" --input docs/releases/rulesets/protected-branches.json
gh api -X POST "$R/rulesets" --input docs/releases/rulesets/release-tags.json
gh api -X POST "$R/rulesets" --input docs/releases/rulesets/release-branches.json
# verify
gh api "$R/rules/branches/main" -q '[.[].type]'           # deletion, non_fast_forward, pull_request, required_status_checks
gh api "$R/rules/branches/v1/integration" -q '[.[].type]'
gh api "$R/rules/branches/release/v1.4.0" -q '[.[].type]' # any release/* branch: same four rule types
gh api "$R/rules/branches/release/v1.4.0" -q '.[] | select(.type == "pull_request") | .parameters | {allowed_merge_methods, required_review_thread_resolution}'
gh api "$R/rulesets" -q '.[] | "\(.id) \(.name) \(.enforcement)"'
# roll back one ruleset
gh api -X DELETE "$R/rulesets/<id>"
```

These commands set up a repository from scratch. On this repository all three rulesets are already live; to change one, edit
it in place rather than posting a duplicate. After applying, `git push origin <sha>:main` should be rejected, and so should moving or deleting an existing `v*`
tag. A PR with green required checks should still merge.
