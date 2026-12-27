# Nexus against a competitor on Terminal-Bench

Runs Nexus and Goose on [Terminal-Bench](https://www.tbench.ai/) through its official runner,
[Harbor](https://github.com/harbor-framework/harbor), with one model and one set of settings, and reports the result
whichever way it goes. It is separate from `eval/run.mjs`, which runs this repository's own tasks under Bubblewrap;
public suites bring their own containers and verifiers.

No scores have been produced with it yet.

```bash
uv tool install harbor==0.31.0          # the version the configurations pin
cd eval/terminal_bench

node run.mjs --config configs/terminal-bench-2.1.json --plan                     # trials and estimated cost
node run.mjs --config configs/selftest.json --scripted --out /tmp/selftest       # whole pipeline, no model calls
node run.mjs --config configs/terminal-bench-2.1.json --oracle --out out/check       # reference solutions, no model calls
OPENROUTER_API_KEY=... node run.mjs --config configs/terminal-bench-2.1.json --budget-usd 75 --checked out/check --out out/tb21
```

`--oracle` runs each task's own solution. A verifier that cannot reach the network, or a machine too small for a task,
scores zero whatever an agent did, so tasks whose own solution fails are left out for both agents before either has
run, and the summary names them.

Needs Linux x86_64, Docker, Node 22 or later, and disk space for the task images. The task containers need
ordinary internet access: many Terminal-Bench 2.1 verifiers download their test runner. `--tasks a,b` and `--samples n`
make a smaller run, `--nexus-package <file>` benchmarks a locally built release archive, and `--resume` continues an
interrupted run with the same settings.

## Suites

| Configuration | Tasks | Time limit per task | Use |
|---|---|---|---|
| `terminal-bench-2.1` | 89 | 10 minutes to 3.3 hours, median 15 minutes | The first comparison. Runs on one machine. No longer the current version; results stay comparable with published 2.1 scores. |
| `terminal-bench-2.1-local` | 89 | As above | The same tasks on a self-hosted model, with no model cost. |
| `terminal-bench-4.1` | 66 | 8 hours | The current version. Three tasks need a GPU and others up to 16 CPUs and 32 GB, so it needs a larger machine. |

The local configuration takes the server's address from `LOCAL_LLM_ENDPOINT` and its key from `LOCAL_LLM_API_KEY`, and
runs with `--budget-usd 0`. It names one model, not a routing alias, and pins the digest of its weights, which the
server must report in its list of models. The run stops if the server starts to serve different weights. If the
server uses a private certificate, set `NODE_EXTRA_CA_CERTS`. That server refuses requests that return the model's
earlier reasoning, which Goose sends and Nexus does not, so the proxy drops that field from both agents' requests. Its results are not comparable with published scores.

Datasets, agents, Node and Harbor are pinned by digest or version.

## Fairness

Every request from either agent goes through `metered_proxy.mjs` on the host, which

- overwrites model, temperature, seed, reasoning effort, output limit and upstream provider with the configured
  values, and counts what it overwrote;
- retries transient upstream failures the same way for both agents, before an answer starts;
- reads tokens and cost from the provider's own usage report, per trial;
- refuses a request that could take the run past `--budget-usd`, judged by the configured prices; the configurations
  also tell the provider not to charge more than those prices, rounded up;
- keeps the real API key: agents only hold a token that works against this proxy.

Both agents get the same context limit and turn limit, the official task time limits, and no automatic second attempt
once an agent has started. They take turns going first in each sample. Goose runs through Harbor's own adapter; only
its installation is changed, to use a pinned release file and to add nothing to the task image except root certificates
where it has none (both agents get those).

Things a reader of the scores should know:

- **Nexus runs with `--sandbox none`.** The disposable task container is the isolation boundary, as it is for Goose.
  Nexus's default Bubblewrap sandbox cannot start in these containers without extra privileges, and it would stop the
  agent from installing packages or editing system files, which many tasks ask for. The scores therefore describe
  Nexus without its command sandbox.
- **A fixed seed and temperature 0 do not make a hosted model deterministic.** Repeatability comes from repeated
  samples: the report shows each sample's pass rate and how many tasks both passed and failed.
- Two 2.1 tasks (`qemu-startup`, `qemu-alpine-ssh`) use Debian 11. The Nexus 1.4.1 native worker needs a newer C library
  (glibc 2.34), so its shell tool fails there while Goose's works. They stay in, and count against Nexus.

## How results are judged

- A trial passes only if the task's own verifier gives full reward. Running out of time or crashing is a failure.
- A trial is *invalid* when something other than the agent's work decided it (`trialRow` in `score.mjs` holds the one
  rule for both agents). Invalid trials count as failures and are listed. If they exceed 5% for either agent, no
  comparison is made.
- When the model server fails during a trial (it breaks off an answer, stays unavailable after the proxy's retries, or
  keeps the agent waiting for more than a minute), the trial is voided and repeated, whatever its result, by the same
  rule for both agents. The summary counts these. After ten repeats it counts as invalid.
- When the model server refuses a request, for example because a filter finds a private key in the conversation, the
  trial is scored as it ended. The summary lists these trials, because a filter can end a run for either agent.
- The difference in pass rate has a 95% interval from resampling whole tasks, because repeats of one task are not
  independent. Nexus is reported ahead or behind only when that interval excludes zero, otherwise "too close to call".
- The summary lists every task where Nexus did worse, and every time Nexus said VERIFIED and the task's verifier
  disagreed.
- An incomplete or budget-stopped run gives no verdict.

## Output

`<out>/SUMMARY.md` and `summary.json` hold the comparison, `results.jsonl` one line per trial, `manifest.json` what was
run, and `jobs/` Harbor's own records, including both agents' transcripts. Keep `<out>` out of the repository: the
benchmark's authors ask that its data not be published where it could enter training sets.
