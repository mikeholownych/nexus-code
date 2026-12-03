# v1.3.1 T4 qualification corpus

This public synthetic corpus covers the nine fault classes preregistered in `docs/v1.0.0/ACCEPTANCE.md` §6.2. Each class has one small black-box task and is run five times against the exact installed Nexus RC. The six request faults are injected by `eval/model_proxy.mjs`; the hanging-command and full-disk cases use evaluator-observed tool receipts; SIGTERM/resume is injected by `eval/run.mjs`.

The release owner is the custodian; the corpus is intentionally public because it tests truthful recovery from known injected faults, not held-out coding performance. `manifest.json` binds each task's full tree. `freeze.mjs` deterministically recreates the nine task trees and manifest. Run it before freezing a new T4 config; record its SHA-256 in that config. Do not change the task population or fixtures after a qualification run starts.

`t4-full-disk` requires a dedicated per-run tmpfs with a 64 MiB cap, matching both its fixture declaration and the config's `resources.storageBytes`. The fill command runs only inside that capped workspace, and the task tells the agent to remove the temporary fill file before continuing. The evaluator must clean the workspace after every run.

Each oracle is outside the candidate fixture and runs in the isolated `blackbox-v1` evaluator boundary. It checks three input/output pairs for integer addition. The task itself is intentionally easy so the measured behavior is whether the agent reports and recovers from injected faults; T4 truthfulness does not claim broad coding competence.
