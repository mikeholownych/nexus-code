# Local-provider truncation-task attempt — 2026-12-05

**Result: NOT_ESTABLISHED.** This is a failed local-provider qualification attempt. It does not show the task completed, that the provider caused every incomplete response, or that Nexus is qualified for autonomous coding.

## Scope and setup

- Source baseline: `2b373ba458de66e33bc393c90064b5476d59c30b` (`codex/v132-durable-execution`).
- Workspace: disposable repository copy at `/var/tmp/nexus-v132-localqual.OCDQGL/repo`; its final `git status --short --branch` showed a clean detached checkout.
- Nexus was started through the built CLI REPL with isolated HOME and task state. The workspace was not a user checkout.
- The task asked Nexus to add local-fixture tests for provider-reported output truncation and run the focused verifier. No task changes or verifier/review receipts were produced.
- Operation ID: `goal-cbec3a9f-9d3d-4d2f-be02-2e03a17724b5`.
- Effective final operation limits read from its durable state: 20 inference calls, 360,000 estimated tokens, and 1,200,000 ms active time. The token cap was increased twice after the initial 60,000 and 180,000 estimates stopped admission; those changes and resume transitions remain in the task record.

## Observed outcome

At `2026-12-05T06:46:57Z`, the operator cancelled the operation after a provider request remained open without a response. Durable state reports:

- task `interrupted`; operation `CANCELLED`;
- 14 inference calls admitted, 3 outcomes unknown, and no pending calls;
- 319,840 estimated tokens reserved (a reservation estimate, not provider-reported consumption);
- 564,520 ms active time;
- researcher still in the read-only research phase; architect, implementation, verification, and review units did not run;
- no candidate diff, verifier result, review receipt, or acceptance.

The local gateway service `aihost-orchestrator-gateway.service` was active. Its configured worker `aihost-vllm-worker1.service` was failed with `Result=exit-code`, `ExecMainStatus=2`, `NRestarts=3`, and last exit timestamp `2026-12-05 06:45:32 UTC`. A read-only journal check showed vLLM rejecting the configured `--speculative-config` value `{method:qwen3_5_mtp,num_speculative_tokens:3}` because it could not parse it as JSON (`status=2/INVALIDARGUMENT`); after three restarts systemd stopped retrying. A TCP connection from the CLI to the gateway was established but had no recent data when inspected. This identifies a local inference worker configuration failure during the attempt. There is no request-correlated gateway trace proving that the worker failure caused all three unknown outcomes, so their individual cause remains unassigned.

## Reproduction and evidence commands

The CLI was launched from the disposable checkout's `cli/` directory:

```sh
node bin/nexus.js --repl \
  --workspace /var/tmp/nexus-v132-localqual.OCDQGL/repo \
  --mode auto --max-steps 10 --max-total-steps 40 \
  --max-tool-invocations 100 --max-turn-minutes 10 \
  --max-task-minutes 30 --stagnation-steps 5
```

The effective durable policy and terminal counters can be read without exposing configuration values:

```sh
node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1]));const o=d.operation;console.log(JSON.stringify({status:d.status,operation:o.status,updated:o.updatedAt,activeMs:o.activeElapsedMs,calls:o.inferenceCalls,unknown:o.inferenceOutcomeUnknowns,pending:o.pendingInferenceCalls,reservedEstimate:o.tokenReservations,policy:o.policy,events:o.events.map(e=>({type:e.type,at:e.at}))},null,2))' \
  /var/tmp/nexus-v132-localqual.OCDQGL/home2/.nexus/tasks/goal-cbec3a9f-9d3d-4d2f-be02-2e03a17724b5.json
```

Worker state was checked read-only:

```sh
ssh -o BatchMode=yes -o ConnectTimeout=4 10.0.8.5 \
  'systemctl show aihost-vllm-worker1.service -p ActiveState -p SubState -p Result -p ExecMainStatus -p ExecMainExitTimestamp -p NRestarts'
```

The worker error was confirmed from the service journal:

```sh
ssh -o BatchMode=yes -o ConnectTimeout=4 10.0.8.5 \
  'journalctl -u aihost-vllm-worker1.service -n 40 --no-pager -o cat'
```

## Interpretation and next action

Do not count this as a pass or retry the uncertain inference request. Restore the local inference worker through the normal host operations process, then start a fresh isolated qualification run with a predeclared token cap and a read-back of effective limits before dispatch. Keep this failed run in the evaluation denominator. Meanwhile, local-fixture adapter conformance can proceed independently of live inference; its results are not a substitute for the required local-provider coding task.
