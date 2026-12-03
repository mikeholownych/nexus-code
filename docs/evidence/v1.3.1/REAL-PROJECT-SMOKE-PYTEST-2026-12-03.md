# Real-project smoke: pytest module invocation (2026-12-03)

## Finding

The scheduled Real-project smoke [run 47025309902](https://github.com/mikeholownych/nexus-code/actions/runs/47025309902) failed on exact main commit `10bdbb1b672737e9898171852ad56cdfd10dff27`. Its three Node fixtures passed; the Python/pytest fixture ended `NOT_ESTABLISHED`. A local reproduction with a temporary diagnostic copy of the smoke harness exposed the command result:

```text
Verification Oracle: The selected verifier did not pass.
Command: pytest
Evidence: ENVIRONMENT (the verifier could not run; this is not a candidate failure), exit 127
bash: line 1: pytest: command not found
```

The fixture and local environment had the pytest module available to `python3 -m pytest`, but the `pytest` console-script entry point was unavailable in the sandbox PATH. Verifier discovery selected the bare console script even though the requested and portable Python invocation was the module form.

## Change

Discovery now selects `python3 -m pytest` (including filtered runs). Verifier source snapshotting recognizes both the console-script and module invocation forms, so the existing project configuration remains bound to the verifier.

## Validation

- The new verifier-discovery regression test failed before the fix and passed on Node 22 and Node 24.
- `npm --prefix cli run build` passed.
- The full four-repository smoke passed on Node 22.22.1: all three Node fixtures and the Python/pytest fixture reported `REGRESSION_FREE`.
- The smoke used its scripted loopback gateway. It made no live inference requests.
- The original GitHub failure remains recorded unchanged. These local focused results do not replace the PR checks or post-merge release-branch CI.
