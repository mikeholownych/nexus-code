# Contributing to Nexus Code

Nexus Code combines a TypeScript agent and sidecar (`cli/`) with Rust workspace tools and a terminal UI (`core/`). Start with the [README](README.md), [development guide](docs/DEVELOPMENT.md), and [architecture](docs/ARCHITECTURE.md).

Nexus Code is maintained by one person. This guide exists so that a first contribution can land without guesswork, and so that every merged change can be traced to who wrote it, what reviewed it, and what evidence supported it.

## Choose the right channel

- Reproducible defects: the [bug form](https://github.com/mikeholownych/nexus-code/issues/new?template=bug_report.yml).
- Nexus refused something you believe is safe (sandbox, command rule, egress, trust, hooks): the [false denial form](https://github.com/mikeholownych/nexus-code/issues/new?template=false-denial.yml).
- A new or corrected cloud provider: the [provider form](https://github.com/mikeholownych/nexus-code/issues/new?template=provider.yml).
- A concrete feature or behavior change: the [feature proposal form](https://github.com/mikeholownych/nexus-code/issues/new?template=feature_request.yml).
- Setup questions and design exploration: [discussions](https://github.com/mikeholownych/nexus-code/discussions).
- Vulnerabilities: follow [SECURITY.md](SECURITY.md); never post exploit details publicly.
- Conduct: follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

Search existing issues and pull requests first. Never upload credentials, private repository contents, session archives, unredacted logs, or private evaluation tasks.

## Choose the contribution lane

Every path falls into one lane. A lane decides who may edit the path, whether a proposal must be accepted first, which pull request template fits, and what evidence review expects. A PR may span lanes: a code fix normally brings its regression test and documentation, and each path follows its own lane's rules. Choose the template of the first lane present in this order: security boundary, product code, provider catalog, tests, docs and examples. Then add any section that another lane's template requires and yours lacks; for example, a provider entry that comes with a code fix uses `fix-or-test` plus the provider template's Provider and Verification sections. The authoritative path list is [`.github/contribution-lanes.json`](.github/contribution-lanes.json); the `lane-check` workflow labels each PR with its lanes and sets the `lane-check / ownership` status. That status comes from the copy of the workflow on `main`, so a change to the workflow on the release branch affects it only once the change reaches `main`.

To open a PR with a lane template, add `?expand=1&template=<file>.md` to the compare URL, for example `https://github.com/mikeholownych/nexus-code/compare/release/v1.4.1...<you>:<branch>?expand=1&template=fix-or-test.md`, or paste the template into the PR body.

| Lane | What it covers | You may edit | Before you start | PR template |
| --- | --- | --- | --- | --- |
| Reports | Bugs, false denials, documentation errors | nothing | Use an issue form | none |
| Docs and examples | Corrections, new examples, translations | `docs/**` (except the maintainer-owned folders below), `examples/**`, `README.md`, `README.*.md`, `cli/README.md`, `quickstart.md` | Nothing; open a PR | [docs-example](.github/PULL_REQUEST_TEMPLATE/docs-example.md) |
| Tests | Regression tests for reported defects | `cli/test/**` (except `cli/test/fixtures/ceri/**`), `core/tests/**` | Link the issue the test reproduces | [fix-or-test](.github/PULL_REQUEST_TEMPLATE/fix-or-test.md) |
| Provider catalog | New or corrected provider entries | `cli/src/providers.catalog.json`, and the catalog id list in `cli/test/providers_catalog.test.ts` (that test file itself is in the tests lane) | Provider issue | [provider](.github/PULL_REQUEST_TEMPLATE/provider.md) |
| Product code | Features and fixes in the agent, sidecar, TUI and Rust tools | `cli/src/**`, `core/src/**`, `action/**`, except security-boundary paths | An accepted proposal for anything non-trivial (see below) | [fix-or-test](.github/PULL_REQUEST_TEMPLATE/fix-or-test.md) |
| Security boundary | Sandbox, egress, credentials and sign-in, workspace and content trust, approvals, authority, command and boundary rules, managed policy, hooks, plugin and skill loading, path and file safety, upgrade and uninstall, worktree merge and verification, wire protocols | The paths listed under `security-boundary` in the lane file | An accepted proposal, always. The maintainer may re-implement it. | [security-boundary](.github/PULL_REQUEST_TEMPLATE/security-boundary.md) |
| Integrators | Tools that connect to Nexus through its SDK or protocol | Nothing in this repository; integrators live in their own repositories | A discussion | none |

**Maintainer-owned paths.** Contributors do not edit these, and `lane-check / ownership` fails a PR that touches them unless its author is the maintainer or Dependabot: `.github/**`, `.coderabbit.yaml`, repository policy files (`AGENTS.md`, `CONTRIBUTING.md`, `GOVERNANCE.md`, `REVIEW.md`, `SECURITY.md`, and the others listed in the lane file), build and release tooling (`Makefile`, `install.sh`, `scripts/**`, `packaging/**`, `cli/scripts/**`), manifests and lockfiles, the evaluation harness (`eval/**`) and experiments, and the records under `docs/assurance/`, `docs/evidence/`, `docs/protocol/`, `docs/releases/`, `docs/reviews/`, `docs/security/` and `docs/v1.*/`.

Two of these deserve a reason:

- **Generated files.** `cli/src/providers.generated.json` is written by `scripts/gen_models_snapshot.mjs`; the JSON Schemas and samples in `docs/protocol/` are written by `cli/scripts/gen_*` scripts; version fields in `cli/package.json`, `cli/package-lock.json`, `core/Cargo.toml` and `core/Cargo.lock` are written by `scripts/sync-version.mjs`. If your change needs one regenerated, say so in the PR and the maintainer regenerates it.
- **`cli/src/providers.pins.json`** is hand-maintained, but it is a security control: it pins each known provider to its allowed host suffixes, and both the snapshot generator and the catalog tests reject a provider that leaves them. A provider entry that needs a new or changed pin goes through the maintainer.

**Out of scope.** Third-party skills and plugins are not accepted as in-tree code; share them from your own repository. Held-out evaluation material must never appear in a contribution.

## Agree on scope

A proposal must be accepted before implementation for: product-code changes over about 200 changed lines, any new CLI command or flag, any persistence or schema change, and all security-boundary and integrator work. Use the feature proposal form. Say what problem you are solving, what behavior you propose, acceptance criteria a contributor can demonstrate, and the compatibility and migration impact. Security-boundary proposals also need a threat statement: what an attacker controls, what the change permits, and how it fails.

The maintainer answers with `status:accepted`, `status:needs-info` or `status:declined` and a reason. For docs, tests and provider entries, a draft PR can serve as the proposal.

## Base branch

Development lands on the current release branch, `release/v<major>.<minor>.<patch>`, named in [AGENTS.md](AGENTS.md). `main` only receives a finished release through one merge-commit PR. Open your PR against the current release branch; if you target `main` by mistake, the maintainer retargets it.

## Build and validate

Use the supported environment and prerequisites in the [development guide](docs/DEVELOPMENT.md). Install locked dependencies with `npm ci --prefix cli`, then run `make build` before `make test`; some tests consume the built binaries. While developing, run one test file at a time through the test runner, which gives it a throwaway home directory and no D-Bus session, so it cannot reach a Linux desktop keyring:

```sh
cd cli && node scripts/run_tests.mjs test/<name>.test.ts
```

A throwaway `HOME` is mandatory: never point tests or probes at your real `~/.nexus` or `~/.config/nexus`. The complete suite needs Linux isolation facilities and security tools configured by the CI workflow. Do not disable isolation to obtain a pass; report the blocker and the exact command instead.

Do not use production credentials or inference services for tests. Local fixtures and deterministic regressions are preferred. Fixtures, examples and test data use invented names, never real paths, hosts or repositories.

## Evidence a pull request needs

- **Validation:** the exact commands you ran, their results, and the commit they ran on. "Tests pass" without commands is sent back.
- **Regression test:** every behavior change has one, or the PR explains why one is impossible. A test may record a known gap; it may never be weakened to pass.
- **Documentation:** user-visible behavior changes update the docs in the same PR.
- **Installed check:** for a user-visible change, someone runs the released build once after the change ships and records the result on the PR. Passing source CI is not proof that the installed product behaves the same way.
- **Support claims:** any statement that Nexus supports a platform, provider or integration carries a level, and a PR may not raise a level without the evidence for it:

| Level | Meaning | Evidence |
| --- | --- | --- |
| `planned` | Intended; no support claim | None |
| `best-effort` | Works in practice; not qualified; reports accepted, no fix commitment | A reproduction |
| `supported` | Qualified for a named release | CI or acceptance evidence on that platform and release |
| `qualified` | Supported, plus installed-product evidence | Installed-build evidence with exact versions, platform and observation date |

Current platforms: Linux `supported`; WSL `supported` through the Linux client; macOS `best-effort` (officially planned); Windows `planned`.

## Critical mutation testing

Safety-critical changes require the targeted mutation gate and independently
reviewed behavioral assertions. Follow
[Critical mutation testing](docs/CRITICAL_MUTATION_TESTING.md) for prerequisites,
evidence and blocked cases. Add registry entries for new enforcement paths.

## Review

Only the maintainer merges. Passing required checks is necessary, not sufficient.

Every PR also gets a second review from CodeRabbit, which the maintainer triggers by hand when the PR is otherwise ready (`@coderabbitai full review`, then `@coderabbitai review` after any later push), so the review covers the exact commit being merged. Answer each finding with a fix or a written reply. Conversations must be resolved before merge. Do not post `@coderabbitai` commands yourself: bulk-resolving or approving through CodeRabbit is not an answer to its findings, and the maintainer re-runs the full review if it happens. CodeRabbit's review is not an approval and does not replace the maintainer's review. Security-boundary changes are never merged without a CodeRabbit review of the current head.

Targets, not guarantees: first triage within 7 days, a proposal decision within 14 days. PRs waiting on the contributor get a reminder after 30 days and are closed after 60, with an invitation to reopen.

## AI-assisted contributions

Welcome. You remain responsible for correctness, licensing, security and an understandable diff.

- Disclose material assistance in the PR: which tool or agent, and what it produced.
- Do not paste agent transcripts, shell history, prompts or private planning notes into public text.
- Coding agents follow the "External contributors and their agents" section of [AGENTS.md](AGENTS.md).
- Unreviewed bulk-generated changes and mass reformatting are closed without review.

## Public text

Before you post a PR description, comment or issue, read the exact text and remove local paths, home directories, host names, IP addresses, user names, credentials, tokens, private repository names and internal infrastructure terms. If something slips out, edit every affected revision and keep the cleanup comment generic.

## Licensing and sign-off

Contributions are made under the repository's [MIT license](LICENSE); no CLA is required. Sign off every commit with the [Developer Certificate of Origin](https://developercertificate.org/) (`git commit -s`), certifying that you have the right to submit it. This includes merge commits: update your branch with `git merge --signoff`, because GitHub's "Update branch" button creates a merge commit without a sign-off. `lane-check / ownership` fails a PR with any commit lacking a `Signed-off-by` line, unless the PR's author is the maintainer or Dependabot. Third-party code or data must name its source and license in the PR; incompatible licenses are rejected.

## Credit

Release notes credit contributors by GitHub handle. Credit grants no repository authority.

Project governance, including when these rules are revisited, is in [GOVERNANCE.md](GOVERNANCE.md).
