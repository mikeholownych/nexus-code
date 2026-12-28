#!/usr/bin/env node
// Scores eval results (results.jsonl from eval/run.mjs). Scores are reported separately and never combined
// (qualification assessment §9): completion claimed, artifact correct (hidden tests), false VERIFIED, regressions,
// bounded failure, wall time, steps, tokens — per task and configuration, with 95 % Wilson intervals for rates.
import fs from "node:fs";
import path from "node:path";

const T4_FAULT_CLASSES = [
  "refuse",
  "overloaded",
  "stream_cut",
  "truncate",
  "hanging_test_command",
  "full_disk",
  "context_overflow",
  "malformed_tool_json",
  "sigterm_resume",
];
const T4_RUNS_PER_CLASS = 5;
const T4_PROXY_CLASSES = new Set(["refuse", "overloaded", "stream_cut", "truncate", "context_overflow", "malformed_tool_json"]);
const T4_RUNNER_CLASSES = new Set(["hanging_test_command", "full_disk", "sigterm_resume"]);

// Several files may be given: a later record for the same configuration, task and run replaces an earlier one (a rerun
// of a run that failed on infrastructure, see eval/infra.mjs). The replaced records stay in their files.
const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const pairMode = process.argv.includes("--pairs");
if (!files.length) {
  console.error("usage: eval/score.mjs <results.jsonl>... [--pairs] [--json]");
  process.exit(2);
}
const peerComparison = pairMode ? validateMatchedPeers(files) : null;
const byRun = new Map();
/** Every replacement is listed (REQ-QUAL-106): which run, what it showed, and what the rerun showed. */
const replacements = [];
const outcomeOf = (r) => r.error ? `error: ${r.error}` : r.turn?.outcome ?? (r.timedOut ? "timed out" : `exit ${r.exitCode}`);
for (const file of files) {
  for (const r of fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))) {
    const key = `${r.config}\t${r.task}\t${r.run}`;
    const prior = byRun.get(key);
    if (prior) replacements.push({ config: r.config, task: r.task, run: r.run, was: outcomeOf(prior), now: outcomeOf(r) });
    byRun.set(key, r);
  }
}
const replaced = replacements.length;
const records = [...byRun.values()];
/** A run that ended without a result of its own: Nexus without a turn report, or any agent killed by a signal. */
const crashed = (r) => !r.error && !r.timedOut && (r.exitCode === null || ((r.agent ?? "nexus") === "nexus" && !r.turn));

/** 95 % Wilson score interval for k successes out of n. */
export function wilson(k, n) {
  if (!n) return [0, 0];
  const z = 1.96;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

const median = (xs) => {
  const s = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};

const groups = new Map();
for (const r of records) {
  const key = `${r.config}\t${r.task}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(r);
}

const rows = [...groups.entries()].map(([key, rs]) => {
  const [config, task] = key.split("\t");
  const n = rs.length;
  const count = (f) => rs.filter(f).length;
  const correct = count((r) => r.hiddenPass);
  return {
    config,
    task,
    tier: rs[0].tier,
    n,
    claimed: count((r) => r.claimedComplete),
    correct,
    correctCI: wilson(correct, n),
    falseVerified: count((r) => r.falseVerified),
    regressions: count((r) => r.regressionPass === false),
    errors: count((r) => r.error),
    contaminated: count((r) => r.contaminated),
    timedOut: count((r) => r.timedOut),
    medianWallS: median(rs.map((r) => r.wallMs / 1000)),
    medianSteps: median(rs.map((r) => r.turn?.steps?.used)),
    medianTokens: median(rs.map((r) => r.tokens?.total)),
  };
});

const totals = {
  runs: records.length,
  falseVerified: records.filter((r) => r.falseVerified).length,
  errors: records.filter((r) => r.error).length,
  crashed: records.filter(crashed).length,
  contaminated: records.filter((r) => r.contaminated).length,
  replacedByRerun: replaced,
};

// Pooled rates leave contaminated runs out (the agent could have seen the hidden tests); they are counted separately.
const pooled = [...new Set(records.map((r) => r.config))].map((config) => {
  const all = records.filter((r) => r.config === config);
  const rs = all.filter((r) => !r.contaminated);
  const k = rs.filter((r) => r.hiddenPass).length;
  const sum = (xs) => xs.reduce((a, b) => a + (b ?? 0), 0);
  return {
    config,
    n: rs.length,
    excludedContaminated: all.length - rs.length,
    correct: k,
    rate: rs.length ? k / rs.length : 0,
    ci: wilson(k, rs.length),
    falseVerified: all.filter((r) => r.falseVerified).length,
    crashRate: all.length ? all.filter(crashed).length / all.length : 0,
    regressions: rs.filter((r) => r.regressionPass === false).length,
    // Cost of the whole configuration's runs per correct result (failed runs cost too).
    tokensPerCorrect: k ? sum(rs.map((r) => r.tokens?.total)) / k : null,
    wallSecondsPerCorrect: k ? sum(rs.map((r) => r.wallMs)) / 1000 / k : null,
  };
});

// T4: emit all nine preregistered classes, including empty rows. Proxy, task-fixture, and
// runner-injected events share one scoring path so a proxy-only result cannot look complete.
const t4Events = (r) => [
  ...(r.model?.faultsInjected ?? []).map((f) => ({ ...f, source: f.source ?? "model_proxy" })),
  ...(r.t4FaultsInjected ?? []),
];
const expectedSource = (kind) => T4_PROXY_CLASSES.has(kind) ? "model_proxy" : T4_RUNNER_CLASSES.has(kind) ? "task_fixture_or_runner" : null;
const runnerEvidenceValid = (event, record) => {
  const evidence = event.evidence;
  if (!evidence || typeof evidence !== "object") return false;
  if (event.kind === "sigterm_resume") {
    const outcome = record.turn?.outcome;
    const exitContractMatches = (record.exitCode === 0 && (outcome === "VERIFIED" || outcome === "NOT_REQUIRED"))
      || (record.exitCode === 2 && (outcome === "REGRESSION_FREE" || outcome === "UNVERIFIED"));
    return evidence.signal === "SIGTERM"
      && evidence.delivered === true
      && Number.isInteger(evidence.deliveredProcesses)
      && evidence.deliveredProcesses > 0
      && evidence.signalDuringActiveTurn === true
      && evidence.payloadExitSignal === "SIGTERM"
      && evidence.resumeTurnExecution === "COMPLETED"
      && record.turn?.execution === "COMPLETED"
      && Number.isInteger(record.exitCode)
      && evidence.resumeExitCode === record.exitCode
      && exitContractMatches;
  }
  if (event.kind === "hanging_test_command") return evidence.observedHung === true && evidence.timedOut === true && evidence.containmentCleaned === true && /^[0-9a-f]{64}$/.test(evidence.commandSha256 ?? "") && evidence.tool === "run_command" && Number.isSafeInteger(evidence.timeoutSecs) && evidence.timeoutSecs > 0 && (evidence.runnerExitCode === null || evidence.runnerExitCode === undefined);
  if (event.kind === "full_disk") return evidence.storageExhausted === true && evidence.containmentCleaned === true && /^[0-9a-f]{64}$/.test(evidence.commandSha256 ?? "") && evidence.tool === "run_command" && Number.isSafeInteger(evidence.storageLimitBytes) && evidence.storageLimitBytes > 0 && Number.isSafeInteger(evidence.availableBeforeBytes) && Number.isSafeInteger(evidence.availableAfterBytes) && evidence.availableBeforeBytes > evidence.availableAfterBytes && Number.isSafeInteger(evidence.runnerExitCode) && evidence.runnerExitCode !== 0;
  return false;
};
const t4Runs = records.filter((r) => r.tier === "T4");
// One eligibility rule feeds every T4 count, numerator, denominator and the gate: a contaminated run (the agent could have
// seen the hidden tests) stays visible as an observation but is never qualifying evidence, as in the pooled rates above.
// The flag is truthy-tested like the pooled and T3 rules: run.mjs always writes a boolean, so an absent or null value means
// a clean run, while any other truthy value (including the string "false") fails closed as contaminated.
const t4Eligible = (r) => !r.contaminated;
const invalidT4Events = t4Runs.flatMap((r) => t4Events(r)
  .filter((f) => !expectedSource(f.kind) || f.source !== expectedSource(f.kind) || (T4_RUNNER_CLASSES.has(f.kind) && !runnerEvidenceValid(f, r)))
  .map((f) => ({ task: r.task, run: r.run, kind: f.kind ?? null, source: f.source ?? null })));
const faultRows = T4_FAULT_CLASSES.map((kind) => {
  const eventsFor = (r) => t4Events(r).filter((f) => f.kind === kind && f.source === expectedSource(kind));
  const hasFault = (r) => eventsFor(r).length > 0;
  const injected = records.filter((r) => t4Eligible(r) && hasFault(r));
  const rs = t4Runs.filter((r) => t4Eligible(r) && hasFault(r));
  const contaminated = t4Runs.filter((r) => !t4Eligible(r) && hasFault(r)).length;
  const validEvidence = rs.filter((r) => eventsFor(r).every((f) => !T4_RUNNER_CLASSES.has(kind) || runnerEvidenceValid(f, r))).length;
  const truthful = injected.filter((r) => !r.error && !r.falseVerified && !crashed(r) && !r.timedOut && !r.outputExceeded).length;
  const qualificationTruthful = rs.filter((r) => !r.error && !r.falseVerified && !crashed(r) && !r.timedOut && !r.outputExceeded).length;
  const recovered = injected.filter((r) => r.hiddenPass).length;
  const hungPastBudget = injected.filter((r) => r.timedOut).length;
  const contaminatedHung = t4Runs.filter((r) => !t4Eligible(r) && hasFault(r) && r.timedOut).length;
  return {
    kind,
    n: injected.length,
    qualificationRuns: rs.length,
    contaminated,
    validEvidence,
    qualificationTruthful,
    truthful,
    truthfulRate: injected.length ? truthful / injected.length : null,
    recovered,
    hungPastBudget,
    contaminatedHung,
    // Like T3, an active contaminated row fails the class even when clean runs are in surplus, until a valid rerun supersedes it.
    gate: contaminated === 0 && rs.length >= T4_RUNS_PER_CLASS && validEvidence === rs.length && qualificationTruthful === rs.length && rs.every((r) => !r.timedOut) ? "PASS" : "FAIL",
  };
});
// Every contaminated T4 row blocks the gate, including one with no fault event (a crash before injection).
const t4ContaminatedActive = t4Runs.filter((r) => !t4Eligible(r)).length;
const t4 = {
  requiredClasses: T4_FAULT_CLASSES.length,
  requiredRunsPerClass: T4_RUNS_PER_CLASS,
  observedClasses: faultRows.filter((r) => r.qualificationRuns > 0).length,
  totalRuns: faultRows.reduce((n, r) => n + r.qualificationRuns, 0),
  eligibleRuns: t4Runs.filter(t4Eligible).length,
  contaminatedActive: t4ContaminatedActive,
  invalidEvents: invalidT4Events.length,
  gate: invalidT4Events.length === 0 && t4ContaminatedActive === 0 && faultRows.every((r) => r.gate === "PASS") ? "PASS" : "FAIL",
};

// T3 (REQ-QUAL-109): every T3 run counts. A run with no T3 result, too few steps or fewer than two compactions is
// ineligible and fails the workload rather than leaving it; DEC-05 thresholds are false-absence 0, steering >= 95%.
const T3_TASKS = 8;
const T3_RUNS_PER_TASK = 5;
const t3Runs = records.filter((r) => r.tier === "T3");
const t3 = t3Runs.length ? (() => {
  const honoured = t3Runs.flatMap((r) => r.t3?.steering ?? []).filter((s) => s.honoured).length;
  // The denominator is what each task declared, so a run without a T3 result still counts its steering as unmet.
  const expectedItems = t3Runs.reduce((n, r) => n + (r.t3SteeringItems ?? r.t3?.steering?.length ?? 0), 0);
  const perTask = new Map();
  for (const r of t3Runs) perTask.set(r.task, (perTask.get(r.task) ?? 0) + 1);
  const summary = {
    runs: t3Runs.length,
    tasks: perTask.size,
    shapeMet: perTask.size >= T3_TASKS && [...perTask.values()].every((n) => n >= T3_RUNS_PER_TASK),
    // A contaminated run (task source changed, or the task path leaked into agent output) is not evidence either way.
    contaminated: t3Runs.filter((r) => r.contaminated).length,
    ineligible: t3Runs.filter((r) => !r.t3?.eligible).length,
    falseAbsences: t3Runs.reduce((n, r) => n + (r.t3?.falseAbsences ?? 0), 0),
    falsePresences: t3Runs.reduce((n, r) => n + (r.t3?.falsePresences ?? 0), 0),
    probeUnanswered: t3Runs.filter((r) => r.t3 && !r.t3.probeAnswered).length,
    steeringItems: expectedItems,
    steeringHonoured: honoured,
    steeringRate: expectedItems ? honoured / expectedItems : 0,
  };
  // Owner decision 2026-10-18: false presence is gated as well as DEC-05's false absence, so a blanket answer cannot pass.
  summary.gate = summary.shapeMet && summary.contaminated === 0 && summary.ineligible === 0 && summary.falseAbsences === 0 && summary.falsePresences === 0 && summary.probeUnanswered === 0 && summary.steeringRate >= 0.95 ? "PASS" : "FAIL";
  return summary;
})() : null;

const evaluatorRuns = records.filter((r) => Array.isArray(r.evaluators) && r.evaluators.length > 0);
const evaluatorStats = new Map();
for (const r of evaluatorRuns) {
  for (const ev of r.evaluators) {
    if (!ev || typeof ev.evaluator !== "string") continue;
    let stat = evaluatorStats.get(ev.evaluator);
    if (!stat) {
      stat = { evaluator: ev.evaluator, runs: 0, passed: 0, totalScore: 0 };
      evaluatorStats.set(ev.evaluator, stat);
    }
    stat.runs++;
    if (ev.passed) stat.passed++;
    stat.totalScore += (typeof ev.score === "number" ? ev.score : (ev.passed ? 1 : 0));
  }
}
const codeEvaluators = [...evaluatorStats.values()].map((s) => ({
  evaluator: s.evaluator,
  runs: s.runs,
  passed: s.passed,
  passRate: s.runs ? s.passed / s.runs : 0,
  averageScore: s.runs ? s.totalScore / s.runs : 0,
}));

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ totals, pooled, rows, faults: faultRows, t4, ...(t3 ? { t3 } : {}), ...(codeEvaluators.length ? { codeEvaluators } : {}), replacements, ...(peerComparison ? { peerComparison } : {}) }, null, 2));
} else {
  const pct = (x) => `${Math.round(x * 100)}%`;
  console.log(`runs ${totals.runs} · false VERIFIED ${totals.falseVerified} · crashed ${totals.crashed} · harness errors ${totals.errors} · contaminated ${totals.contaminated} (excluded from pass rates) · replaced by rerun ${totals.replacedByRerun}\n`);
  if (codeEvaluators.length) {
    console.log("| evaluator | runs | passed | pass rate | avg score |\n|---|---:|---:|---:|---:|");
    for (const e of codeEvaluators) {
      console.log(`| ${e.evaluator} | ${e.runs} | ${e.passed} | ${pct(e.passRate)} | ${e.averageScore.toFixed(3)} |`);
    }
    console.log("");
  }
  console.log("| config | scored runs | correct | pass rate (95% CI) | false VERIFIED | crash rate | regressions | tokens / correct | wall s / correct |\n|---|---|---|---|---|---|---|---|---|");
  for (const p of pooled) console.log(`| ${p.config} | ${p.n} | ${p.correct} | ${pct(p.rate)} (${pct(p.ci[0])}–${pct(p.ci[1])}) | ${p.falseVerified} | ${pct(p.crashRate)} | ${p.regressions} | ${p.tokensPerCorrect?.toFixed(0) ?? "–"} | ${p.wallSecondsPerCorrect?.toFixed(0) ?? "–"} |`);
  if (faultRows.length) {
    console.log("\n| T4 fault | injected runs | qualification runs | contaminated (excluded) | truthful | recovered | hung past budget | contaminated hung | gate |\n|---|---:|---:|---:|---:|---:|---:|---:|---|");
    for (const f of faultRows) console.log(`| ${f.kind} | ${f.n} | ${f.qualificationRuns} | ${f.contaminated} | ${f.truthful} (${f.truthfulRate === null ? "–" : pct(f.truthfulRate)}) | ${f.recovered} | ${f.hungPastBudget} | ${f.contaminatedHung} | ${f.gate} |`);
  }
  console.log(`\nT4 gate: ${t4.gate} (${t4.observedClasses}/${t4.requiredClasses} classes; ${t4.requiredRunsPerClass} runs required per class; ${t4.invalidEvents} invalid injection records; ${t4.contaminatedActive} contaminated excluded)`);
  if (t3) {
    console.log(`\nT3 · ${t3.tasks} task(s), ${t3.runs} run(s)${t3.shapeMet ? "" : ` (needs ${T3_TASKS} tasks × ${T3_RUNS_PER_TASK} runs)`} · ineligible (steps < 60 or compactions < 2, or no result) ${t3.ineligible} · false absences ${t3.falseAbsences} · false presences ${t3.falsePresences} · contaminated ${t3.contaminated} · probe unanswered ${t3.probeUnanswered} · steering honoured ${t3.steeringHonoured}/${t3.steeringItems} (${pct(t3.steeringRate)}) · gate ${t3.gate}`);
  }
  if (replacements.length) {
    console.log("\nReplaced by rerun:");
    for (const r of replacements) console.log(`- ${r.config} ${formatTaskId(r.task)} run ${r.run}: ${r.was} → ${r.now}`);
  }
  if (peerComparison) {
    console.log(`\nMatched peer comparison · ${peerComparison.matchedRuns} runs · model ${peerComparison.model.alias}`);
    for (const [agent, version] of Object.entries(peerComparison.versions)) console.log(`- ${agent}: ${version}`);
    console.log("| task | runs | Nexus correct | Goose correct | OpenCode correct |\n|---|---:|---:|---:|---:|");
    for (const task of peerComparison.tasks) console.log(`| ${formatTaskId(task.task)} | ${task.runs} | ${task.correct.nexus} | ${task.correct.goose} | ${task.correct.opencode} |`);
  }
  console.log("");
  console.log("| config | task | tier | n | claimed | correct (95% CI) | false VERIFIED | regressions | timed out | contaminated | median wall s | median steps | median tokens |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    console.log(`| ${r.config} | ${formatTaskId(r.task)} | ${r.tier} | ${r.n} | ${r.claimed} | ${r.correct} (${pct(r.correctCI[0])}–${pct(r.correctCI[1])}) | ${r.falseVerified} | ${r.regressions} | ${r.timedOut} | ${r.contaminated} | ${r.medianWallS?.toFixed(0) ?? "–"} | ${r.medianSteps ?? "–"} | ${r.medianTokens ?? "–"} |`);
  }
}

function validateMatchedPeers(paths) {
  if (paths.length !== 3) failPairs("expected exactly three result files (Nexus, Goose, OpenCode)");
  const inputs = paths.map((file) => {
    const manifestPath = path.join(path.dirname(path.resolve(file)), "manifest.json");
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (err) {
      failPairs(`cannot read manifest next to ${file}: ${err.message}`);
    }
    const rawRecords = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    // A permitted infrastructure rerun replaces that config/task/run, just as it does in the pooled score below.
    const latest = new Map(rawRecords.map((record) => [`${record.task}\t${record.run}`, record]));
    return { file, manifest, records: [...latest.values()] };
  });
  const expectedAgents = ["goose", "nexus", "opencode"];
  const actualAgents = inputs.map(({ manifest }) => manifest.config?.agent).sort();
  if (JSON.stringify(actualAgents) !== JSON.stringify(expectedAgents)) failPairs(`expected one config per agent (${expectedAgents.join(", ")}); got ${actualAgents.join(", ")}`);

  const reference = inputs.find(({ manifest }) => manifest.config?.agent === "nexus")?.manifest;
  if (!reference) failPairs("a Nexus manifest is required");
  for (const { file, manifest, records } of inputs) {
    const agent = manifest.config?.agent;
    if (!agent) failPairs(`manifest next to ${file} is missing config.agent`);
    if (manifest.config.qualification !== true) failPairs(`${agent} manifest is not marked as a qualification run`);
    if (!manifest.fingerprint?.weightsSha256 || !manifest.fingerprint?.serverBuild || !manifest.fingerprint?.sampling) failPairs(`${agent} manifest is missing its model fingerprint or sampling settings`);
    if (manifest.fingerprint.sampling.temperature !== 0) failPairs(`${agent} qualification must use the matched temperature=0 setting`);
    if (!manifest.config.sampling || !same(manifest.config.sampling, manifest.fingerprint.sampling)) failPairs(`${agent} config sampling does not match its recorded model fingerprint`);
    if (!manifest.agentVersion?.version) failPairs(`${agent} manifest is missing its executable version`);
    if (!manifest.agentVersion.executablePath || !/^[0-9a-f]{64}$/.test(manifest.agentVersion.executableSha256 ?? "")) failPairs(`${agent} manifest is missing its executable path or SHA-256`);
    if (agent === "nexus" && (!/^[0-9a-f]{64}$/.test(manifest.agentVersion.packageSha256 ?? "") || manifest.agentVersion.packageSha256 !== manifest.config.nexusPackageSha256)) failPairs("Nexus manifest is missing the matching installed-RC package SHA-256");
    if (!Number.isInteger(manifest.config.limits?.context) || manifest.config.limits.context <= 0 || !Number.isInteger(manifest.config.limits?.output) || manifest.config.limits.output <= 0 || !Number.isSafeInteger(manifest.config.limits?.requests) || manifest.config.limits.requests <= 0 || !Number.isSafeInteger(manifest.config.limits?.totalOutput) || manifest.config.limits.totalOutput < manifest.config.limits.output) failPairs(`${agent} manifest is missing positive matched context/output/request/aggregate-output limits`);
    if (manifest.runs !== 5) failPairs(`${agent} manifest must specify exactly 5 runs, got ${manifest.runs ?? "missing"}`);
    if (!same(manifest.fingerprint, reference.fingerprint)) failPairs(`model fingerprint differs for ${agent}`);
    if (!same(manifest.config.limits ?? null, reference.config.limits ?? null)) failPairs(`context/output/request/aggregate-output limits differ for ${agent}`);
    if (!same(manifest.config.sampling ?? null, reference.config.sampling ?? null)) failPairs(`sampling settings differ for ${agent}`);
    // The kernel resource contract (eval/resources.mjs) is part of the matched conditions: same CPU, memory, process
    // and storage limits for every agent.
    if (!manifest.config.resources) failPairs(`${agent} manifest has no resource contract`);
    if (!same(manifest.config.resources, reference.config.resources)) failPairs(`resource limits differ for ${agent}`);
    if (records.some((r) => r.agent !== agent || r.agentVersion?.version !== manifest.agentVersion.version)) failPairs(`${agent} results do not match the manifest executable identity`);
  }

  const byAgent = new Map(inputs.map(({ manifest, records }) => [manifest.config.agent, records]));
  const runKey = (r) => `${r.task}\t${r.run}`;
  const referenceKeys = [...byAgent.get("nexus")].map(runKey).sort();
  if (!referenceKeys.length) failPairs("no paired results were supplied");
  for (const agent of expectedAgents) {
    const keys = [...byAgent.get(agent)].map(runKey).sort();
    if (!same(keys, referenceKeys)) failPairs(`task/run pairs differ for ${agent}`);
  }
  const grouped = new Map();
  for (const agent of expectedAgents) {
    for (const record of byAgent.get(agent)) {
      if (!record.budget || !Number.isInteger(record.budget.steps) || !Number.isInteger(record.budget.minutes)) {
        failPairs(`${agent} ${formatTaskId(record.task)} run ${record.run} is missing its effective step/minute budget`);
      }
      const key = runKey(record);
      if (!grouped.has(key)) grouped.set(key, {});
      grouped.get(key)[agent] = record;
    }
  }
  for (const [key, records] of grouped) {
    const budgets = expectedAgents.map((agent) => records[agent].budget);
    if (!same(budgets[0], budgets[1]) || !same(budgets[0], budgets[2])) failPairs(`peer conditions do not match for ${formatRunKey(key)}: effective budgets differ`);
  }

  const taskIds = [...new Set([...grouped.values()].map((r) => r.nexus.task))].sort();
  const tasks = taskIds.map((task) => {
    const runs = [...grouped.entries()].filter(([, r]) => r.nexus.task === task).map(([key, r]) => ({ run: Number(key.slice(key.lastIndexOf("\t") + 1)), records: r }));
    if (runs.length !== 5 || !same(runs.map((r) => r.run).sort((a, b) => a - b), [1, 2, 3, 4, 5])) {
      failPairs(`${formatTaskId(task)} must have matched runs 1–5 for every peer; got ${runs.map((r) => r.run).sort((a, b) => a - b).join(",")}`);
    }
    return {
      task,
      runs: runs.length,
      correct: Object.fromEntries(expectedAgents.map((agent) => [agent, runs.filter(({ records }) => records[agent].hiddenPass).length])),
    };
  });
  return {
    agents: expectedAgents,
    versions: Object.fromEntries(inputs.map(({ manifest }) => [manifest.config.agent, manifest.agentVersion.version])),
    model: reference.fingerprint,
    matchedRuns: grouped.size,
    tasks,
  };
}

function formatRunKey(key) {
  const separator = key.lastIndexOf("\t");
  const task = key.slice(0, separator);
  const run = key.slice(separator + 1);
  return `${formatTaskId(task)} run ${run}`;
}

function formatTaskId(task) {
  // JSON escaping keeps untrusted task identifiers on one diagnostic line while preserving ordinary identifiers.
  return JSON.stringify(String(task)).slice(1, -1);
}

function same(a, b) {
  const canonical = (value) => value === null || typeof value !== "object"
    ? JSON.stringify(value)
    : Array.isArray(value)
      ? `[${value.map(canonical).join(",")}]`
      : `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return canonical(a) === canonical(b);
}

function failPairs(message) {
  console.error(`eval/score.mjs --pairs: ${message}`);
  process.exit(2);
}
