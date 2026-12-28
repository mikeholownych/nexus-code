# Review policy

This is the policy every reviewer applies, human or automated. CodeRabbit receives the same rules through `reviews.path_instructions` in `.coderabbit.yaml`; when this file changes, change that file in the same PR. Both files are maintainer-owned.

The reviewer never approves. A review is findings plus evidence; the maintainer decides and merges.

## Always flag

- An edit to a maintainer-owned path (`.github/contribution-lanes.json`, `maintainerOwned`) in a PR whose author is not the maintainer.
- A hand edit to a generated file: `cli/src/providers.generated.json`, the schemas and samples in `docs/protocol/`, or version fields written by `scripts/sync-version.mjs`.
- A test whose expectation was weakened, skipped, deleted or special-cased instead of the cause being fixed, or an error that is now swallowed.
- A credential, token, private key, internal host name, real personal path or real repository name in code, fixtures, docs or test data. Fixtures use invented names.
- A support claim (platform, provider, integration) raised above the evidence for it. Levels are defined in CONTRIBUTING.md.
- A behavior change with no regression test and no stated reason.
- A new or changed provider host that is not covered by `cli/src/providers.pins.json`.

## Security-boundary paths

For paths in the `security-boundary` lane, also check:

- The change fails closed: a missing, malformed, oversized or hostile input, an unavailable dependency, a timeout and a crash each end in refusal, not permission.
- There are tests for hostile and malformed inputs, and for the fail-closed path.
- Path handling resolves symlinks and stays within its root; process execution does not consult a caller-controlled `PATH`.
- No secret reaches a log, receipt, error message or persisted record.
- Raise as a question, not a blocker, when the PR does not link an accepted proposal.

## Critical mutation evidence

Check that each designated defect reaches the production enforcement path.
Require a passing baseline and restored run, the intended assertion failure,
source isolation and cleanup. Reject missing or surviving critical cases,
weakened registries, optional CI steps and unsupported completion claims.
Review exact-head evidence and the retrospective disposition independently.

## Never flag

- The size or line count of a JSON file (catalogs, fixtures, schemas, manifests). Review its content for correctness, duplication and trust-boundary mistakes instead.
- Style preferences already settled by the formatter or the type checker.
