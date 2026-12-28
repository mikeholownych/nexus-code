# Release process

Building, packaging and tagging are described in [Development and release](DEVELOPMENT.md#release-package). This page covers the documentation steps that follow a stable tag.

## Validation readiness before release freeze

Do not wait until implementation is finished to discover whether qualification can run. At release kickoff, create a readiness table from the applicable acceptance criteria. For each row, record its owner, source or installed-artifact identity, required host and inputs, exact command, pass threshold, cost classification, independent reviewer or custodian, evidence path, and current status. Use explicit states: `NOT READY`, `READY`, `RUNNING`, `PASS`, `FAIL`, `NOT RUN`, or `INVALID SETUP`.

Before feature work is declared complete, preflight every non-code dependency that could block qualification: evaluator host access, runtime and toolchains, local inference connectivity, sealed-corpus compatibility and custody, terminal access, registry-account setup, and reviewer availability. Resolve an unavailable dependency with an owner-approved scope or applicability decision at that point, or keep it visibly blocked while development continues. Do not treat a development fixture as held-out evidence, a green source suite as installed-package qualification, or a missing result as a pass.

Run source checks continuously on the release branch. As soon as a workflow-built RC exists, start artifact-bound checks in parallel where independent; serialize shared resources such as the local inference gateway. Archive the initial failure and every retry. Label setup failures `INVALID SETUP` with the cause and retain them separately from product verdicts; only a complete, correctly configured rerun can establish a pass. A release is ready only when each applicable row is `PASS` or has a requirement-specific owner-approved disposition recorded in the acceptance procedure and readiness evidence.

## Critical mutation acceptance

Require a successful exact-head critical mutation artifact and independent
review of the harness and designated invariants. Surviving, invalid, blocked or
unexecuted required mutations fail acceptance. Record future controls and
their owners separately. See [Critical mutation testing](CRITICAL_MUTATION_TESTING.md).

## After the stable tag

The release workflow does not touch the README, the CHANGELOG or `docs/releases/LATEST`. Once the stable tag is published, make a manual follow-up commit (a normal PR) that:

1. Sets `docs/releases/LATEST` to the new stable tag (one line, `vX.Y.Z`).
2. Updates the README status line ("the latest stable release is ...") and the README and `quickstart.md` install pins to that tag, and removes any "in development" wording for it.
3. Replaces `Unreleased` in the CHANGELOG heading of the new version with the tag date.

`node scripts/check_doc_versions.mjs` (run in CI) fails when any of these disagree with `LATEST`, so the follow-up PR is the one that turns it green again. The stable-promotion commit itself passes because `LATEST` still names the previous stable tag and the new version may stay `Unreleased` until `LATEST` moves.
