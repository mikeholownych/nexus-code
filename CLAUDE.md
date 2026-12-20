@AGENTS.md

# Claude Code Instructions

Read and strictly follow `AGENTS.md` (including `## Autonomous multi-agent handoff` and `## Reference coding with XERJ`).

## Autonomous Run Constraints (`claude`)
1. **Queue Filter**: Only claim issues labeled `status:ready` + `agent:claude`, or PRs labeled `status:changes-needed` + `agent:claude`.
2. **Isolation & Claims**: Create your `nexus-claims` file before editing. Work only in `~/nexus-wt/claude-<issue>` with a dedicated `CARGO_TARGET_DIR` and `HOME=$(mktemp -d)` for every test/probe.
3. **Draft-First Gate**: Open PRs with `gh pr create --draft --base release/v1.4.2`. Only run `gh pr ready` and apply `status:in-review` after `make test-ci`, `cargo clippy`, and targeted `npm --prefix cli run build` checks pass on the exact `head_sha` recorded in `handoff_meta`.
4. **No Rebases & No Merges**: When resolving `review_meta.blockers` or conflicts, commit forward or merge `origin/release/v1.4.2`—never `git rebase`, `git push --force`, or `gh pr merge`. Exit cleanly once `status:in-review` is set.
