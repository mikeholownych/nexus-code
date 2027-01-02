#!/usr/bin/env node
// Runs Nexus and a competitor on a public terminal benchmark through Harbor, on one model with one set of settings.
// See README.md. Four modes, and exactly one must be chosen:
//   --plan          print the run and its estimated cost; start nothing
//   --oracle        run every task's own reference solution, to learn which tasks work on this machine; no model
//   --scripted      use the scripted stand-in model; costs nothing and measures only the harness
//   --budget-usd N  call the real model, and never spend more than N dollars; needs --checked <oracle output>
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Ledger, startMeteredProxy } from "./metered_proxy.mjs";
import { startScriptedModel } from "./scripted_model.mjs";
import { collectJob, mergeProxyStats, modelServerFailed, renderMarkdown, summarise } from "./score.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHA256 = /^[0-9a-f]{64}$/;
/** A trial that the model server spoiled is repeated this often before it counts as invalid. */
const MAX_REPEATS = 10;
const REPEAT_PAUSE_MS = 60_000;
/** How long to wait for a model server that is away before giving up; the run can be resumed. */
const SERVER_WAIT_MS = 60 * 60_000;
const HARNESS_FILES = ["run.mjs", "metered_proxy.mjs", "agents.py", "score.mjs", "scripted_model.mjs"];

export function validateConfig(config) {
  const problems = [];
  const need = (ok, message) => { if (!ok) problems.push(message); };
  need(typeof config.harborVersion === "string", "harborVersion must pin the Harbor release");
  need(config.dataset?.path || (config.dataset?.name && /^sha256:[0-9a-f]{64}$/.test(config.dataset.ref ?? "")), "dataset must be a local path, or a name with a sha256 ref");
  need(Number.isInteger(config.dataset?.tasks) && config.dataset.tasks > 0, "dataset.tasks must state how many tasks the dataset holds");
  const model = config.model ?? {};
  need(model.id && Boolean(model.upstream) !== Boolean(model.upstreamEnv) && model.apiKeyEnv, "model needs id, apiKeyEnv, and either upstream or upstreamEnv");
  need(Number.isInteger(model.limits?.context) && Number.isInteger(model.limits?.output), "model.limits needs context and output");
  need(model.prices?.input >= 0 && model.prices?.output >= 0, "model.prices needs input and output in dollars per million tokens");
  for (const key of ["samples", "concurrency", "maxTurns"]) need(Number.isInteger(config[key]) && config[key] > 0, `${key} must be a positive whole number`);
  const { nexus, goose } = config.agents ?? {};
  need(nexus && goose && Object.keys(config.agents).length === 2, "agents must hold exactly nexus and goose");
  need(typeof nexus?.sandbox === "string", "agents.nexus.sandbox must be stated (see README.md, Fairness)");
  for (const [name, file] of [["nexus.package", nexus?.package], ["nexus.node", nexus?.node], ["goose.package", goose?.package]]) {
    need(file?.url?.startsWith("https://") && SHA256.test(file?.sha256 ?? ""), `agents.${name} needs an https url and a sha256`);
  }
  if (problems.length) throw new Error(`invalid benchmark configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  return config;
}

/** Which agent goes first alternates by sample, so neither always gets the quieter or the busier hour. */
export function schedule(agents, samples) {
  return Array.from({ length: samples }, (_, i) => agents.map((_, j) => ({ sample: i + 1, agent: agents[(i + j) % agents.length] }))).flat();
}

export function estimate(config, taskCount, samples) {
  const trials = taskCount * samples * Object.keys(config.agents).length;
  const per = config.costPerTrialUsd ?? null;
  return { tasks: taskCount, samples, trials, usd: per && { low: trials * per.low, expected: trials * per.expected, high: trials * per.high }, basis: per?.basis ?? null };
}

/** The Harbor job for one agent and one sample. Everything both agents share is written once, here. */
export function harborJob({ config, agent, sample, origin, runToken, files, tasks, jobsDir }) {
  const { model, maxTurns } = config;
  const shared = { run_token: runToken, max_turns: maxTurns, context_limit: model.limits.context, ...(model.sampling?.temperature !== undefined ? { temperature: model.sampling.temperature } : {}) };
  const entry = agent === "oracle" ? { name: "oracle" } : agent === "nexus"
    ? { import_path: "agents:NexusAgent", kwargs: { ...shared, version: config.agents.nexus.version, package: files.nexus, node: files.node, endpoint: `${origin}/v1`, model: model.id, sandbox: config.agents.nexus.sandbox } }
    : { import_path: "agents:PinnedGoose", model_name: `openai/${model.id}`, base_url: origin, kwargs: { ...shared, version: config.agents.goose.version, package: files.goose, max_tokens: model.limits.output } };
  const { path: local, name, ref } = config.dataset;
  const filter = tasks ? { task_names: local ? tasks : tasks.map((t) => (t.includes("/") ? t : `*/${t}`)) } : {};
  return {
    job_name: `s${sample}-${agent}`,
    jobs_dir: jobsDir,
    n_samples: 1,
    n_concurrent_trials: config.concurrency,
    quiet: true,
    // Only failures from before an agent started are retried, and for both agents alike.
    retry: { max_retries: 2, include_exceptions: ["EnvironmentStartTimeoutError", "SandboxBuildFailedError"] },
    environment: { type: "docker", ...(config.environment ?? {}) },
    ...(config.verifier ? { verifier: config.verifier } : {}),
    agents: [entry],
    datasets: [{ ...(local ? { path: path.resolve(HERE, local) } : { name, ref }), ...filter }],
  };
}

async function fetchPinned({ url, sha256 }, cache) {
  const file = path.join(cache, `${sha256.slice(0, 16)}-${path.basename(new URL(url).pathname)}`);
  const digest = () => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (fs.existsSync(file) && digest() === sha256) return file;
  fs.mkdirSync(cache, { recursive: true });
  const response = await fetch(url);
  if (!response.ok) throw new Error(`could not download ${url} (HTTP ${response.status})`);
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(file));
  const actual = digest();
  if (actual !== sha256) {
    fs.rmSync(file);
    throw new Error(`${url} has sha256 ${actual}, expected ${sha256}`);
  }
  return file;
}

/** The one file in Goose's release archive, unpacked next to it. */
function unpackGoose(archive) {
  const dir = `${archive}.d`;
  fs.mkdirSync(dir, { recursive: true });
  capture("tar", ["-xjf", archive, "-C", dir, "./goose"]);
  return path.join(dir, "goose");
}

function capture(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout.trim();
}

/**
 * A verifier that cannot download its test runner, or a machine too small for a task, scores zero whatever an agent
 * did. So the reference solutions go first, and a task whose own solution fails here is left out for both agents. That
 * is decided before any agent has run.
 */
async function checkTasks({ config, tasks, out }) {
  fs.mkdirSync(path.join(out, "jobs"), { recursive: true, mode: 0o700 });
  const jobFile = path.join(out, "s0-oracle.job.json");
  writeJson(jobFile, harborJob({ config, agent: "oracle", sample: 0, tasks, jobsDir: path.join(out, "jobs") }));
  await runHarbor(["run", "-c", jobFile, "--yes"], { log: path.join(out, "s0-oracle.log"), env: { ...process.env, HARBOR_TELEMETRY: "off" }, onStart: () => {} });
  const rows = collectJob(path.join(out, "jobs/s0-oracle"), { agent: "oracle", sample: 0, proxy: {} });
  const working = rows.filter((r) => r.reward >= 1).map((r) => r.task);
  const failing = rows.filter((r) => !(r.reward >= 1)).map((r) => ({ task: r.task, reward: r.reward, exception: r.exception }));
  writeJson(path.join(out, "oracle.json"), { dataset: config.dataset, working, failing });
  console.log(`${working.length} of ${rows.length} reference solutions pass on this machine${failing.length ? `; failing: ${failing.map((f) => f.task).join(", ")}` : ""}`);
}

/** The tasks of a paid run: those asked for, less any whose reference solution failed on this machine. */
export function selectTasks({ dataset, tasks, oracle }) {
  if (JSON.stringify(oracle.dataset) !== JSON.stringify(dataset)) throw new Error("--checked is for a different dataset");
  const known = new Set([...oracle.working, ...oracle.failing.map((f) => f.task)]);
  const wanted = tasks ?? [...known];
  if (wanted.some((t) => !known.has(t)) || (!tasks && known.size !== dataset.tasks)) throw new Error("--checked does not cover every task of this run");
  const working = wanted.filter((t) => oracle.working.includes(t));
  if (!working.length) throw new Error("no task's reference solution works on this machine");
  return { tasks: working, excluded: wanted.filter((t) => !oracle.working.includes(t)) };
}

/** A self-hosted name can be pointed at other weights at any time. Fails unless only the pinned ones answer to it. */
export async function checkArtifact({ upstream, authToken, model, sha256 }) {
  const response = await fetch(`${upstream.replace(/\/$/, "")}/models`, { headers: { authorization: `Bearer ${authToken}` } });
  if (!response.ok) throw Object.assign(new Error(`the model server's list of models answered HTTP ${response.status}`), { away: response.status >= 500 });
  const serving = (await response.json()).data?.find((m) => m.id === model)?.serving ?? [];
  const digests = [...new Set(serving.map((s) => s.artifact_digest))];
  if (!digests.length) throw Object.assign(new Error(`${model} is served by nothing`), { away: true });
  if (digests.length !== 1 || digests[0] !== `sha256:${sha256}`) throw new Error(`${model} is served by ${digests.join(", ")}, the configuration pins sha256:${sha256}`);
}

const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const sha256File = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/**
 * Harbor's environment, without the real key. Its Goose adapter needs some key, and agents.py swaps this placeholder
 * for the trial's token. It must not be the run token: Harbor blanks this key's value wherever a finished trial's files
 * hold it, the saved settings no longer match the job's, and Harbor then refuses to resume the job.
 */
export function harborEnv(env, apiKeyEnv) {
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => key !== apiKeyEnv)), HARBOR_TELEMETRY: "off", PYTHONPATH: HERE, PYTHONDONTWRITEBYTECODE: "1", OPENAI_API_KEY: "replaced-per-trial" };
}

/** Harbor in its own process group; SIGINT lets it stop its containers. */
function runHarbor(args, { log, env, onStart }) {
  return new Promise((resolve, reject) => {
    const out = fs.openSync(log, "a");
    const child = spawn("harbor", args, { cwd: HERE, env, stdio: ["ignore", out, out] });
    fs.closeSync(out);
    onStart(child);
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
}

async function main() {
  const { values: args } = parseArgs({ options: {
    config: { type: "string" }, out: { type: "string" }, tasks: { type: "string" }, samples: { type: "string" }, cache: { type: "string" },
    "nexus-package": { type: "string" }, "budget-usd": { type: "string" }, checked: { type: "string" }, oracle: { type: "boolean" }, plan: { type: "boolean" }, scripted: { type: "boolean" }, resume: { type: "boolean" },
  } });
  const modes = [args.plan, args.oracle, args.scripted, args["budget-usd"] !== undefined].filter(Boolean).length;
  if (!args.config || modes !== 1 || (!args.plan && !args.out)) {
    throw new Error("usage: run.mjs --config <file> (--plan | --oracle --out <dir> | --scripted --out <dir> | --budget-usd <n> --checked <oracle dir> --out <dir>) [--tasks a,b] [--samples n] [--resume] [--nexus-package <file>] [--cache <dir>]");
  }
  const config = validateConfig(readJson(args.config));
  const samples = args.samples ? Number(args.samples) : config.samples;
  if (!Number.isInteger(samples) || samples < 1) throw new Error("--samples must be a positive whole number");
  let tasks = args.tasks ? [...new Set(args.tasks.split(",").map((t) => t.trim()).filter(Boolean))] : null;
  let excluded = [];
  if (args["budget-usd"] !== undefined) {
    if (!args.checked) throw new Error("--budget-usd needs --checked <dir>: run --oracle first, it costs nothing");
    ({ tasks, excluded } = selectTasks({ dataset: config.dataset, tasks, oracle: readJson(path.join(args.checked, "oracle.json")) }));
  }
  const plan = estimate(config, tasks?.length ?? config.dataset.tasks, samples);
  if (!args.oracle) console.log(`${config.name}: ${plan.tasks} tasks x ${plan.samples} samples x 2 agents = ${plan.trials} trials on ${args.scripted ? "the scripted model (no cost)" : config.model.id}`);
  if (plan.usd && !args.scripted && !args.oracle) console.log(`estimated model cost: $${plan.usd.expected.toFixed(2)} (range $${plan.usd.low.toFixed(2)} to $${plan.usd.high.toFixed(2)}); ${plan.basis}`);
  if (args.plan) return;

  const checkHarbor = () => {
    const version = capture("harbor", ["--version"]);
    if (version !== config.harborVersion) throw new Error(`Harbor ${version} is installed, the configuration pins ${config.harborVersion}`);
    return version;
  };
  if (args.oracle) {
    checkHarbor();
    if (fs.existsSync(args.out)) throw new Error("--out must be new");
    return checkTasks({ config, tasks, out: path.resolve(args.out) });
  }

  const capUsd = args.scripted ? Number.MAX_SAFE_INTEGER : Number(args["budget-usd"]);
  if (!(capUsd >= 0)) throw new Error("--budget-usd must be a number of dollars; 0 works only for a model whose prices are 0");
  const apiKey = args.scripted ? null : process.env[config.model.apiKeyEnv];
  if (!args.scripted && !apiKey) throw new Error("the model key is missing: set the environment variable that model.apiKeyEnv names in the configuration");
  const upstream = config.model.upstream ?? process.env[config.model.upstreamEnv];
  if (!args.scripted && !upstream) throw new Error("the model server's address is missing: set the environment variable that model.upstreamEnv names in the configuration");
  let stopped = null;
  const verifyModel = async () => {
    if (args.scripted || !config.model.artifactSha256) return;
    for (const deadline = Date.now() + SERVER_WAIT_MS; ;) {
      try {
        return await checkArtifact({ upstream, authToken: apiKey, model: config.model.id, sha256: config.model.artifactSha256 });
      } catch (error) {
        // fetch reports an unreachable server as a TypeError. Different weights are never waited out.
        if (!(error.away || error instanceof TypeError) || Date.now() > deadline || stopped) throw error;
        await sleep(REPEAT_PAUSE_MS);
      }
    }
  };
  const harborVersion = checkHarbor();
  const bridge = capture("docker", ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"]);

  const out = path.resolve(args.out);
  const cache = path.resolve(args.cache ?? path.join(os.homedir(), ".cache/nexus-terminal-bench"));
  if (args["nexus-package"]) config.agents.nexus.package = { url: "local build", sha256: sha256File(args["nexus-package"]) };
  const files = {
    nexus: args["nexus-package"] ? path.resolve(args["nexus-package"]) : await fetchPinned(config.agents.nexus.package, cache),
    node: await fetchPinned(config.agents.nexus.node, cache),
    goose: unpackGoose(await fetchPinned(config.agents.goose.package, cache)),
  };
  // Everything that decides what a score means. A resumed run must match it exactly.
  const identity = {
    config, tasks, excluded, samples, scripted: Boolean(args.scripted), harborVersion,
    harness: Object.fromEntries(HARNESS_FILES.map((name) => [name, sha256File(path.join(HERE, name))])),
  };
  const manifestFile = path.join(out, "manifest.json");
  const stateFile = path.join(out, "state.json");
  let state;
  if (args.resume) {
    const { startedAt: _, host: __, ...before } = readJson(manifestFile);
    if (JSON.stringify(before) !== JSON.stringify(identity)) throw new Error("--resume: the configuration, tasks or harness changed since this run started");
    state = readJson(stateFile);
  } else {
    if (fs.existsSync(out)) throw new Error("--out must be new; use --resume to continue a run");
    fs.mkdirSync(path.join(out, "jobs"), { recursive: true, mode: 0o700 });
    writeJson(manifestFile, { ...identity, startedAt: new Date().toISOString(), host: { cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30), arch: os.arch(), kernel: os.release() } });
    state = { spentUsd: 0, port: 0, runToken: randomBytes(24).toString("hex"), done: [], proxy: {}, voided: [], repeats: {} };
  }
  const saveState = () => writeJson(stateFile, state);

  let harbor = null;
  const stop = (reason) => {
    if (stopped) return;
    stopped = reason;
    harbor?.kill("SIGINT");
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop("interrupted"));
  const ledger = new Ledger({ capUsd, spentUsd: state.spentUsd, onChange: (l) => {
    state.spentUsd = l.spentUsd;
    saveState();
    if (l.exhausted) stop("budget");
  } });

  const scripted = args.scripted ? await startScriptedModel() : null;
  try {
    const queue = schedule(Object.keys(config.agents), samples).filter(({ sample, agent }) => !state.done.includes(`s${sample}-${agent}`));
    while (queue.length && !stopped) {
      const { sample, agent } = queue[0];
      const name = `s${sample}-${agent}`;
      await verifyModel();
      // Harbor resumes a job from its saved configuration, so a resumed job must find the proxy where it left it.
      const proxy = await startMeteredProxy({ host: bridge, port: state.port, upstream: scripted?.url ?? upstream, authToken: apiKey ?? undefined, clientToken: state.runToken, ledger, model: config.model.id, limits: config.model.limits, sampling: config.model.sampling, upstreamBody: config.model.upstreamBody, dropMessageFields: config.model.dropMessageFields, prices: config.model.prices });
      state.port ||= Number(new URL(proxy.origin).port);
      saveState();
      const jobDir = path.join(out, "jobs", name);
      const jobFile = path.join(out, `${name}.job.json`);
      const resuming = fs.existsSync(path.join(jobDir, "config.json"));
      if (!resuming) writeJson(jobFile, harborJob({ config, agent, sample, origin: proxy.origin, runToken: state.runToken, files, tasks, jobsDir: path.join(out, "jobs") }));
      console.log(`${new Date().toISOString()} ${name}: ${resuming ? "resuming" : "started"}`);
      let code;
      try {
        code = await runHarbor(resuming ? ["job", "resume", "-p", jobDir] : ["run", "-c", jobFile, "--yes"], {
          log: path.join(out, `${name}.log`),
          env: harborEnv(process.env, config.model.apiKeyEnv),
          onStart: (child) => { harbor = child; if (stopped) child.kill("SIGINT"); },
        });
      } finally {
        harbor = null;
        state.proxy[name] = mergeProxyStats(state.proxy[name], proxy.stats());
        saveState();
        await proxy.close();
      }
      if (stopped) break;
      await verifyModel();
      const rows = collectJob(jobDir, { agent, sample, proxy: state.proxy[name] });
      if (code !== 0 || rows.length !== plan.tasks) throw new Error(`${name}: Harbor exited ${code} with ${rows.length} of ${plan.tasks} trials; see ${name}.log, then use --resume`);
      // Whatever its result, for either agent. Harbor runs a trial again when its directory is gone.
      const spoiled = rows.filter((r) => modelServerFailed(r.model));
      const repeats = state.repeats[name] ?? 0;
      if (spoiled.length && repeats < MAX_REPEATS) {
        fs.mkdirSync(path.join(out, "voided"), { recursive: true });
        for (const r of spoiled) {
          fs.renameSync(path.join(jobDir, r.trial), path.join(out, "voided", `${name}-${r.trial}`));
          state.voided.push({ agent, sample, task: r.task, reward: r.reward });
        }
        state.repeats[name] = repeats + 1;
        saveState();
        console.log(`${new Date().toISOString()} ${name}: the model server failed during ${spoiled.length} trials, repeating them`);
        await sleep(REPEAT_PAUSE_MS);
        continue;
      }
      queue.shift();
      state.done.push(name);
      saveState();
      console.log(`${new Date().toISOString()} ${name}: ${rows.filter((r) => r.passed).length}/${rows.length} passed, $${state.spentUsd.toFixed(2)} spent`);
    }
  } finally {
    await scripted?.close();
  }

  const rows = [];
  for (const { sample, agent } of schedule(Object.keys(config.agents), samples)) {
    const name = `s${sample}-${agent}`;
    rows.push(...collectJob(path.join(out, "jobs", name), { agent, sample, proxy: state.proxy[name] ?? {} }));
  }
  fs.writeFileSync(path.join(out, "results.jsonl"), rows.map((r) => `${JSON.stringify(r)}\n`).join(""), { mode: 0o600 });
  const summary = summarise(rows, { agents: Object.keys(config.agents), expectedTrials: plan.tasks * samples, spentUsd: state.spentUsd, stopped, scripted: Boolean(args.scripted), excluded, voided: state.voided });
  writeJson(path.join(out, "summary.json"), summary);
  fs.writeFileSync(path.join(out, "SUMMARY.md"), renderMarkdown(summary, config));
  console.log(renderMarkdown(summary, config));
  if (stopped) process.exitCode = 3;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`terminal_bench: ${error.message}`); process.exitCode = 2; });
}
