# Execution limits in v1.4.2

For CLI and TOML examples see [Compaction and continuity](COMPACTION_AND_CONTINUITY.md).
Execution continues while useful work remains. Ctrl+C requests cancellation. A stall,
a blocked approval, an uncertain side effect or a failed prerequisite can still return
control to the operator. None of these paths supplies evidence of successful completion.

## Runtime audit and implementation index

Paths in the table are relative to `cli/src/`. The line references identify the main entry points.

| Area | Implementation | Behavior |
| --- | --- | --- |
| Configuration | `types.ts:206,259`, `config.ts:900–946`, `index.ts`, `sidecar.ts`, `doctor.ts` | An absent limit is unlimited. Use the operator's `~/.config/nexus/nexus.toml` and CLI overrides. The CLI package manifest and lockfile pin `smol-toml`. The 30-step segment is a checkpoint. Explicit single-segment mode still stops at its boundary. |
| Turn and resume | `core/run_turn.ts:48–91,235–278,425–435`, `core/execution_tracking.ts:549–614,950–1002`, `core/app.ts`, `core/turn.ts`, `evidence.ts` | Skip timers for absent limits. Retain usage and suppress missing maxima. Compare normalized failure digests and workspace identities across consecutive attempts. Fresh observations, changed candidates and steering are evidence of progress. |
| Delegation and review | `agent.ts:5561–5586,5744–5746`, `core/delegation_contract.ts:57`, `core/spine_handlers.ts:744–766`, `core/engineering_review.ts:1295` | Share parent accounting and interrupt signals. Remove fixed helper and reviewer execution ceilings. Retain authority, concurrency, depth and read-only reviewer controls. |
| Goals and teams | `goal_command.ts:53–80`, `goal.ts`, `team.ts`, `core/operation.ts:303`, `core/operation_runner.ts:267–365,531–576`, `core/scheduler.ts` | The full goal uses the team graph. When set, the turn limit also restricts total work unit starts, including parallel admissions. Identical repeated failures prompt a decision. Approval and verification gates remain authoritative. |
| Persistence and status | `core/operation_schema.ts`, `core/operation_budget.ts`, `core/operation_budget_constants.ts`, `operation_cli.ts`, `operation_view.ts` | An override's maximum accepted value does not bound the recorded count. Only recorded active intervals consume execution time. Operation views show unlimited when a ceiling is absent. |
| Autonomous loop | `loop.ts:254–280,328–356,486–558`, `loop_command.ts`, `core/state_schema.ts` | Optional iteration count and duration. Compare Git content before and after iterations, including untracked files. Stop on unchanged or cycling candidates without progress. Preserve active allowance on resume. |
| Detached work | `background_cli.ts`, `core/runner_store.ts:54–64`, `core/job_runner.ts`, `core/job_worker.ts`, `core/job_receipt.ts`, `schedule_cli.ts`, `core/schedule_engine.ts`, `core/schedule_store.ts`, `core/trigger_spec.ts:200`, `core/trigger_run.ts` | No default job deadline, step or dispatch ceiling. A requested absolute job timeout includes queue time. Runner crash recovery and trigger admission rates remain separate. See [Runner](RUNNER.md), [Schedules](SCHEDULES.md) and [Triggers](TRIGGERS.md). |
| Terminal and machine output | `sidecar.ts:874–883`, `run_contract.ts`, `core/turn.ts`, `evidence.ts` | The existing Rust renderer at `core/src/bin/nexus_tui/live_view.rs:374–386` shows the current step and omits countdowns when maxima are absent. A time-budget stop banner requires actual expiry. The signed verification record has no execution ceiling to update. |

## Upgrade notes

- Job, runner file, schedule, job receipt, job status and run-result JSON use version 2. Run input remains version 1. Durable operations use version 26, loops use version 2 and operation views use version 5. See the [schema ledgers](protocol/README.md) and the [operation view schema](v1.1.0/operation-view.schema.json). The version 4 view schema is kept unchanged as [operation-view-v4.schema.json](v1.1.0/operation-view-v4.schema.json) for consumers that have not moved; `limitMs` and `remainingMs` are optional in version 5.
- Readers accept legacy job and schedule files. Numeric limits already persisted with an operation or job remain in force. Older records do not reliably distinguish operator-selected limits from historical defaults. Inspect saved policy before resuming. A crash may lose the active interval since the last checkpoint. Recovery never treats time away as work.
- The sidecar wire version remains 1. A nested turn result may omit `steps.max`. External readers that assumed this field was mandatory need to accept absent maxima. A detached client disconnect does not cancel the job.
- Provider request, shell, verifier and process cleanup timeouts still bound their own operations. Context capacity, output length, validation gates, retry safety and explicitly budgeted evaluation workloads retain their own rules.

## Regression coverage

The following files are in `cli/test/` and use the suffix `.test.ts`.

| Coverage | Files |
| --- | --- |
| Defaults, configuration, active time and continuation | `unbounded_execution`, `config`, `compaction_continuity`, `objective_continuation`, `p10_task_elapsed_budget`, `p10_inference_submission_budget` |
| Operations, teams, loop status and resume | `p10_operation_active_budget`, `p10_operation_inference_budget`, `operation_view`, `operation_origin`, `operation_semantic_conflict`, `team_convergence`, `loop_lifecycle` |
| JSON, detached worker, schedule and triggers | `run_json_contract`, `job_receipt_schema`, `runner_kill_cli`, `runner_store`, `schedule_schema`, `schedule_store`, `trigger_spec` |
