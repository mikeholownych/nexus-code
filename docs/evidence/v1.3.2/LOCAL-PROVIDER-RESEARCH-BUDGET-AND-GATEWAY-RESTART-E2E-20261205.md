# Local provider research-budget and gateway readiness attempt

**Classification:** `NOT_ESTABLISHED`
**Date:** 2026-12-05 UTC
**Operation:** `goal-e24f9fbd-4f9d-439e-a8b3-38604cb0d66a`
**Disposable source baseline:** `2a45a8ebd7ea9720f9827adf6d4b8b2785d608e4`
**Qualification target:** Nexus CLI regression task for rejecting an incorrect `operation reconcile-effect` sequence.
**Provider:** configured local gateway at `10.0.8.5:8443`; planner alias `engineering/deep`, primary/coder alias `engineering/auto`.

## Result

The task did not produce a candidate change. It stopped first at the persisted estimated-token cap during research, then a bounded resume could not connect because the local gateway had no listener while its service was in `start-pre`. The provider client classified the connection refusal as `NOT_EXECUTED`; the durable operation had no unknown or pending request. The operator cancelled the isolated operation with its state preserved. No cloud provider was used and no user workspace or production configuration was changed.

This is a failed qualification attempt, not a pass and not evidence that local inference cannot complete the task. The reason the gateway readiness check remained in `start-pre` was not determined.

## Attempt record

| Phase | Setup and observation | Outcome |
|---|---|---|
| Initial run | Supported `cli/bin/nexus.js` REPL; disposable worktree at the baseline above; isolated temporary `HOME` and state; operator config and private CA referenced by symlink, without reading or copying credentials; sandbox `auto`; 24 inference submissions, 300,000 estimated tokens, 1,800,000 ms active time, 60 tool invocations, finite turn/task limits. | Research began. After the initial source-discovery call remained pending for more than three minutes, the operator interrupted the run. Nexus recorded `INTERRUPTED / NOT_ESTABLISHED`; no tool-call side effect was dispatched and the disposable worktree remained clean. |
| Budget pause | The resumed researcher made local-model calls and remained in source discovery. Nexus paused because `281,756` tokens were reserved and the next request estimate was `23,916`, exceeding the `300,000` cap. The CLI then reported `153,495` estimated tokens, `0` provider-reported tokens and `10` requests; the operation status readback reported `11/24` submissions. | No implementation unit started and no workspace change occurred. The one-submission difference between the displayed request count and durable submission count is retained as an accounting discrepancy; this record does not infer its cause. |
| Bounded budget increase | Using the existing audited operator command, the disposable operation cap was raised to `600,000` estimated tokens. The persisted limits remained 24 submissions and 1,800,000 ms active time. | The limit stayed finite. The operation was resumed explicitly; no unlimited token setting was used. |
| Provider resume | A first CLI invocation placed `--workspace` at the wrong command level and failed the workspace identity check before provider dispatch. The corrected invocation resumed the same operation against its recorded disposable workspace. | Research resumed. Request `92ac0dd5-203a-4357-bade-aff02bf44550` failed with `ECONNREFUSED` to `10.0.8.5:8443`. Nexus classified the failure as `network_error / NOT_EXECUTED`, handed it to the operation scheduler, and parked the researcher. No TLS handshake or HTTP request occurred. |
| Gateway check | SSH was used only for read-only status inspection. `curl --cacert <configured-private-CA> https://10.0.8.5:8443/v1/models` returned curl exit 7 and HTTP status `000`. Read-only systemd inspection showed `aihost-orchestrator-gateway.service` `ActiveState=activating`, `SubState=start-pre`, `Result=success`, `NRestarts=0`; the readiness helper had started at `14:52:30 UTC` and the service had no listener on port 8443. `aihost-vllm-worker1.service` was `active/running` with zero restarts. The readiness helper remained in `start-pre` at the subsequent check. No service restart or configuration change was performed. | The gateway process was not ready to accept connections. Worker health alone did not establish gateway readiness. The readiness delay's cause remains unknown. |
| Stop and durable state | The operator stopped the resume process after observing the gateway boundary. Final operation state: `CANCELLED`; 12 durable inference submissions; `313,942` estimated tokens reserved against the raised `600,000` cap; zero unknown outcomes; no pending submissions. The preserved pause reason still describes the earlier token-cap pause. | Disposable repository stayed clean at baseline `2a45a8e`. No diff, candidate identity, verifier receipt, reviewer receipt or accepted terminal state was produced. The pinned verifier and independent review units did not run. |

## Evidence separation

The following deterministic checks were run separately on work branch commit `b7809aa97f930d5bf95c97dbed8f8cad7d1153cc`; they do **not** qualify the local-provider operation above:

- `node --import tsx --test test/operation_reconcile_effect_sequence.test.ts`: 1/1 passed. The wrong sequence returned CLI status 2, retained sequence 4 and `outcome_unknown`, and wrote neither a reconciliation record nor a tool result.
- `node --import tsx --test test/operation_reconcile_effect.test.ts`: 1/1 passed.
- `npm run build`: exit 0.

The wrong-sequence regression is committed as `b7809aa97f930d5bf95c97dbed8f8cad7d1153cc`. It was written and self-reviewed outside the failed Nexus coding run; it is not that run's candidate diff. The task's independent review work unit did not execute.

## Reproduction and next action

1. Confirm `aihost-orchestrator-gateway.service` is `active/running` and port 8443 accepts TLS using the configured CA. Do not disable certificate checks or restart infrastructure just to pass this qualification.
2. The saved operation described above has since been reconciled to `PAUSED` with one unknown provider outcome and no pending request; do not treat it as a fresh task or automatically resume it. Any new qualification attempt needs a new disposable operation and the same finite limits unless an operator deliberately changes them.
3. Keep the pinned verifier unchanged. Record implementation, verifier, review, interruption and final-state evidence separately. This report's later section records the one-time safe reconciliation and its limits.

Until that run reaches a non-empty candidate, passes its independently selected verifier, obtains the required review receipt and settles durably, V132-05 remains `NOT_ESTABLISHED`.

## Follow-up after gateway readiness returned

After a later read-only check showed the gateway `active/running` with port 8443 listening, the same isolated operation was explicitly resumed with its existing finite limits (600,000 estimated tokens, 24 submissions, 1,800,000 ms active time). Research continued without producing a candidate diff. The operation reached 21 durable inference submissions and the 600,000-token reservation ceiling, then was cancelled by the operator. Final readback showed `CANCELLED`, `inferenceCalls=21`, `tokenReservations=600000`, `pendingInferenceCalls=[21]`, `inferenceOutcomeUnknowns=0`, and `activeElapsedMs=900457`. Its researcher subtask remained `in_progress`; the disposable repository was clean. No verifier or reviewer ran.

The cancellation left request 21 pending instead of recording an unknown outcome. Source inspection explains why the normal stale-driver recovery does not settle it: `staleDriver()` only handles `RUNNING` and `WAITING` records (`cli/src/core/driver_identity.ts`), while `pauseForStaleDriver()` is reached for an existing operation in `driveOperation()` (`cli/src/core/operation_runner.ts`). Before the fix below, a resume changed this `CANCELLED` record back to `RUNNING` and could start the researcher again without first settling request 21.

## Cancellation recovery regression and remediation

A regression test reproduced the defect: the first resume completed the unit instead of pausing, while the dispatched request remained unresolved. The implementation now makes the first resume of a `CANCELLED` operation with pending provider reservations a reconciliation-only step. It increments `inferenceOutcomeUnknowns`, clears and records the exact pending reservation IDs, preserves the inference submission and token reservation totals, clears the driver and active-time markers, durably saves `PAUSED`, and returns before any unit can run. A separate explicit resume can continue after this state is visible.

The built CLI was run once against this disposable saved operation using `NEXUS_STATE_DIR=/tmp/nexus-v132-local-e2e.GQz1n3/state`, the isolated temporary `HOME`, operation `goal-e24f9fbd-4f9d-439e-a8b3-38604cb0d66a`, and its recorded workspace. It returned `PAUSED`; readback showed `inferenceCalls=21`, `tokenReservations=600000`, `pendingInferenceCalls=[]`, and `inferenceOutcomeUnknowns=1`, with reservation 21 in the pause event. The researcher did not start and no provider request was sent. That persisted test operation was reconciled before the follow-up active-time-marker refinement, so its own record retains its prior `activeSinceMs`; the current code and deterministic test now clear that marker on reconciliation. No second resume was issued.

Verification on the implementation worktree: isolated-HOME `node --import tsx --test test/operation_entry_integrity.test.ts test/p10_operation_inference_budget.test.ts` passed 11/11, including the regression and existing stale-driver unknown-outcome cases; `npm run build` passed; `git diff --check` passed. XERJ `opencode` search returned no relevant cancellation/recovery analogue, so no peer design was adopted; its field report was submitted through the documented fallback (HTTP 200). This closes the reproduced cancelled-pending-request defect in the implementation candidate, but does not close V132-05 local-provider task qualification. The live operation still has no candidate diff, verifier result, or review receipt.

The gateway claim was released after the local process exited and no further inference was planned. No service restart or configuration change was made. This attempt remains `NOT_ESTABLISHED`: the real task produced no diff, independently selected verifier result, review receipt, or accepted terminal state. Do not interpret gateway listener readiness or successful deterministic tests as local-provider qualification.
