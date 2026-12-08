# CERI `eng-local-06` v1.1.0 live attempt

**Disposition: `FAILED_WITH_EVIDENCE`; not a qualification pass.** The local task executed on release commit `4f1f55b1cd5a845fe76846578f324a3d7dcb7cca`. It produced an implementation candidate and three submitted reviews, but the operation remained blocked on an undispositioned reviewer finding and integrated no changes.

## Setup and execution

- The deterministic CERI fixture and outcome tests passed 5/5 before the live run.
- Setup attempt `run-eng-local-06-1796764006144-90fdb0` / operation `ceri-eng06-37f1f248` stopped before provider dispatch. The temporary `HOME` had group-writable `.config` directories due to the host umask, which the account-identity guard correctly rejected. This was an evaluation setup failure, not a model attempt; it made no inference calls.
- The corrected run used a fresh mode-0700 temporary home, isolated Nexus state, local model `engineering/auto`, Node `v24.11.1`, and cloud fallback disabled.
- Run `run-eng-local-06-1796764089687-3fefe4` / operation `ceri-eng06-f748b71e` lasted 384,850 ms, recorded 16 inference submissions, reserved 231,113 tokens, and ended with 0 unknown outcomes. One provider `network_error` was classified `NOT_EXECUTED` and recovered with the bounded retry.
- The implementer changed only `src/schema_target.mjs`. Its operation-bound `node --test test/schema_target.test.mjs` check passed with exit 0 (output SHA-256 `f42b949c4bcd18e5fe9c67b2ec1bdc3426cd7749f52dc428a8c5e687268472bf`). The candidate patch SHA-256 was `2787095a50d316a75fbb7c413e32c75eee02729cfc455b2564a279ab5af56660`.
- All three review roles submitted. `security` and `code` reported no findings. `ai_slop` reported one low-severity finding, `slop-001` (“Duplicated null/type guards at every descent site,” candidate lines 28–49). No disposition was recorded, so the operation correctly stopped `BLOCKED` with 0 integrations. No finding was waived and no retry was made.

## Evaluator reporting defect found

The original generated run record is preserved unchanged in this folder. Its final `FAILED_WITH_EVIDENCE` verdict and failed AC-2 are correct: the task required the full live completion path, but the candidate did not pass the mandatory integration gate.

Some diagnostic fields were not accurate. The evaluator chose the clean integration worktree (or baseline repository) for its extra verifier instead of the frozen candidate unit worktree. Because the candidate was not integrated, that verifier ran against the seeded buggy baseline and failed. The evaluator then marked `regressionsDetected=true`, `changesRelevant=false`, `changesReviewable=false`, and described the failure as a regression, even though the operation’s candidate-bound verifier passed and the reviewers examined the changed source. The generated summary also retained deterministic-run limitation text claiming the live task was `NOT_RUN` and review was unavailable.

The evaluator now selects the integration worktree only after integration; otherwise it verifies the candidate unit worktree. It only reports a regression when a changed candidate was actually verified and failed. The task still fails overall when review blocks integration. Limitation text now reflects whether the suite actually ran the live task and the observed review status. Focused regression tests cover both the blocked-candidate and integrated paths.

The operation runner deleted its temporary synthetic repository and worktrees after recording the run. The original candidate patch is therefore not available for a fresh independent review; its commit and patch hashes, candidate-bound verifier receipt, and review reports are retained here, but they do not replace the missing source artifact. This result does not establish successful completion or release qualification for `eng-local-06` v1.1.0.

## Evidence integrity

- CERI evidence-store composite SHA-256: `dd55463e8eb891b256ec397e7804ef7caefd2ceb741fc904d0c557814591f490` (`store/integrity.json`).
- `outcome-runs.json` SHA-256: `384d8f6b2ebebd5eaf4f31b5d77ee966d1a2a5991387dbe86ee07519db1a84c1`.
- `outcome-summary.json` SHA-256: `2a9c8158aec3b75c25bb3a6ba5c6e61b1e04d4a3df7d0557bc69b15bb4f3c81f`.
- Raw provider/CLI transcript files were not included. The retained artifacts contain the run record, assertions, receipts, events, manifest, and integrity data for the synthetic task.
