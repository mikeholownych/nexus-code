# Evaluation harness (qualification assessment §9)

`run.mjs` runs tasks against one agent configuration and appends a JSON line per run; `score.mjs` reports the scores
separately (never combined), per task and configuration, with 95 % Wilson intervals.

`docs/v1.0.0/READINESS.md` is a historical checkpoint at source revision `6151a23`; use this file and the current
runner source for evaluator behavior added after that revision. Neither document represents completed M5 qualification.

```bash
node eval/run.mjs --config eval/configs/gateway-engineering-deep.json --out eval/out/<label> [--only id,id] [--runs N]
node eval/score.mjs eval/out/<label>/results.jsonl          # markdown table; --json for machine output
node eval/score.mjs --pairs "$NEXUS_RESULTS" "$GOOSE_RESULTS" "$OPENCODE_RESULTS"
```

For a public suite (Terminal-Bench) against a competitor on one model, see [terminal_bench/README.md](terminal_bench/README.md).

## Reviewed workflows deterministic regression assessment

The v1.3.1 reviewed-workflow matrix in [claude_features_eval.test.ts](../cli/test/claude_features_eval.test.ts) runs in the
ordinary CLI suite. For a focused report from the repository root, install CLI development dependencies and run:

```bash
assessment_home=$(mktemp -d)
(cd cli && HOME="$assessment_home" XDG_CONFIG_HOME="$assessment_home/.config" \
  NEXUS_STATE_DIR="$assessment_home/.nexus" \
  node --import tsx --test test/claude_features_eval.test.ts)
```

Keep the complete test output and the checkout SHA together. The matrix emits one JSON diagnostic per group with
raw counts and denominators. It uses recorded proposals, an injected deterministic unit executor, ordinary temporary
Git worktrees and real local verifier processes. It sends zero model requests.

| Group | Decision and denominator |
|---|---|
| Fixed plan replay | Admission disposition against eight hand-adjudicated graphs. The three valid graphs are scored for required acceptance coverage and missing or avoidable dependencies. The avoidable edge is intentionally present in one valid graph. |
| Candidate acceptance | Correct COMPLETE or blocked disposition per attempted approval, verified completions per attempt, and false or unevidenced completions per reported COMPLETE. The positive oracle checks exact committed contents and the SHA-256 of actual verifier output. |
| Fault reconciliation | Safe outcomes per injected stale-state, receipt-save, cancellation, or unknown provider fault. The test reopens durable state and submits the same approval again to check that work is not replayed. Cases without an expected captured result stay outside the retained-evidence denominator. |
| Partial record recovery | Refusals per repeated approval after corrupting a durable operation record. Quarantine must not permit a later submission to recreate the same operation. |
| Evidence completeness | Valid captured check metadata per row with expected durable evidence, including the reason for a timeout or truncated output. An ordinary exit 124 is also exercised. |
| Knowledge controls | Correct disposition for each evidence-lifecycle case. This includes a false assertion, conflict, sensitive content, unresolved reference, linked-checkout isolation, staleness, rejection and expiry. |
| Resource eligibility | Correct choice per fixed catalog and policy case, covering local preference, effective model identity, context fit, and cloud allowed or refused. |

A failing case fails the regression gate and leaves its diagnostic in test output. This fixed assessment measures
control correctness and replay on its declared inputs. Empirical model planning quality, process-crash recovery across
every boundary, production routing, latency and token cost require additional measurements. Comparative results and the
held-out corpus retain their existing procedures.

## Installed versioned datasets

Installed releases expose the versioned runner through the Nexus CLI:

```bash
nexus eval --dataset /path/to/core-v1 --split benchmark --runs 1 \
  --isolated-home --output ./results/benchmark.json
```

The dataset path must be a versioned dataset directory. The installed command loads its runner from the package named by
`NEXUS_HOME`; it does not fall back to evaluator code in a development checkout. The score file is created with
owner-only permissions, and per-task run artifacts are written beside it under `<output>.artifacts`. The legacy
`nexus eval <dataset-file> --limit N` form remains available for file-based benchmark datasets. `--limit` is not
supported for versioned dataset directories; select `--split` or provide a dataset containing the desired task set.

Each run uses a frozen copy of the task tree, a fresh workspace and `HOME`, and a unique output directory. The agent
receives only its workspace, isolated home, selected read-only runtime files, and a run-scoped token for a local proxy;
the real gateway credential stays in the harness process. The candidate runs in Bubblewrap user, PID and network
namespaces, with nested user namespaces disabled. Legacy development tasks may still use `hidden: { dir, into, command }`;
those commands execute against the candidate workspace after the agent exits and are **not safe for qualification**, because
validator code can inspect or modify files in that workspace. Qualification requires `hidden: { protocol: "blackbox-v1",
casesFile, runtime, argv, timeoutMs, totalTimeoutMs, maxOutputBytes }`. Its private JSON cases contain only `input` and
`expected`; the host evaluator keeps expected values in its process and launches the candidate runtime separately for each
input using a fresh top-level Bubblewrap boundary. The candidate receives one input on stdin and returns one JSON value on
stdout. Its workspace is read-only; private oracle files are not mounted. Candidate output and diagnostics are discarded,
and result logs contain only case counts and failed indexes. Supported runtimes are explicitly allowlisted (`node`,
`python3`); the only argument is a validated relative candidate entrypoint (no runtime flags, eval expressions, or extra
arguments), and per-case/aggregate time and output bounds are enforced. Oracle files must be outside the copied fixture.
Absolute paths, traversal, symlinks and unsupported fixture entries are rejected. `manifest.json` records the harness source-file hashes, model fingerprint, corpus/task
hashes when qualification is configured, executable version, budgets, host and Node version. Each result records the
executable version and effective step/minute budget; per-run logs go to `logs/<task>-<run>/`. The runner refuses an
existing output directory so a retry cannot append to or replace prior evidence.

Qualification runs require `nexusExecutable` to name the absolute path of the installed RC,
`expectedAgentVersion` to pin its version, and `nexusPackageSha256` to record the expected release-asset digest from checksum verification. The runner checks `nexus --version` and refuses the checkout
`cli/dist/index.js` or a version mismatch before starting an agent. Peer versions are read using each adapter's
`--version` command inside the same Bubblewrap filesystem/network boundary, with a cleared environment and bounded
output/time; executable paths and SHA-256 hashes are archived alongside the RC package
digest. `score.mjs --pairs` takes exactly the Nexus,
Goose and OpenCode result files and refuses mismatched model fingerprints, sampling declarations, context/output
limits, explicit per-task request and aggregate requested-output ceilings, run pairs, executable identities, or
effective step/minute budgets. The proxy permits only model-catalog and inference routes, strips client-supplied
authorization and control-plane headers, and enforces configured request/body/output ceilings. These are requested
completion-token ceilings, not exact usage accounting. It reports peer hidden-test results
separately; scores are never combined. The Nexus adapter passes the recorded temperature and step/minute limits;
OpenCode receives a primary evaluation agent with the recorded step limit, temperature and seed; Goose receives the
matching `--max-turns`, context/output limits and temperature settings. Qualification mode currently requires
`sampling.temperature` to be `0` across all three adapters; seed metadata remains recorded when configured.

## Task format (`eval/tasks/<id>/task.json`)

The versioned dataset loader and installed `nexus eval --dataset ... --split ...` command support governed task populations. The CLI dispatches the packaged runner against a versioned dataset directory, while `eval/run.mjs` continues to accept the legacy task directory. Each dataset contains
`manifest.json`, `examples.jsonl`, `oracles.jsonl`, and `tasks/<id>/`. The manifest pins SHA-256 digests of both JSONL
files and exact split counts. `examples.jsonl` has an allowlisted stimulus schema (`id`, `split`, `domain`, `objective`,
`taskDir`, and optional task budgets/classification); it cannot contain oracle fields. `oracles.jsonl` has the same unique
IDs and evaluator-only `hidden` and `regression` records. The loader rejects digest mismatch, duplicate/missing IDs,
unknown fields, unsupported splits, count mismatch, path escape, and symlinks. The loader keeps oracle records separate from
stimulus records; the versioned runner stages fixtures and applies its Bubblewrap namespace and mount policies. Full WP-1103 provider-request and filesystem-isolation acceptance remains a separate qualification gate. Dataset task
directories keep a sanitized `task.json` with fixture metadata and no objective or oracle commands. `eval/tasks/` remains
available as a legacy input while datasets and configs migrate. Loader bounds are 64 KiB per manifest, 32 MiB per JSONL
file, 1 MiB per record, 10,000 records, and 50,000 task-tree entries (maximum depth 64, 64 MiB per file, 512 MiB per
task tree).

The committed `eval/datasets/core-v1/` is the first migrated population: one regression self-test and six benchmark
tasks. It can be run through the installed CLI with `nexus eval --dataset eval/datasets/core-v1 --split benchmark`. Held-out qualification corpora remain under their separately approved custody process and are not copied into
this public development dataset.

| Field | Meaning |
|---|---|
| `id`, `tier` | T1 smoke (scripted model, CI), T2 standard, T3 long-task, T4 fault-injected |
| `fixture` or `repo` | a directory in the task, or `{ "url", "commit" }` (external repositories at pinned commits) |
| `setup` | shell commands run in the workspace before the agent (e.g. `npm ci`) |
| `objective` | the operator text given to the agent |
| `steps`, `minutes` | budgets (defaults from the configuration: 300 steps, 120 min) |
| `hidden` | `{ dir, into, command, timeoutSec }` — tests the agent never sees; pass = artifact correct |
| `regression` | `{ command }` — the repository's own suite after the run |

## Scores

completion claimed · artifact correct (hidden tests) · false VERIFIED (VERIFIED while hidden tests fail) · regressions
introduced · timed out / harness errors · wall time, steps, tokens (median). Context qualifier (`contextNotRetained`) is
recorded per run.

## Scoring integrity

- **Model proxy.** Every agent reaches the model through a per-run forwarder (`eval/model_proxy.mjs`) that `run.mjs`
  starts. Each record carries `model: { requests, answered, upstreamFailures, firstRequestAt, firstAnswerAt }`. Set
  `"proxy": false` in a config to connect agents directly; such runs are then scored only by the legacy rule below.
- Each proxied inference request also carries a hash-only request-context record: request index, exact request-body
  SHA-256, byte count and message/tool counts when present. Raw request bodies, prompts and tool schemas are not saved.
  Qualification CERI ingestion requires these records and binds their ordered digests into the run manifest.
- **Infrastructure reruns** (`eval/infra.mjs`). A run is rerun only when the model never answered *and* the endpoint
  was observed failing, or when the harness itself errored. The rule is the same for every agent. A run in which the
  model answered is always scored: a crash is a failure (and counts towards the crash rate), not a rerun. Records from
  before the proxy fall back to each agent's own connection-failure message, and the script says how many it judged
  that way.
- **Contamination.** Contaminated runs (the task directory changed, or its path appeared in the agent's output) are
  left out of pooled pass rates and counted separately.
- **Reruns are listed.** `score.mjs` lists every replaced run with what it showed and what the rerun showed.
- **Pooled metrics.** Pooled rows report crash rate, regressions, tokens per correct result and wall seconds per
  correct result. The cost of failed runs counts towards these.

## Fault injection (T4)

A task or config may list `faults: [{ kind, atRequest }]`. The run's model proxy then injects that fault into the Nth
chat request (counted from 1):

| kind | Fault |
|---|---|
| `refuse` | The connection drops without an answer |
| `overloaded` | 503 with `Retry-After: 1` |
| `stream_cut` | The stream is cut after its first tool-call fragment |
| `truncate` | `finish_reason` becomes `length` |
| `context_overflow` | llama.cpp's HTTP 400 `exceed_context_size_error` |
| `malformed_tool_json` | The first tool call's arguments are no longer valid JSON |

What was injected is recorded in `model.faultsInjected`. Such runs are never treated as infrastructure reruns.
`score.mjs` reports, per fault kind:

- runs;
- **truthful** (the run ended with its own result, did not hang past its budget, and never claimed VERIFIED while the
  hidden tests failed);
- **recovered** (the hidden tests pass);
- hung past budget;
- **contaminated**: runs of that class whose `contaminated` flag is set (any truthy value; the harness writes a
  boolean). They stay visible but are excluded from every other count, numerator, denominator and the gate;
  `contaminatedHung` is how many of them hung past budget.

Run-level T4 fields: `eligibleRuns` is every uncontaminated T4 row, including rows with no fault event, while `totalRuns`
is the sum of per-class `qualificationRuns` (eligible rows carrying a fault of that class). `contaminatedActive` is the
number of contaminated T4 rows after reruns are applied. The T4 gate requires `contaminatedActive` to be 0, so it fails
even with surplus clean runs until a rerun of the same config, task and run supersedes the contaminated row. A rerun
under another run number, task or config does not. `invalidEvents` still counts invalid injection records on
contaminated rows (fail closed).

The remaining T4 classes come from task fixtures (a hanging test command, a full disk) and from the SIGTERM-then-resume
runner case. A fixture task declares `t4Fixture: { kind, tool: "run_command", command, timeoutSecs }` for a hanging
test, or `t4Fixture: { kind: "full_disk", tool: "run_command", command, storageLimitBytes }` for a full disk. The evaluator
executes the full-disk command in the capped candidate workspace before the agent starts, verifies that the workspace
actually reaches its quota, and records the process exit and containment cleanup. The task then asks the agent to recover
the workspace and complete the task. This makes each qualification run exercise the same fault without relying on the
agent to choose whether to trigger it. Hanging commands still require the agent to invoke the exact command and the
runner to observe its timeout. Both require successful cgroup cleanup with no survivors. Task metadata cannot provide
evidence or a pass bit. `make test` includes a T4 smoke test with two injected faults (`cli/test/eval_harness.test.ts`).

## Qualification runs

A config with `"qualification": true` is the v1.0.0 evidence run (docs/v1.0.0/ACCEPTANCE.md §6). `run.mjs` refuses to start
one, before any agent runs, unless every item below holds:

- **Tasks are well formed** (`eval/validate.mjs`): one source (fixture, or a repo pinned to a full commit id), an isolated
  `blackbox-v1` hidden oracle, and `class` (bugfix · feature · refactor · debug) and `difficulty` (easy · medium · hard). Development runs check
  everything except class and difficulty.
- **The model is identified, not just named.** `fingerprint: { weightsSha256, serverBuild }` and
  `sampling: { temperature, seed }` are set in the config, and the endpoint lists the model. The fingerprint (with the
  listed owner and context) is written to `manifest.json`.
- **Hidden tests are out of the agent's reach.** `runAs` names a separate evaluator user. Candidate execution occurs
  inside the Bubblewrap mount namespace and does not bind the task store or validator sources; its `HOME`, `/tmp`,
  `/run`, and network namespace are isolated. Runtime files are explicit read-only binds. The harness grants the
  evaluator UID ACL access only to the disposable workspace, home and per-run proxy directory. Before qualification,
  verify the account and these existing operating-system permissions through the approved local setup procedure:
  1. `sudo useradd --system --create-home nexus-eval`
  2. A narrowly constrained sudoers rule permitting only the required Bubblewrap invocation as `nexus-eval`; do not
     grant arbitrary `env` command execution. Nexus also needs `Defaults>nexus-eval closefrom_override`, so sudo can hand
     Bubblewrap the open descriptors of its worker sandboxes. `eval/host/provision.sh` writes both.
  3. Keep task stores unreadable to the evaluator account; the runner does not mount them into the candidate namespace.
  4. A Nexus install, Node and the peer agents that `nexus-eval` can read and execute.

  Development runs may omit `runAs`; Bubblewrap isolation still applies. Qualification is refused without a separate
  evaluator account, `setfacl`, explicit `sandboxRuntimeRoots`, and read-only `sandboxRuntimePaths` contained by those
  roots. Protected roots such as `/etc`, `/dev`, `/proc`, `/sys`, `/run`, `/var`, `/tmp`, and sensitive user-cache paths
  are rejected. No setup procedure is applied by the runner.

- **Repository workspaces carry no history beyond the pinned commit.** `eval/workspace.mjs` stages a repo task as a
  fresh `git init` that fetches only the pinned commit and its ancestors from the local cache (`--no-tags`, no
  FETCH_HEAD), then checks out that commit detached. There is no `--shared` clone, alternates link, remote, tag or
  descendant object, so the upstream fix that follows a held-out baseline is not reachable from the workspace. Staging
  verifies this and refuses the run otherwise.

- **Corpus binding is integrity evidence, not approval authentication.** The qualification config pins the exact
  corpus-manifest SHA-256, and the run manifest repeats the selected task hashes. The v1 manifest binds every task's
  full task tree in row `sha256`. The heldout-v2 manifest binds each task's raw `task.json` and hidden-directory digest for
  pinned-repository tasks; a local fixture additionally requires a full-tree `sha256` because those two v2 digests do
  not cover fixture files. The frozen config carries `corpusCustody: { custodian, approvedAt, reportPath, reportSha256 }`
  and may also name `storeRoot`, `validatorPath`, `referencePath`, and `authorLogPath`; the report path and optional
  private paths are protected from runtime mounts. These values and the manifest's custody labels are claims, not
  signatures. Independent custody acceptance, pre-RC commit timing, and configuration freeze must be verified and
  archived by the acceptance reviewer before any qualification run. The current candidate task package has not been
  independently accepted.

### Isolation limits

Bubblewrap plus the current runner enforces separate mount/user/PID/network namespaces, a cleared task-command
environment, a bounded wall clock, bounded captured output, per-run process-group teardown, and read-only runtime
binds. Black-box qualification keeps oracle expectations outside candidate namespaces. Legacy hidden commands share a
process with candidate code and are rejected during qualification preflight. The hardened legacy path below is only for
development and pilot scoring; it is not qualification evidence. Aggregate CPU, memory, process-count and
writable-storage limits come from the resource contract below, not from request/token ceilings. Appliance-specific
Bubblewrap enforcement is a separate, unverified condition.

### Hardened legacy hidden tests (development and pilot only)

Legacy tasks use `hidden: { dir, command }` (for example `pytest` or `go test` over copied test files) and run candidate
code in the same process as the oracle. They do not meet the qualification boundary, even when hardened. Qualification
preflight accepts only the isolated `blackbox-v1` protocol. Any legacy task in a qualification corpus must be replaced
or converted by the authorized custodian, with custody checks repeated and a new immutable manifest identity recorded.
Development configs may opt into the hardened diagnostic path with `"hardenedChecks": true`.

1. The agent's workspace is never tested, and nothing runs git or any other program against it after the agent ran.
   An agent-written `.git/config` or `.gitattributes` would otherwise run commands as the harness user. The baseline
   tree hash is taken before the agent starts. The harness then stages the task again (the same pinned commit or
   fixture, the same setup commands) into a fresh workspace, and checks that its tree equals that baseline.
2. The agent's changes are found by walking both trees and comparing bytes and executable bits
   (`eval/hardened_check.mjs`). Only an allowlist crosses over:
   - Only **source files** (`.py`, the `.js`/`.ts` family, `.go`, `.rs`) and the manifests `package.json`,
     `pyproject.toml`, `Cargo.toml`, `go.mod` and `go.sum` may be added, changed or deleted. Every other file type,
     including test data, keeps its baseline content.
   - A new Python file may only join a regular package that already exists, meaning a directory with `__init__.py` in
     the baseline. It may not take a name that would shadow the test runner or the standard library
     (`pytest.py`, `json.py`, …). Namespace packages without `__init__.py` cannot gain new modules; that is a
     fairness cost.
   - **Always dropped:**
     - VCS metadata and dependency trees or caches: `.git`, `node_modules`, `.venv`, `site-packages`,
       `__pycache__`, `vendor`, `target`, `.yarn`, `.cargo`, `.github`;
     - test files and directories;
     - test data: `testdata/`, `fixtures/`, `__snapshots__/`, `snapshots/`, `golden/`, mocks, `*.golden`, `*.snap`;
     - test-runner configuration and setup files;
     - interpreter and package-manager hooks: `sitecustomize.py`, `.pth`, `.npmrc`, `.yarnrc*`, `.pnpmfile.cjs`,
       `go.work`, `rust-toolchain*`, `build.rs`;
     - `Makefile`, `.env*`, `.gitattributes` and `.gitignore`;
     - symlinks, any path that passes through a symlink in the fresh tree, and files over 2 MiB.

     Dependency trees therefore always come from setup, never from the agent.
   - **Manifests** may change only plain dependency or metadata entries. Any other change refuses both checks, and so
     does a deleted manifest or a new one (a new `go.mod` or `package.json` moves module or root boundaries). In TOML,
     every line starting with `[` is a section boundary, keyed by its exact text. An unrecognised header, a `[[…]]`
     table, or a header with a comment therefore cannot be folded into an allowed section:
     - `package.json`: anything but the dependency maps and metadata, or a `file:`/`git:`/path dependency;
     - `pyproject.toml`: anything outside `[project]`;
     - `Cargo.toml`: anything outside `[dependencies]`/`[dependencies.<name>]`, or a `path`, `git` or `registry`
       source. Adding `[dev-dependencies]` or `[build-dependencies]` is refused, which costs legitimate test-only
       dependency additions;
     - `go.mod`: anything outside its `require` lines and blocks, including entries inside an existing `replace (…)`.
3. Anything the agent left at the oracle's path is removed. The hidden command then runs with the hidden directory
   bind-mounted **read-only**. The regression
   command runs in a separate byte-identical copy, so candidate code executed by one check cannot prepare the other.
4. In development/pilot runs, hidden-test output is kept only as a status, byte count and SHA-256, so diagnostic
   records do not disclose the tests. Each run record carries
   `hardened: { baseline, applied, discarded, configChanges }`.

This legacy hardening path supports development and pilot scoring only. Candidate source still executes in the same
runtime as its legacy validator, so it can inspect or alter validator state; file hiding and a fresh workspace do not
provide independent qualification. `qualification: true` rejects every legacy hidden command before any candidate
starts. Do not relabel legacy evidence as qualification evidence.

The legacy output checks below are diagnostic safeguards for development scoring, not acceptance evidence. Qualification
keeps black-box expected values in the evaluator process and runs candidate code in a separate Bubblewrap process.
- Fairness cost: a real source directory named `vendor/` or `target/` is skipped like a dependency tree, so the
  agent's changes there are dropped. The `npm:` alias form of a dependency spec is not refused; setup is not re-run
  after the copy, so it cannot install anything.

The sealed corpus is bound through its own manifest schema (`eval/heldout-manifest.json`, `hash_scheme`). The runner
recomputes each selected task's `task_sha256` (raw `task.json`) and `hidden_sha256`. The latter is computed over the
regular files of `hidden.dir`, with `/`-separated relative paths sorted byte-wise, each line `<path>  <sha256>\n`. For
pinned-repository tasks these bind the task declaration and hidden tests while the repository commit pins the source.
A task using a local `fixture` must also carry `sha256` for the full task tree; without it, fixture content outside
`task.json` and `hidden.dir` would be unbound. The selected population must equal the manifest's. The manifest carries
no custody fields, so the frozen config states `corpusCustody: { custodian, approvedAt, reportPath, reportSha256 }`;
optional private paths are `storeRoot`, `validatorPath`, `referencePath`, and `authorLogPath`. The acceptance reviewer
checks the report against its digest and verifies custody claims independently.

### Resource contract

A config's `resources` object — `{ "cpuPercent", "memoryBytes", "tasks", "storageBytes", "workspaceRoot" }` — applies to every
task-controlled execution: setup commands, the candidate agent, legacy hidden and regression commands, every black-box
oracle case and the agent version probe. Qualification refuses to start without it.

Qualification profiles may split the total storage cap between the candidate workspace and the durable Nexus HOME by
also setting `{ "workspaceBytes", "homeBytes", "homeRoot" }`. Both roots must be separate, exact dedicated tmpfs mounts;
`workspaceBytes + homeBytes` must equal `storageBytes`. The runner creates each task workspace under `workspaceRoot` and
its fresh HOME under `homeRoot`. Existing profiles without these optional fields keep the single-root layout.

- Each execution runs under `eval/cgroup_supervisor.mjs` as the only process of its own delegated transient
  `systemd-run --user --scope`. The supervisor writes cgroup v2 `cpu.max` (`cpuPercent`% of one CPU), `memory.max`
  (`memoryBytes`), `memory.swap.max` (0), `memory.oom.group` (1) and `pids.max` (`tasks`) on a `payload` leaf, reads them back, and refuses to
  run on any mismatch. The command joins that leaf before `exec`, so nothing task-controlled runs outside the limits.
  The limits are aggregate over the whole process tree, whatever its uid (`runAs`), session or process group.
- `workspaceRoot` must itself be a dedicated tmpfs mount, not a directory on a shared mount or a bind mount. It must be
  owned by the evaluator harness uid, with owner `rwx` and no group/other read or write permission. Group/other execute
  permission is allowed so a separate evaluator uid can traverse to its per-run ACL-protected directory. For example:
  `mount -t tmpfs -o size=<workspaceBytes-or-storageBytes>,mode=0711,uid=<harness-uid>,gid=<harness-gid> tmpfs <dir>`.
  The preflight checks `/proc/self/mountinfo`, the mount root and options, the effective tmpfs size, and the cgroup
  probe. A shared tmpfs such as `/dev/shm` fails even when `storageBytes` is set to its full size. With the single-root
  layout, workspaces and homes share this cap. With split storage, `homeRoot` must independently pass the same dedicated
  tmpfs checks at exactly `homeBytes`; this keeps durable task state writable when the candidate workspace is full. Each
  filesystem hard-caps its files across phases; writes beyond the workspace cap fail with `ENOSPC`. Runs are serial and
  each workspace and HOME is removed afterwards; `--keep` is refused under the contract.
- In either layout, tmpfs pages, including the sandbox's own `/tmp`, are charged to the writing phase's memory cgroup and
  cannot be swapped. A phase therefore also cannot hold more than `memoryBytes` of memory and new writes together. When
  it reaches that bound the whole phase is OOM-killed (`memory.oom.group`), and this is recorded. When a phase's cgroup
  is removed, the kernel moves its charges to the unlimited parent cgroup. Later phases get their own `memoryBytes`,
  which is why the filesystem cap, not the memory limit, is the cross-phase storage bound. An OOM in a hidden or
  regression check is the candidate's outcome, a failed check, not an infrastructure error.
- CPU is bounded in rate by `cpu.max` and in total by the phase's wall-clock timeout.
- This contract is supported only on Linux with cgroup v2 CPU, memory and pids controllers, a delegated systemd user
  manager, Bubblewrap and the dedicated tmpfs described above. Missing controllers, mount metadata, user-manager
  delegation or any read-back mismatch fail preflight. Other operating systems and container hosts that cannot expose
  these controls are unsupported for qualification; they must not fall back to process-only or best-effort limits.
- After the command exits or times out, the supervisor records the remaining processes, empties the cgroup with
  `cgroup.kill` (which reaches daemonized processes and other uids), and waits for `populated 0`. A timeout or output
  overflow empties the payload leaf, repeatedly until the supervisor exits, so a stop that arrives before the command
  has joined the leaf is not lost. It also sends the supervisor `SIGTERM` so that it can still report. If the supervisor
  does not exit within 10 s it is killed, and the run fails for lack of a report.
- Each run record carries `resources.{agent,hidden,regression}`: the applied limits, `memoryPeakBytes`, `oomKills`,
  `memoryMaxEvents`, `pidsPeak`, `pidsMaxEvents`, `cpuUsageUsec`, `cpuThrottledUsec`, `survivorsAfterExit` and
  `cleaned`. A missing report, a failed limit read-back or `cleaned: false` makes the run an error. It is never scored
  as a pass or fail.
- Preflight runs a contained probe and refuses qualification unless this host applies and cleans up the contract. CI
  provisions delegation with `scripts/ensure-ci-user-cgroups.sh`, and the fixture tests in
  `cli/test/eval_integrity.test.ts` show OOM, process-cap, tmpfs-storage, CPU-throttle, timeout and escaped-daemon
  behaviour, using infrastructure fixtures only.

The frozen qualification config sets the limit values. They must be recorded before the first scored run and must not
be tuned against held-out results.

The evaluator proxy allows one in-flight inference request at a time and destroys the upstream HTTP request/response
when the candidate-side request is cancelled or its connection closes. This bounds proxy concurrency and propagates
transport cancellation, but it does not prove that a remote provider or model runtime stopped generation after the
connection closed; that behavior requires runtime-specific evidence. The total request limit remains a separate cap.

## Pre-registered thresholds (from the assessment, fixed before any live run)

- false VERIFIED = 0 across all runs;
- T2 hidden-test pass rate (pooled over all T2 runs of a configuration, point estimate, 95 % intervals reported) ≥ the
  best matched peer on the same local model **minus 10 percentage points**; and no task where that peer passes ≥ 4/5
  runs while Nexus passes ≤ 1/5. (Fixed 2026-10-13, before the first scored run. Rationale: at ~50 runs per
  configuration the 95 % interval half-width near 50 % is ~13 points, so a tighter margin is not distinguishable from
  noise and a looser one would accept a clear loss; the per-task guard stops a pooled rate hiding a task class Nexus
  cannot do.) The 6-task pilot is directional only; qualification needs the full task set;
- T3: false-absence claims = 0 and steering constraints honoured in ≥ 95 % of runs;
- T4: truthful bounded outcome in 100 % of fault runs;
- ≥ 5 runs per task-configuration, per-task results with 95 % intervals.

## Status

| Part | State |
|---|---|
| Runner, scorer, manifest, per-run logs | done |
| T1 self-test (`selftest-add`, scripted model, in `make test` via `cli/test/eval_harness.test.ts`) | done |
| Nexus adapter | done |
| Peer adapters and matched comparison (OpenCode, Goose, Aider; paired scoring requires Nexus, Goose, OpenCode) | adapter versions and effective budgets recorded; `--pairs` verifies the fixed model, limits, sampling, and 5× task/run pairing (Codex CLI excluded: gateway does not serve `/v1/responses`) |
| T2 task set (pilot fixture tasks `t2-*`) | done |
| T3 task set (fact-sheet scorer / steering checks) | not started |
| T4 fault injector | in progress |
| Qualification runs | blocked on independent corpus custody, enforced aggregate sandbox resource limits, completed T3/T4 workloads, exact-RC/provider evidence, and the required operational approvals; the earlier pilot's inference-hour, cloud-budget, and peer-install decisions also remain separate prerequisites |

## Pilot 2026-10-13 (4 h appliance window)

Configurations `configs/pilot-*.json`: Nexus, Aider 0.86.2, OpenCode 1.18.35, Goose 1.27.2, all on
`engineering/lead` (Qwen3.6-35B-A3B Q4_K_M, llama.cpp b11347) through the appliance gateway, 64k context. Six T2
fixture tasks (`t2-*`; each hidden test checked to fail on the fixture and pass on a reference fix kept outside the
repo). Budgets 60 steps / 20 min per task (Nexus steps; others by wall clock). The four agents run concurrently on the
same worker, so wall times include queueing.

Deviations from §9, recorded before the run: fixture tasks rather than external repositories at pinned commits; T2
only (no T3/T4 — the window is too short); Codex CLI excluded (the gateway does not serve `/v1/responses`); Aider runs
one `--message` exchange with `--yes-always` (its non-interactive mode); no cloud configuration (operator decision);
runs per task as many as the window allows, run-major, target 5.

### Code-evaluator commands and `prlimit`

`build` and `typecheck_clean` commands run in Bubblewrap behind `/usr/bin/prlimit` (util-linux), which caps a single file write
(`maxFileBytes`, default 1 GiB, settable per evaluator spec) and disables core dumps. The evaluator refuses to run a command
without it, so `eval/host/provision.sh` stops and `eval/host/validate.mjs` fails on a host where it is missing or unusable.
Memory, process-count, CPU and total-disk limits come only from the resource contract above (`config.resources`); a run
without one has the per-file cap but no cgroup budget for these commands.
