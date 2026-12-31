# CI-R01: hosted macOS capacity resilience and CI efficiency

Review-only record for the `release/v1.4.2` slice. This is not a merge, tag, or
qualification claim. After-change acquisition metrics are not available until
this candidate has run on GitHub-hosted runners.

The unresolved macOS sandbox service-cleanup failure is a separate behavioral
defect. An executed sandbox failure stays `BEHAVIORAL_FAILURE` and is never
retried as an acquisition miss.

## Existing mitigation inventory

Inspected on `origin/release/v1.4.2` at `7473bc61b0f71a116a078a30d59510979720d72c`.

| Control | Where | Kept |
|---|---|---|
| Cancel superseded pull-request runs | `ci.yml` concurrency group `ci-pr-<n>`, `cancel-in-progress` only for `pull_request` | Yes |
| Push and dispatch runs are never cancelled by a later PR push | concurrency group `ci-run-<run_id>` | Yes |
| Restricted push triggers | `main` and `release/**` | Yes |
| Apple Silicon qualification image | `macos-arm64` and both retries use `runs-on: macos-latest` | Yes |
| First-step runner-start marker | `Record that a runner took this job` writes `started=true` | Yes |
| Two abandoned-job retries | `macos-arm64-retry-1` and `macos-arm64-retry-2` | Yes |
| Fail-closed aggregate | `test-matrix` runs with `always()` and requires a deciding Mac success | Yes, now through `scripts/ci/macos_policy.mjs` |
| Required checks | `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64` | Yes |
| Native keychain qualification | `keychain-platform.yml` matrix includes `macos-latest` | Label updated |
| Release packaging | `release.yml` `package-macos-arm64` uses `macos-latest` | Label updated |
| Workflow pin tests | `cli/test/macos_ci.test.ts`, `release_workflow_parity.test.ts`, `check_requirements.test.ts` | Updated to the new graph |
| NXE critical mutation registry | `scripts/mutation/registry.json` | Unchanged length and IDs |

The operator requires GitHub-hosted Apple Silicon on `macos-latest`. No paid capacity, Intel substitution, draft skip or path exemption was added.

## Baseline measurement

Sample: 50 most recent CI runs fetched on 2026-12-29, of which 49 had completed
and 40 contained `macos-arm64` jobs. Window: 2026-12-28T07:16:18Z to
2026-12-28T23:30:43Z. Repository CI history at fetch time: 6358 runs.

Percentiles below use the inclusive linear method on the sorted sample.

| Metric | Measured value |
|---|---|
| First `macos-arm64` acquired | 15/40 (0.375) |
| First `macos-arm64` unacquired | 25/40 |
| Unacquired wait until cancel | median 877 s, p95 901 s, n=25 |
| Acquired wait (`started_at - created_at`) | median 447.5 s, p95 682 s, n=14; one negative wait excluded |
| First acquired execution | median 592 s, p95 855 s, n=15 |
| Mac-bearing runs cancelled or superseded | 20/40 |
| Non-cancelled outcomes | 11 first success, 5 retry recovered, 1 first-attempt behavioral failure, 1 retry-2 behavioral failure, 2 all attempts unacquired |
| Executed behavioral Mac jobs in the sample | 3 (`162068200262` retry-2 failure; `161926107237` failure on a cancelled run; `162038969884` first-attempt failure) |
| Non-skipped retry jobs | 49 |
| Mac jobs listed, including skipped retries | 120 |
| Non-skipped Mac jobs acquired / unacquired | 21 / 68 |
| `linux-x86_64` on the 20 non-cancelled Mac-bearing runs | 20/20 success |
| Hour-of-day sample | one UTC day; too small to justify off-peak scheduling |

REST reports an unacquired hosted job as `conclusion: cancelled`, `runner_id: 0`,
empty `steps`, and `started_at` equal to `created_at`. The same attempt appears
to Actions as `abandoned`, which is why the existing retry jobs ran. Check-run
annotations on a sampled unacquired job include:

- `The job was not acquired by Runner of type hosted even after multiple attempts`
- `Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.`

A cancelled zero-step job without that acquisition annotation is not classified
as capacity exhaustion. `started_at` is not a runner-start signal.

The earlier `linux_fail` flag in the sample is true only on cancelled runs. It
is not evidence that Linux packaging failures were consuming Mac queue slots.
This sample does not measure how many Mac requests a compile or lockfile
preflight would have prevented. Preflight is justified as a cheap fail-closed
admission check, not as a demonstrated acquisition-rate improvement.

## Architecture

```
pull_request / push / workflow_dispatch
        |
        +-- linux-preflight (ubuntu-22.04)
        |         |
        |         +-- macos-arm64 (macos-latest) only if preflight succeeded
        |                   |
        |                   +-- retry-1 only if abandoned, unstarted and proven
        |                   +-- retry-2 only if retry-1 abandoned, unstarted and proven
        |
        +-- test-gates, test-shard, diff-coverage, critical-mutation, linux-x86_64
        |     start independently of preflight and of macOS
        |
        +-- test-matrix (always) requires preflight, Linux gates, mutation,
              coverage, and one deciding macos-latest success
```

CI, release packaging and native keychain use `macos-latest` and check Darwin arm64 at runtime. A manual dispatch builds the selected ref and obtains the admission tests and architecture guard from the workflow revision so older refs cannot supply or omit those controls.

Linux jobs are not serialized behind preflight. Only Mac acquisition waits.

No `workflow_run` watcher was added. The existing two in-workflow retries
already recovered 5 of 20 non-cancelled sampled runs. A second privileged retry
loop would compete with those jobs, need `actions: write`, and is not justified
by the sample.

## Threat model

| Asset | Threat | Control |
|---|---|---|
| Required Mac qualification | Skip, draft bypass, or `paths-ignore` makes a missing Mac look successful | Aggregate rejects skipped, abandoned-exhausted, and failed preflight; pin tests forbid `paths-ignore` and `workflow_run` |
| Retry budget | Retry an executed failure, a started job, a cancelled run, or a third attempt | Retry `if:` requires preflight success, `abandoned`, `started != true` and a successful proof job with `retry == true` |
| Platform identity | Intel, Linux, or a different runner label accepted as ARM64 qualification | `assert-platform` requires Darwin, arm64, and label `macos-latest` |
| Evidence identity | Stale SHA, wrong workflow, or unpaginated job list | `acceptEvidence` and `paginateJobs`; no write-authority consumer of PR artifacts |
| Privileged automation | `workflow_run` with `actions: write` executing untrusted PR source | Not introduced. Default access is `contents: read`. Both proof jobs also use `actions: read` and `checks: read` with `GH_TOKEN` to verify job identity and runner acquisition annotations |
| Fork and contributor runs | Untrusted code on self-hosted Linux | Existing fork routing to `ubuntu-22.04` is unchanged |
| Workflow self-edit | A candidate can change its own checks | Documented AT-13 residual; independent review of the exact head remains required |

Independent security review of a privileged watcher is not applicable because
that watcher was not added. Review of this workflow, policy module, and
mutation registry is still required before merge.

## Workflow changes

- Add `linux-preflight` on `ubuntu-22.04`: version sync, invariants, lockfile
  checks, `npm ci` / TypeScript build, `cargo check --locked`, policy tests, and
  the macOS / release workflow pin tests.
- `macos-arm64` needs `linux-preflight` and asserts Darwin arm64 on `macos-latest`.
- Both retries need `linux-preflight` and still require the previous attempt to
  be `abandoned` with `started != true`. Each also requires its proof job to succeed and report `retry == true`. Zero steps alone never qualify.
- `test-matrix` checks out the candidate, installs Node, and runs
  `node scripts/ci/macos_policy.mjs enforce-aggregate`. Timeout is 10 minutes
  because checkout and setup-node were added.
- `critical-mutation` and the scheduled mutation workflow also run
  `scripts/mutation/ci_run.mjs`.
- Concurrency, `macos-latest`, the started marker, two retries, and fail-closed
  required checks are preserved.
- Draft and documentation-only pull requests still require final-head macOS
  qualification. No merge-requirement change is proposed.

PR #1681 also edits `.github/workflows/ci.yml` and
`.github/workflows/mutation-scheduled.yml`. This slice does not modify #1681,
#1684, #1685, #1686, or #1688.

## Acquisition classification

Trusted inputs: job id, run id, expected labels, runner id and name, executed
steps, started marker, REST conclusion, Actions result, run conclusion,
acquisition annotation, superseded / obsolete flags.

| State | Meaning |
|---|---|
| `ACQUISITION_ABANDONED` | No runner, zero steps, cancelled or abandoned, and the hosted-acquisition annotation is present |
| `RUNNER_STARTED` | Started marker or executed steps, without a terminal success or failure yet |
| `BEHAVIORAL_FAILURE` | A runner started and the job failed. Never retried as acquisition |
| `INFRASTRUCTURE_FAILURE` | Unexpected labels, started-then-cancelled without a cancelled run, or abandoned without the acquisition annotation |
| `SUPERSEDED` | Workflow cancelled, obsolete candidate, or unstarted cancel without the acquisition annotation |
| `QUALIFICATION_PASSED` | A started Mac attempt succeeded and the aggregate accepted it |
| `BLOCKED_UPSTREAM_CAPACITY` | Every Mac attempt was acquisition-abandoned. Not success |

Zero steps alone is not acquisition abandonment. An executed failure remains
behavioral even if REST later reports `cancelled`.

The aggregate accepts only:

- `success / skipped / skipped`
- `abandoned / success / skipped`
- `abandoned / abandoned / success`

after preflight and the Linux gates succeed. `abandoned / abandoned / abandoned`
fails as `INFRASTRUCTURE_FAILURE`. Only the separate evidence classifier can establish `BLOCKED_UPSTREAM_CAPACITY`. An all-skipped run fails.

## Tests and mutations

Policy tests live in `scripts/ci/macos_policy.test.mjs`. Workflow pins live in
the existing TypeScript files. CI mutations CI-M01 through CI-M19 live in
`scripts/mutation/ci_registry.json` and are executed by
`scripts/mutation/ci_run.mjs`. The NXE registry is unchanged.

Each CI mutation runs in an isolated network namespace with read-only policy, test and reporter inputs. It applies one production defect, runs the named test against the
mutant, and requires the unmodified baseline and restored source to pass. A
kill requires the exact marker and an assertion error.

Historical local qualification of the original 13 controls on the uncommitted candidate based on `7473bc61b`:

| Command | Result |
|---|---|
| `HOME=$(mktemp -d) node --test scripts/ci/macos_policy.test.mjs` (Node 22.22.2) | 20 pass, 0 fail |
| `HOME=$(mktemp -d) node --test scripts/ci/macos_policy.test.mjs` (Node 24.21.0) | 20 pass, 0 fail |
| `HOME=$(mktemp -d) node scripts/mutation/ci_run.mjs` (Node 22 and 24) | 13/13 `KILLED` |
| `HOME=$(mktemp -d) node --test scripts/mutation/workflow.test.mjs` | 2 pass, 0 fail |
| `cd cli && HOME=$(mktemp -d) node --import tsx --test test/macos_ci.test.ts test/release_workflow_parity.test.ts test/check_requirements.test.ts` | 46 pass, 0 fail |
| `npm --prefix cli run build` | exit 0 |

The historical table predates final-head verification. After-change Mac queue, acquisition,
retry, and end-to-end times must be measured from those runs. This record does
not claim improved acquisition probability.

## Operational runbook

1. If every attempt is abandoned, retain the aggregate `INFRASTRUCTURE_FAILURE`. Check each attempt for the exact hosted acquisition annotation, no assigned runner and no executed step before recording `BLOCKED_UPSTREAM_CAPACITY` with `classifyAttempts`. Preserve the original jobs. A maintainer may rerun confirmed acquisition failures and their dependents.
2. If a Mac job started and failed, classify `BEHAVIORAL_FAILURE`. Do not retry
   it as capacity. The sandbox service-cleanup investigation stays on that
   path.
3. If a newer pull-request push cancelled the run, classify `SUPERSEDED`. Do
   not requeue the obsolete candidate.
4. Confirm the job requested `macos-latest`, then confirm Darwin arm64 after a
   runner starts.
5. Keep the original attempt conclusions. Do not add a third automatic retry
   without a new measurement.
6. Do not change `timeout-minutes` as a capacity fix. GitHub already cancels
   unacquired hosted jobs after about 15 minutes.
7. Do not move qualification to Intel, Linux, paid, or unapproved self-hosted
   Macs.

## Remaining upstream dependency

GitHub staff on [actions/runner-images#15291](https://github.com/actions/runner-images/issues/15291)
described the cancellations as hosted macOS capacity, not an image defect.
GitHub staff on [community discussion 211885](https://github.com/orgs/community/discussions/211885)
said additional Mac capacity is planned to begin in January 2027, with
progressive improvement through January and February, and that the plan is not
a guaranteed restoration. Until that capacity exists, a candidate whose Mac
attempts are all abandoned remains unqualified.

## Reference coding

XERJ queries against `goose`, `opencode`, and `nexus-docs` found no peer
analogue for this GitHub-hosted macOS admission and classification policy. The
implementation follows this repository's existing `ci.yml` retry and aggregate
controls.
