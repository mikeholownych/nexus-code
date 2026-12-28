// Turns Harbor's trial records and the proxy's accounts into the comparison. Pure functions: no model, no network.
import fs from "node:fs";
import path from "node:path";

/** Above this share of broken trials in either arm, the pass rates describe the setup and not the agents. */
export const MAX_INVALID_SHARE = 0.05;
const COUNTERS = ["requests", "answered", "upstreamFailures", "upstreamRetries", "rejected", "interrupted", "waitedMs", "refusedForBudget", "inputTokens", "cachedInputTokens", "outputTokens", "costUsd", "estimatedRequests"];

export function mergeProxyStats(before = {}, after = {}) {
  const merged = structuredClone(before);
  for (const [trial, stats] of Object.entries(after)) {
    const into = (merged[trial] ??= { providers: {}, overwritten: {} });
    for (const key of COUNTERS) into[key] = (into[key] ?? 0) + stats[key];
    for (const map of ["providers", "overwritten"]) for (const [key, n] of Object.entries(stats[map])) into[map][key] = (into[map][key] ?? 0) + n;
  }
  return merged;
}

const seconds = (phase) => phase?.started_at && phase?.finished_at ? (Date.parse(phase.finished_at) - Date.parse(phase.started_at)) / 1_000 : null;

/** Waiting for the model server uses up the agent's time limit, so a long wait spoils a trial as much as a failure. */
const MAX_WAIT_MS = 60_000;
export const modelServerFailed = (model) => Boolean(model) && (model.interrupted > 0 || model.waitedMs > MAX_WAIT_MS);

/**
 * One trial, judged by the same rule for every agent. `scored` means the task's verifier gave a verdict on work done
 * with a reachable model. Anything else is `invalid`, with the reason: it counts as a failure in the headline and is
 * listed, so an agent cannot gain from trials that broke.
 */
export function trialRow(result, { agent, sample, proxy }) {
  const model = proxy[result.trial_name] ?? null;
  const reward = result.verifier_result?.rewards?.reward ?? null;
  const exception = result.exception_info?.exception_type ?? null;
  let invalid = null;
  if (model?.refusedForBudget) invalid = "spending cap reached";
  else if (result.exception_info && !result.agent_execution) invalid = result.agent_setup ? "agent could not be installed" : "environment did not start";
  else if (modelServerFailed(model)) invalid = "model server failed during the trial";
  else if (!model?.requests) invalid = "agent never called the model";
  else if (reward === null) invalid = "no verdict from the verifier";
  return {
    agent, sample,
    task: result.task_name.split("/").at(-1),
    taskChecksum: result.task_checksum,
    trial: result.trial_name,
    agentVersion: result.agent_info?.version ?? null,
    reward,
    passed: invalid === null && reward >= 1,
    invalid,
    exception,
    timedOut: exception === "AgentTimeoutError",
    agentSeconds: seconds(result.agent_execution),
    claim: result.agent_result?.metadata?.outcome ?? null,
    model,
  };
}

export function collectJob(jobDir, context) {
  if (!fs.existsSync(jobDir)) return [];
  return fs.readdirSync(jobDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(jobDir, entry.name, "result.json")))
    .map((entry) => trialRow(JSON.parse(fs.readFileSync(path.join(jobDir, entry.name, "result.json"), "utf8")), context))
    .sort((a, b) => a.task.localeCompare(b.task));
}

/** Deterministic, so the same results always give the same interval. */
function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 95 % interval for the mean of per-task values, resampling whole tasks. Repeats of one task are not independent
 * evidence, so an interval that treated every trial as separate would be too narrow.
 */
export function bootstrapMean(values, { resamples = 10_000, seed = 1 } = {}) {
  if (!values.length) return [null, null];
  const next = random(seed);
  const means = Array.from({ length: resamples }, () => {
    let sum = 0;
    for (let i = 0; i < values.length; i++) sum += values[Math.floor(next() * values.length)];
    return sum / values.length;
  }).sort((a, b) => a - b);
  return [means[Math.floor(resamples * 0.025)], means[Math.ceil(resamples * 0.975) - 1]];
}

const mean = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const median = (xs) => {
  const s = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
  return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null;
};
const sum = (rows, key) => rows.reduce((total, r) => total + (r.model?.[key] ?? 0), 0);

export function summarise(rows, { agents, expectedTrials, spentUsd, stopped = null, scripted = false, excluded = [], voided = [] }) {
  const [subject, rival] = agents;
  const tasks = [...new Set(rows.map((r) => r.task))].sort();
  const of = (agent, task) => rows.filter((r) => r.agent === agent && r.task === task);
  const perTask = tasks.map((task) => ({ task, ...Object.fromEntries(agents.map((a) => {
    const runs = of(a, task);
    return [a, { passed: runs.filter((r) => r.passed).length, runs: runs.length }];
  })) }));
  const arms = Object.fromEntries(agents.map((agent) => {
    const mine = rows.filter((r) => r.agent === agent);
    const passed = mine.filter((r) => r.passed).length;
    const rates = perTask.filter((t) => t[agent].runs).map((t) => t[agent].passed / t[agent].runs);
    return [agent, {
      versions: [...new Set(mine.map((r) => r.agentVersion))],
      trials: mine.length, passed, rate: mine.length ? passed / mine.length : null, ci95: bootstrapMean(rates),
      passRateBySample: [...new Set(mine.map((r) => r.sample))].sort((a, b) => a - b).map((s) => mean(mine.filter((r) => r.sample === s).map((r) => Number(r.passed)))),
      tasksWithMixedResults: perTask.filter((t) => t[agent].passed > 0 && t[agent].passed < t[agent].runs).length,
      timedOut: mine.filter((r) => r.timedOut).length,
      invalid: mine.filter((r) => r.invalid).map((r) => ({ task: r.task, sample: r.sample, reason: r.invalid, exception: r.exception })),
      rejected: mine.filter((r) => r.model?.rejected).map((r) => ({ task: r.task, sample: r.sample, requests: r.model.rejected, passed: r.passed })),
      voided: voided.filter((v) => v.agent === agent).length,
      costUsd: sum(mine, "costUsd"), inputTokens: sum(mine, "inputTokens"), cachedInputTokens: sum(mine, "cachedInputTokens"), outputTokens: sum(mine, "outputTokens"), requests: sum(mine, "requests"),
      costPerPassUsd: passed ? sum(mine, "costUsd") / passed : null,
      medianAgentSeconds: median(mine.map((r) => r.agentSeconds)),
      providers: Object.keys(Object.assign({}, ...mine.map((r) => r.model?.providers ?? {}))),
      ...(mine.some((r) => r.claim) ? { claimedVerified: mine.filter((r) => r.claim === "VERIFIED").length, falselyClaimedVerified: mine.filter((r) => r.claim === "VERIFIED" && !r.invalid && !r.passed).map((r) => ({ task: r.task, sample: r.sample })) } : {}),
    }];
  }));
  const complete = !stopped && agents.every((a) => arms[a].trials === expectedTrials);
  const paired = perTask.filter((t) => agents.every((a) => t[a].runs)).map((t) => t[subject].passed / t[subject].runs - t[rival].passed / t[rival].runs);
  const [low, high] = bootstrapMean(paired);
  let verdict = "too close to call";
  if (scripted) verdict = "scripted model: tests the harness, says nothing about the agents";
  else if (!complete) verdict = "incomplete: no comparison";
  else if (agents.some((a) => arms[a].invalid.length > MAX_INVALID_SHARE * arms[a].trials)) verdict = "too many invalid trials: no comparison";
  else if (low > 0) verdict = `${subject} ahead`;
  else if (high < 0) verdict = `${subject} behind`;
  return { subject, rival, scripted, complete, stopped, excluded, tasks: tasks.length, spentUsd, arms, difference: { mean: mean(paired), ci95: [low, high] }, verdict, perTask };
}

const pct = (x) => x === null ? "n/a" : `${(x * 100).toFixed(1)}%`;
const points = (x) => x === null ? "n/a" : `${x > 0 ? "+" : ""}${(x * 100).toFixed(1)}`;

export function renderMarkdown(s, config) {
  const { subject, rival, arms } = s;
  const row = (label, f) => `| ${label} | ${f(arms[subject])} | ${f(arms[rival])} |`;
  const against = s.perTask.filter((t) => t[subject].passed / t[subject].runs < t[rival].passed / t[rival].runs);
  const forIt = s.perTask.filter((t) => t[subject].passed / t[subject].runs > t[rival].passed / t[rival].runs);
  const list = (ts) => ts.length ? ts.map((t) => `- ${t.task}: ${subject} ${t[subject].passed}/${t[subject].runs}, ${rival} ${t[rival].passed}/${t[rival].runs}`).join("\n") : "- none";
  const invalid = [subject, rival].flatMap((a) => arms[a].invalid.map((i) => `- ${a}, ${i.task}, sample ${i.sample}: ${i.reason}${i.exception ? ` (${i.exception})` : ""}`));
  const rejected = [subject, rival].flatMap((a) => arms[a].rejected.map((r) => `- ${a}, ${r.task}, sample ${r.sample}: ${r.requests} refused, ${r.passed ? "passed" : "failed"}`));
  const falseClaims = arms[subject].falselyClaimedVerified;
  return `# ${config.name}

**${subject} against ${rival}: ${s.verdict}.**

Model ${s.scripted ? "scripted stand-in" : config.model.id}, ${s.tasks} tasks${s.stopped ? `, stopped early (${s.stopped})` : ""}. Difference in pass rate (${subject} minus ${rival}): ${points(s.difference.mean)} points, 95% interval ${points(s.difference.ci95[0])} to ${points(s.difference.ci95[1])}.

| | ${subject} | ${rival} |
|---|---|---|
${row("Version", (a) => a.versions.join(", "))}
${row("Passed", (a) => `${a.passed}/${a.trials} (${pct(a.rate)})`)}
${row("95% interval, by task", (a) => `${pct(a.ci95[0])} to ${pct(a.ci95[1])}`)}
${row("Pass rate in each sample", (a) => a.passRateBySample.map(pct).join(", "))}
${row("Tasks that both passed and failed", (a) => a.tasksWithMixedResults)}
${row("Hit the task time limit", (a) => a.timedOut)}
${row("Invalid trials (counted as failures)", (a) => a.invalid.length)}
${row("Trials voided and repeated because the model server failed", (a) => a.voided)}
${row("Trials where the model server refused a request", (a) => a.rejected.length)}
${row("Model cost", (a) => `$${a.costUsd.toFixed(2)}`)}
${row("Cost per pass", (a) => a.costPerPassUsd === null ? "n/a" : `$${a.costPerPassUsd.toFixed(3)}`)}
${row("Input tokens (cached)", (a) => `${a.inputTokens} (${a.cachedInputTokens})`)}
${row("Output tokens", (a) => a.outputTokens)}
${row("Median agent time", (a) => a.medianAgentSeconds === null ? "n/a" : `${Math.round(a.medianAgentSeconds)} s`)}
${row("Served by", (a) => a.providers.join(", ") || "not reported")}

## Tasks where ${subject} did worse

${list(against)}

## Tasks where ${subject} did better

${list(forIt)}

## Invalid trials

${invalid.length ? invalid.join("\n") : "- none"}
${rejected.length ? `\n## Trials where the model server refused a request (counted as scored)\n\n${rejected.join("\n")}\n` : ""}${s.excluded.length ? `\n## Left out before the run, because the task's own solution fails on this machine\n\n${s.excluded.map((t) => `- ${t}`).join("\n")}\n` : ""}${falseClaims ? `
## ${subject} said VERIFIED but the task's verifier disagreed

${falseClaims.length ? falseClaims.map((f) => `- ${f.task}, sample ${f.sample}`).join("\n") : `- none (${arms[subject].claimedVerified} VERIFIED claims)`}
` : ""}`;
}
