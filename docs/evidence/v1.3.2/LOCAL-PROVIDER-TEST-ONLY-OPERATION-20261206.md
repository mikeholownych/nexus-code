# Local-Provider Test-Only Operation Record (2026-12-06)

**Outcome: `NOT_ESTABLISHED` for V132-05.** This records a bounded local-provider operation that authored focused regression tests but did not reach Nexus integration, independent review, or an accepted terminal state. It is separate from the completed Attempt 7 qualification cell in [`LOCAL-PROVIDER-QUALIFICATION-E2E-20261206.md`](LOCAL-PROVIDER-QUALIFICATION-E2E-20261206.md) and does not change that campaign's numerator or denominator.

## Run identity

- **Operation:** `v132-05-three-review-20261206`.
- **Repository revision:** `release/v1.3.2` at `8c9576110f1881e5e5e1ab939d94ff3d40d89bd8`.
- **Execution:** Nexus CLI in an isolated worktree and temporary HOME/state directory, using the configured local inference gateway and `engineering/auto`. Provider credentials and private configuration are not included here.
- **Task:** Add standard-library-only tests for paginated GitHub label reads in `scripts/test-configure-github-community.py`; no live GitHub requests were allowed.
- **Effective persisted operation policy:** 24 inference calls, 900,000 token reservations, 1,500,000 ms active time, 30 tool invocations per unit, and one concurrent unit.

## Observed execution and result

Two preflight attempts were rejected before inference: the generic operation entry point did not accept a typed verification manifest, and it did not accept a test file as a product deliverable. The submitted run then used the exact operator verifier `python3 -m unittest scripts/test-configure-github-community.py` and omitted the deliverable-file binding.

The tester unit added two cases (43 lines) in its isolated unit worktree:

1. A full first page of 100 labels must cause a second-page read before any mutation.
2. Five malformed second-page shapes must fail without any non-GET request.

The focused verifier passed: `python3 -m unittest scripts/test-configure-github-community.py -v` reported **7 tests, OK** (exit 0). It used the existing mocked API helper; no GitHub or other network API was called by the test.

The operation did not accept this result as completion. Its broad test auto-detection also started unrelated repository suites and reported CLI/security-gate failures in the disposable task environment. The configured `make test FILTER=...` form is unsupported here: the repository has no `FILTER` hook, so it expands to the broad Makefile suite. Those failures do not negate the separately passing focused Python command, and this record does not claim the broad suite passed or attribute every broad-suite failure to the code change.

Durable operation readback at stop:

| Field | Recorded value |
|---|---:|
| Status | `PAUSED` |
| Inference submissions | 24 / 24 |
| Token reservations | 665,345 (reservation accounting; not provider-reported usage) |
| Active time | 935,755 / 1,500,000 ms |
| Pending inference calls | 0 |
| Unknown inference outcomes | 0 |
| Unit status | `RUNNABLE`, one run |

The operation's `task_completed` call was rejected because operator-acceptance requirements M3 (scope/no-network constraint) and M4 (verifier result) remained open. The operation then paused when its submission budget was exhausted; no further provider request was sent. The evidence does not establish a completed candidate integration, independent reviewer result, or Nexus acceptance receipt.

## Independent follow-through outside the operation

After the Nexus operation stopped, the same two tests were independently reviewed and applied to a separate branch. The base test-file SHA-256 was `7c4588a330a2e29179db604a1cab38d4ddcaed63b1f098104de76b4e3e09ddfc`; the merged file SHA-256 is `0596810586b8102d0a49e6d4ce2dda3bd878ddfedb451e30ef45df76ae1e81de`. PR [#1175](https://github.com/mikeholownych/nexus-code/pull/1175) changed only `scripts/test-configure-github-community.py`, passed the Node 22/24 test shards, Linux packaging, CodeQL, and required gate checks at head `5d824bb4aa6ed9491fb7df20f1f6b429e8a8ec72`, then merged to `release/v1.3.2` as `2e6b118a3659f0dea9a6d5f203163b6d7a7ccabd`.

That manual follow-through landed useful regression coverage. It is not evidence that the paused Nexus operation integrated or accepted its own change. PR checks passed at the exact PR head. Post-merge CI run `47674712172` and CodeQL run `47674712210` both passed on release merge commit `2e6b118a3659f0dea9a6d5f203163b6d7a7ccabd` before this evidence update.

## Reproduction

On the recorded revision, in a disposable checkout with isolated HOME/state and a configured local provider, run the bounded operation with the task specification and pinned verifier, then independently run:

```sh
python3 -m unittest scripts/test-configure-github-community.py -v
```

The focused test command uses Python's standard-library `unittest`; no network setup is needed to reproduce it. Reproducing the original model operation also requires the local inference gateway, credentials, CA configuration, and a fresh durable operation record, which are intentionally not included in this repository artifact.

## Interpretation

This outcome shows that the configured operation stopped at its submission bound without pending or unknown inference outcomes. It also shows that Nexus's task-completion gate required operator acceptance after the focused verifier passed, and that the broad verifier auto-detection did not honor the task's focused command. V132-05 remains open until a real local-provider coding operation reaches integration, independently executed verification, reviewer disposition, durable recovery where required, and an accepted terminal state.
