# Critical mutation testing

Safety-critical behavior requires targeted behavioral mutation testing throughout
the engineering lifecycle. Maintain the registry in `scripts/mutation/registry.json`
when changing an enforcement path. Each required entry identifies one production
defect and one named behavioral invariant. Add a failing regression test before
fixing a discovered defect. Review additions and changes to the registry, its
digest, the harness, tests and workflows independently.

## Qualification

On Linux with Node 22 or 24, bubblewrap, Git, tar and installed CLI dependencies,
commit the source under test and run

```sh
HOME=$(mktemp -d) node --test scripts/mutation/harness.test.mjs scripts/mutation/workflow.test.mjs scripts/mutation/retrospective.test.mjs
HOME=$(mktemp -d) node scripts/mutation/run.mjs
```

Use a throwaway XDG configuration and cache directory as well. The harness
archives tracked inputs from the exact commit, copies only the allowlisted
files into disposable trees, and runs tests with a read-only source mount,
isolated namespaces, temporary home and no network. It mounts installed
dependencies read-only. It refuses when isolation cannot start. Do not disable
isolation to obtain a pass.

The unmodified baseline and restored behavior must pass. A kill requires the
named test to fail with its exact assertion marker and an assertion error.
Collection, compilation, dependency, unrelated assertion, timeout and cleanup
failures cannot count as kills. `KILLED`, `SURVIVED`, `INVALID`, `ERROR`,
`EQUIVALENT` and `BLOCKED` are distinct classifications. Equivalent mutations
require independent justification and replacement with a meaningful required
case. The acceptance command exits nonzero unless every required case is killed.
Diagnostic runs cannot establish acceptance.

CI runs the full initial critical registry on each change and requires its
result in the aggregate check. Scheduled runs repeat the full registry on both
supported Node versions. The JSON artifact binds results to the source commit
and registry digest. The three future entries remain blocked until their
provider or verification controls exist. They do not count as detected.
Changes beyond NXE must add their own applicable safety invariants before
claiming mutation qualification.

## Review and retrospective

A fresh reviewer must inspect the production path, intentional defect,
baseline and mutated assertion, isolation and cleanup. Review the actual CI
run and artifact for the exact head. Protect workflow and registry changes
through maintainer review. Repository governance can still permit a candidate
to alter its own checks, as documented in AT-13. External enforcement remains
necessary for adversarial acceptance.

Record survivors, invalid cases, weak assertions, repeated defects and
unsupported completion claims in the existing retrospective. Propose tests
and mutations for review. Automation must never remove tests, weaken policy or
lower thresholds. Coverage supplements this evidence.

To propose regression work from a complete gate artifact and matching
engineering outcome records, run from the CLI directory

```sh
HOME=$(mktemp -d) node --import tsx ../scripts/mutation/retrospective.mjs gate.json outcome-runs.json
```

The command reads the pinned registry, rejects incomplete or mismatched
artifacts, and writes review-only retrospective JSON to standard output.
Keep outcome records and output local unless separately approved for sharing.
No test, policy or acceptance threshold is changed.
