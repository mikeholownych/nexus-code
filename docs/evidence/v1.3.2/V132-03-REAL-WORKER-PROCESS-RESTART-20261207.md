# V132-03: real Rust worker recovery across CLI process restart

Date: 2026-12-07

Merged PR: #1201 (`99dc4e52070a5e83bdf6a106dce9105e96d28534`, merged at `948d74380`)

Test: `cli/test/p10_real_worker_process_restart.test.ts`

## Question

When a real `harness-core` Rust worker executes a mutating `write_file` call and its RPC acknowledgement is withheld while the CLI process itself is killed (`SIGKILL`) and restarted in a fresh process, does Nexus restore the unresolved unknown outcome, prevent automatic replay, and allow a single exact retry only after explicit operator confirmation?

## Evidence

- Verified passing on `origin/release/v1.3.2` exact head `b9fc813bdd342c3562bac8cf6bca52de16e05aeb` in CI run `47941512465` (`2026-12-07T23:22:59Z`; `test-matrix (22)`, `test-matrix (24)`, `linux-x86_64`, all 8 CLI shards green).

## Scope limits

Covers same-host process restart across the real Rust worker boundary for local workspace mutations; does not claim host/power-loss durability or remote-service-sourced reconciliation.
