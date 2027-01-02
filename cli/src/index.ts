#!/usr/bin/env node
import { firstChatModel } from "./model_catalog.js";
import { parseOperatorAnswers } from "./core/needs_input.js";
import { forkStartError, forkStartNotice, startFork } from "./core/fork_start.js";
import type { StartupSessionOptions } from "./core/startup_gc.js";
import { latestWorkspaceSessionId } from "./session.js";
import { Command } from "commander";
import * as path from "node:path";
import * as fs from "node:fs";
import { execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AutonomousAgent } from "./agent.js";
import { createAdmittedApplicationCore } from "./core/app.js";
import { InteractiveRepl } from "./repl.js";
import { LocalLlmClient } from "./client.js";
import { SessionManager } from "./session.js";
import { SkillManager } from "./skills.js";
import {
  evaluateSkillQualification,
  loadQualificationFixtures,
  recordSkillQualification,
} from "./core/skills_qualification.js";
import { McpClientManager } from "./mcp.js";
import { PluginManager } from "./plugins.js";
import { HarnessConfig } from "./types.js";
import { FlightPlayer } from "./flight.js";
import { WorktreeManager } from "./worktree.js";
import { lazyProviderCompleter } from "./worktrunk/provider.js";
import { HunkStager } from "./stager.js";
import { BenchmarkEvaluator } from "./evaluator.js";
import { SynthesizerEngine } from "./synthesizer.js";
import { BrowserDriver } from "./browser.js";
import { KnowledgeGraph } from "./knowledge.js";
import { TaskStateNotFoundError } from "./core/state.js";
import { buildConfig as buildConfigOrThrow, loadEnvironment, operatorConfigLoadError, withoutProjectEnvironment } from "./config.js";
import { describeTarget, registerProviderCommands } from "./provider_cli.js";
import { registerHookCommands } from "./hooks_cli.js";
import { registerTriggerCommands } from "./triggers_cli.js";
import { registerPluginPackageCommands } from "./plugins_cli.js";
import { printable } from "./core/printable.js";
import { UsageLedger } from "./usage.js";
import { DOCTOR_EXIT, DOCTOR_SCHEMA_VERSION, doctorExitCode, renderDoctorJson, renderDoctorText, runDoctor, runRepairs } from "./doctor.js";
import { promptWorkspaceTrust } from "./startup_trust.js";
import { runFirstRunOnboarding } from "./first_run_onboarding.js";
import { refreshSavedProviderManifestAtStart } from "./provider/handshake.js";
import { isolateEvalCommandHome, runVersionedEvalCommand } from "./eval_cli.js";
import { redactDiagnosticForOutput } from "./core/persistence_protection.js";
import { formatDiagnosticForOutput } from "./ui.js";
import { streamEventSink, streamObserver } from "./stream_json.js";
import { RUN_RESULT_SCHEMA_VERSION, resolveRunTask, runExitCode, runJsonResult } from "./run_contract.js";
import { VERIFY_RESULT_SCHEMA_VERSION, verifyExitCode, type VerifyJsonError } from "./verify_contract.js";
import { VerifyInterrupted, VerifyUsageError, renderVerifyText, verifyChange, type VerifySandboxRequest } from "./core/verify.js";
import { parseSandboxValue, SandboxProfileError } from "./sandbox_profile.js";
import { sandboxStartupRefusal } from "./sandbox.js";
import { acpStartupRefusal, runAcpStdio } from "./acp_stdio.js";

function collectAnswer(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function collectDeliverableFile(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/** Configuration errors (unknown provider, missing model or base URL) end the command with a message, not a trace. */
function buildConfig(options: any): HarnessConfig {
  try {
    const dangerousBypass = options.dangerouslyBypassApprovalsAndSandbox === true || options.dangerouslySkipPermissions === true;
    const config = buildConfigOrThrow(options, { dangerousBypass });
    if (dangerousBypass) console.error("WARNING: DANGEROUS BYPASS active. Approvals and sandboxing are disabled.");
    return config;
  } catch (err: any) {
    console.error(pc.red(`Configuration error: ${formatDiagnosticForOutput(err)}`));
    process.exit(2);
  }
}
import { registerOperationCommands } from "./operation_cli.js";
import { registerHarnessCommands } from "./harness_cli.js";
import { registerBackgroundCommands } from "./background_cli.js";
import { registerScheduleCommands } from "./schedule_cli.js";
import { requireManagedPolicyAtStartup } from "./core/policy_runtime.js";
import { registerPolicyCommands } from "./policy_cli.js";
import { managedPolicy, verifyFlagRefusal } from "./core/policy_runtime.js";
import { registerAuditCommands } from "./audit_cli.js";
import pc from "picocolors";

import * as os from "node:os";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Keep the lease for the full frontend/sidecar lifetime, including synchronous
// TUI dispatch. Maintenance recovery acquires its own exclusive lease instead.
const startupArgs = process.argv.slice(2);
let restoreEvalStartupHome: (() => void) | undefined;
try {
  restoreEvalStartupHome = isolateEvalCommandHome(startupArgs);
} catch (error) {
  console.error(`nexus: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
const { acquireClientLease, releaseClientLease, clientInvocationKind } = await import("./core/client_lease.js");
const invocationKind = clientInvocationKind(startupArgs);
const startupReadOnly = invocationKind === "metadata" || (startupArgs[0] === "upgrade" && startupArgs.includes("--check"));
let operatorConfigStartupError: Error | undefined;
// `upgrade --check` is read-only, so it must not replay a transaction. It also
// must not load configuration while a restore journal says that config may be
// only partially applied. Refuse before loadEnvironment() and let a normal
// managed launch perform recovery.
if (startupArgs[0] === "upgrade" && startupArgs.includes("--check")) {
  try {
    const { hasPendingStateRestore } = await import("./core/state_restore.js");
    if (hasPendingStateRestore(process.env.HOME || os.homedir())) {
      throw new Error("Pending state restore must be recovered before running upgrade --check");
    }
  } catch (error: any) {
    console.error(`[maintenance] ${formatDiagnosticForOutput(error?.message ?? "Nexus restore state could not be verified")}`);
    process.exit(2);
  }
}
// A durable state-restore intent must be replayed before environment/config
// loading or any normal client is admitted. The recovery command takes the
// exclusive lifetime lease; ordinary clients take their shared lease below.
if (invocationKind === "restore" || (invocationKind === "client" && !startupReadOnly)) {
  try {
    const { hasPendingStateRestore, recoverPendingStateRestore } = await import("./core/state_restore.js");
    const home = process.env.HOME || os.homedir();
    if (hasPendingStateRestore(home) && !recoverPendingStateRestore(home)) {
      throw new Error("Pending state restore could not be recovered; no state was admitted");
    }
  } catch (error: any) {
    console.error(`[maintenance] ${formatDiagnosticForOutput(error?.message ?? "Nexus restore recovery failed closed")}`);
    process.exit(2);
  }
}
if (invocationKind === "client") {
  try {
    const lease = acquireClientLease(process.env.HOME || os.homedir());
    process.once("exit", () => releaseClientLease(lease));
  } catch (error: any) {
    console.error(`[maintenance] ${formatDiagnosticForOutput(error)}`);
    process.exit(2);
  }
  try {
    loadEnvironment();
  } catch (error: any) {
    console.error(`[config] ${formatDiagnosticForOutput(error)}`);
    process.exit(2);
  }
  operatorConfigStartupError = operatorConfigLoadError();
}
// Release the HOME-scoped client lease before deleting the temporary HOME.
if (restoreEvalStartupHome) process.once("exit", restoreEvalStartupHome);

async function recoverInterruptedUpgrade(topLevelCommand: string): Promise<void> {
  // Diagnose interrupted upgrades before launching a new CLI/TUI session.
  // Read-only version/help/check commands never recover or write state.
  if (startupReadOnly || topLevelCommand === "upgrade" || process.env.NEXUS_UPGRADE_HEALTH_CHECK === "1" || !process.env.NEXUS_HOME) return;

  const { getJournalPath, readJournal, recoverUpgrade } = await import("./upgrade_journal.js");
  const packagedPrefix = path.resolve(process.env.NEXUS_HOME, "../../..");
  const journal = readJournal(packagedPrefix);
  if ((journal && !["idle", "complete", "rolled_back"].includes(journal.state)) || (!journal && fs.existsSync(getJournalPath(packagedPrefix)))) {
    const outcome = recoverUpgrade(packagedPrefix);
    if (outcome.action === "upgrade_in_progress") console.error(`[upgrade] ${formatDiagnosticForOutput(outcome.details)}`);
    if (outcome.action === "manual_intervention") {
      console.error(`[upgrade] ${formatDiagnosticForOutput(outcome.details)}. Run nexus upgrade --recover after resolving the recorded failure.`);
      process.exit(2);
    }
    if (outcome.recovered) console.warn(`[upgrade] ${formatDiagnosticForOutput(outcome.details)}`);
  }
}

/**
 * Exits once stdout and stderr have accepted everything written so far. A write to a pipe is asynchronous, so an immediate
 * `process.exit()` drops whatever the pipe has not yet taken (65,536 bytes on Linux) while still exiting with the intended code.
 */
function exitAfterFlush(code: number): void {
  let pending = 2;
  const done = () => { if (--pending === 0) process.exit(code); };
  process.stdout.write("", done);
  process.stderr.write("", done);
}

import { getBuildIdentity } from "./build_identity.js";

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveTuiBinary(): string | undefined {
  if (process.env.NEXUS_TUI_BIN && isExecutable(process.env.NEXUS_TUI_BIN)) {
    return process.env.NEXUS_TUI_BIN;
  }
  if (process.env.NEXUS_HOME) {
    const packaged = path.join(process.env.NEXUS_HOME, "lib", "core", "nexus-tui");
    if (isExecutable(packaged)) return packaged;
  }
  const root = process.env.NEXUS_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const releaseTui = path.join(root, "core", "target", "release", "nexus-tui");
  if (isExecutable(releaseTui)) return releaseTui;
  const debugTui = path.join(root, "core", "target", "debug", "nexus-tui");
  if (isExecutable(debugTui)) return debugTui;
  return undefined;
}

function resolveSidecarScript(): string | undefined {
  if (process.env.NEXUS_SIDECAR && fs.existsSync(process.env.NEXUS_SIDECAR)) {
    return process.env.NEXUS_SIDECAR;
  }
  if (process.env.NEXUS_HOME) {
    const packaged = path.join(process.env.NEXUS_HOME, "lib", "cli", "dist", "sidecar.js");
    if (fs.existsSync(packaged)) return packaged;
  }
  const root = process.env.NEXUS_ROOT;
  if (root) {
    const rootSidecar = path.join(root, "cli", "dist", "sidecar.js");
    if (fs.existsSync(rootSidecar)) return rootSidecar;
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const direct = path.join(currentDir, "sidecar.js");
  if (fs.existsSync(direct)) return direct;
  const repoRoot = path.resolve(currentDir, "..", "..");
  const checkout = path.join(repoRoot, "cli", "dist", "sidecar.js");
  if (fs.existsSync(checkout)) return checkout;
  return undefined;
}

function spawnTui(tuiBin: string, sidecarScript: string): void {
  const passthrough = process.argv.slice(2).filter((arg) => arg !== "--live" && arg !== "--repl");
  const result = spawnSync(
    tuiBin,
    ["--live", "--sidecar", sidecarScript, "--node", process.execPath, "--", ...passthrough],
    { stdio: "inherit" }
  );
  if (result.error) {
    console.error(`Failed to launch nexus-tui: ${formatDiagnosticForOutput(result.error)}`);
    process.exit(1);
  }
  process.exit(result.status ?? (result.signal ? 1 : 0));
}

async function runStartupGc(options: StartupSessionOptions): Promise<void> {
  try {
    await (await import("./core/startup_gc.js")).runStartupGc(options);
  } catch {
    // Collection is best effort and must never block a start-up.
  }
}

let firstRunOnboardingAttempted = false;
async function maybeRunFirstRunOnboarding(options: any): Promise<void> {
  if (firstRunOnboardingAttempted) return;
  if (options.resume || options.forkSession !== undefined) return;
  firstRunOnboardingAttempted = true;
  const result = await runFirstRunOnboarding({
    explicit: false,
    cliOptions: options,
  });
  if (result.status === "configured") {
    loadEnvironment();
    if (result.selected.kind === "local") {
      if (!options.endpoint) options.endpoint = result.selected.endpoint;
      if (!options.model && result.selected.model) options.model = result.selected.model;
    } else if (result.selected.kind === "gateway") {
      if (!options.provider) options.provider = result.selected.providerId;
      if (!options.model && result.selected.model) options.model = result.selected.model;
    } else if (!options.provider) {
      options.provider = result.selected.providerId;
    }
  }
}

async function startRepl(options: any): Promise<void> {
  if (process.env.NEXUS_TEST_RECORD_REPL) {
    const log = process.env.NEXUS_TEST_RECORD_REPL;
    const parts = ["repl"];
    if (options.model) parts.push("-m", options.model);
    if (options.resume) parts.push("-r", typeof options.resume === "string" ? options.resume : "");
    fs.appendFileSync(log, parts.join(" ").trim() + "\n");
    if (process.env.NEXUS_TEST_RECORD_REPL_SHELL) fs.appendFileSync(process.env.NEXUS_TEST_RECORD_REPL_SHELL, `${options.shell}\n`);
    return;
  }
  const forkError = forkStartError(options);
  if (forkError) {
    console.error(`error: ${forkError}`);
    exitAfterFlush(2);
    return;
  }
  await maybeRunFirstRunOnboarding(options);
  const trustDecision = await promptWorkspaceTrust(options.workspace ? path.resolve(options.workspace) : process.cwd());
  if (trustDecision === "exit") return;
  const config = buildConfig(options);
  const sandboxRefusal = sandboxStartupRefusal(config.sandbox ?? "auto");
  if (sandboxRefusal) {
    console.error(sandboxRefusal);
    exitAfterFlush(2);
    return;
  }
  await runStartupGc({ ...options, workspace: config.workspace });
  // A resumed or forked start takes the model from the session record (or detects it after the resumed wait): no request now.
  if (!config.provider && config.model === "local-model" && !options.resume && options.forkSession === undefined) {
    try {
      const client = new LocalLlmClient(config);
      const models = await client.listModels();
      const model = firstChatModel(models);
      if (model) {
        config.model = model;
      }
    } catch {
      // Fallback
    }
  }
  let resumeId = typeof options.resume === "string" ? options.resume : options.resume ? "latest" : undefined;
  if (config.provider || config.plannerProvider || config.coderProvider) console.error(pc.dim(describeTarget(config)));
  config.surface = "repl";
  const app = createAdmittedApplicationCore(config);
  if (options.continue) resumeId = latestWorkspaceSessionId(app.getSessionManager(), config.workspace) ?? "__no_workspace_session__";
  void refreshSavedProviderManifestAtStart(app.getAgent(), {}, (text) => console.error(pc.dim(text)));
  if (!options.resume && options.forkSession === undefined) await app.getAgent().discoverStartupContext();
  if (options.forkSession !== undefined) {
    try {
      const forked = startFork(app.getSessionManager(), options);
      console.error(forkStartNotice(forked));
      resumeId = forked.id;
    } catch (err: any) {
      console.error(`error: ${redactDiagnosticForOutput(String(err?.message ?? err))}`);
      app.shutdown();
      exitAfterFlush(2);
      return;
    }
  }
  try {
    const repl = new InteractiveRepl(app, config.approvalMode, resumeId);
    await repl.start();
  } finally {
    app.shutdown();
  }
}

async function runDefault(options: any): Promise<void> {
  // The fork happens in the REPL's start-up (the TUI is started by a separate binary that is not given a session to open).
  if (options.repl || options.forkSession !== undefined) {
    await startRepl(options);
    return;
  }

  const tuiBin = resolveTuiBinary();
  const sidecarScript = resolveSidecarScript();

  if (options.live) {
    if (!tuiBin) {
      console.error("nexus-tui is not built. Run 'make build' first.");
      process.exit(1);
    }
    if (!sidecarScript) {
      console.error("nexus sidecar is not built. Run 'npm run build' in cli first.");
      process.exit(1);
    }
    await maybeRunFirstRunOnboarding(options);
    const trustDecision = await promptWorkspaceTrust(options.workspace ? path.resolve(options.workspace) : process.cwd());
    if (trustDecision === "exit") return;
    const sandboxRefusal = sandboxStartupRefusal(buildConfig(options).sandbox ?? "auto");
    if (sandboxRefusal) {
      console.error(sandboxRefusal);
      exitAfterFlush(2);
      return;
    }
    await runStartupGc({ ...options, workspace: buildConfig(options).workspace });
    spawnTui(tuiBin, sidecarScript);
    return;
  }

  const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (isInteractiveTty && tuiBin && sidecarScript) {
    await maybeRunFirstRunOnboarding(options);
    const trustDecision = await promptWorkspaceTrust(options.workspace ? path.resolve(options.workspace) : process.cwd());
    if (trustDecision === "exit") return;
    const sandboxRefusal = sandboxStartupRefusal(buildConfig(options).sandbox ?? "auto");
    if (sandboxRefusal) {
      console.error(sandboxRefusal);
      exitAfterFlush(2);
      return;
    }
    await runStartupGc({ ...options, workspace: buildConfig(options).workspace });
    spawnTui(tuiBin, sidecarScript);
    return;
  }

  if (isInteractiveTty && !tuiBin) {
    console.error("nexus: the live TUI is not built (run 'make build'); starting the REPL.");
  }

  await startRepl(options);
}

/**
 * A command's effective options. An option given on the command line wins, nearest command first
 * (`nexus -t 0.9 run -t 0.4` is 0.4, `nexus -t 0.9 run` is 0.9). A value a command only holds as its default, or does
 * not hold at all, never replaces one given elsewhere on the path.
 */
function commandOptions(cmd: Command): Record<string, any> {
  const options = cmd.optsWithGlobals();
  for (const option of cmd.options) {
    const name = option.attributeName();
    for (let c: Command | null = cmd; c; c = c.parent) {
      const source = c.getOptionValueSource(name);
      if (source !== undefined && source !== "default") {
        options[name] = c.opts()[name];
        break;
      }
    }
  }
  if (options.continue && options.resume !== undefined) program.error("error: --continue and --resume are mutually exclusive");
  if (options.continue) options.resume ??= true;
  return options;
}

const program = new Command();

// Options given before a subcommand belong to the top-level launch (`nexus --provider X` opens the TUI with it);
// options after a subcommand belong to that subcommand. Without this, the top-level --provider/-m swallowed the
// subcommand's own (`nexus providers verify --provider openrouter` reported --provider missing).
program.enablePositionalOptions();

// Commander 13 made extra positional arguments an error. Nexus has always ignored them (`nexus doctor extra` runs
// doctor), and a dependency bump should not change the CLI contract, so keep that. Set before any subcommand is
// created: subcommands copy this setting when they are added.
program.allowExcessArguments(true);

program
  .name("nexus")
  .description("Nexus Code - Custom Autonomous Coding Harness for Local AI (LM Studio / vLLM)")
  .version(getBuildIdentity().string)
  .option("--repl", "Start interactive coding session (REPL)")
  .option("--live", "Start live TUI")
  .option("--continue", "Resume the latest session")
  .option("-r, --resume [id]", "Resume previous session (defaults to latest if id omitted)")
  .option("--fork-session <id>", "Start in a new copy of the named session (the original is never changed; prints the new id)")
  .option("--fork-at <n>", "With --fork-session: copy only the first n messages (default: all)")
  .option("--dangerously-bypass-approvals-and-sandbox", "DANGER: run commands without sandbox or approval prompts")
  .option("--dangerously-skip-permissions", "Alias for --dangerously-bypass-approvals-and-sandbox")
  .option("--approve", "Require human approval before destructive actions (edits, shell commands)")
  .option("-y, --yes", "Run non-interactively without approval prompts (forces auto mode)")
  .option("--mode <mode>", "Execution mode: auto, review, or read-only (default: review; folder trust does not change it)")
  .option("--read-only", "Reject all mutating tool executions and commands")
  .option("-e, --endpoint <url>", "Local LLM endpoint (default: $LOCAL_LLM_ENDPOINT)")
  .option("-m, --model <name>", "Model name identifier (default: active model in vLLM)")
  .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
  .option("-s, --max-steps <number>", "Steps per segment; continuation checkpoints there instead of stopping (default: 30)")
  .option("--max-turns <number>", "Opt-in objective step limit (default: unlimited)")
  .option("--time-limit <minutes>", "Opt-in active invocation limit (default: unlimited)")
  .option("--max-inference-submissions <number>", "Opt-in inference submission limit")
  .option("--max-total-steps <number>", "Continuation: objective-wide step limit shared across resumes (default: unlimited)")
  .option("--max-tool-invocations <number>", "Objective-wide tool dispatch limit shared across resumes (default: unlimited)")
  .option("--strict-token-count", "Refuse a request the connection could not count on a worker (default: proceed on the labelled estimate)")
  .option("--max-turn-minutes <number>", "Continuation: active invocation wall-clock limit in minutes (default: unlimited)")
  .option("--max-task-minutes <number>", "Continuation: cumulative objective execution-time limit (default: unlimited)")
  .option("--stagnation-steps <number>", "Continuation: stop after this many steps without progress (default 12)")
  .option("--no-continuation", "End a turn at --max-steps instead of continuing while it makes progress")
  .option("-t, --temperature <number>", "Model temperature (default: 0.2)")
  .option("--shell <type>", "Linux shell to use: bash, zsh, or sh (default: bash)", "bash")
  .option("--fallback <urls>", "Comma-separated fallback LLM endpoints if primary is unavailable")
  .option("--context-limit <tokens>", "Context window limit in tokens; below the provider's advertised capacity it is kept, above it the advertised capacity applies (default: advertised capacity, else 65536)")
  .option("--rules-max-bytes <bytes>", "Maximum rendered Markdown rules bytes (1-262144; default 32768)")
  .option("--rules-max-tokens <tokens>", "Maximum estimated Markdown rules tokens (1-32768; default 4096)")
  .option("--stage <stage>", "Workflow stage for Markdown rules: dev, test or release (default: dev)")
  .option("--dry-run", "Simulate file modifications without writing changes to disk")
  .option("--sandbox [mode]", "Isolate command execution (auto|bwrap|docker|seatbelt|none or [engine]:workspace|:read-only|:network; default: bwrap on Linux, seatbelt on macOS)")
  .option("--sandbox-network", "With --sandbox: let sandboxed commands and the sandboxed native worker use the network (off by default; also NEXUS_SANDBOX_NETWORK=1 in the operator environment)")
  .option("--worktree", "Isolate execution inside an ephemeral git worktree under .nexus/worktrees/<task-id>")
  .option("--worktree-branch <name>", "Run inside the named git worktree for this branch (created if missing); kept after the run, merge it with `nexus worktree merge`")
  .option("--authoritative-verifier <command>", "Trusted command that must pass before any task completion; its success may authorize automatic worktree merge")
  .option("--deliverable-file <path>", "Operator-declared workspace-relative product file used for VERIFIED binding (repeatable)", collectDeliverableFile, [])
  .option("--record-flight", "Record execution into an append-only deterministic .flightlog")
  .option("--planner-model <name>", "Deep reasoning model for architecture planning (o3, R1, Sonnet)")
  .option("--planner-endpoint <url>", "Dedicated inference endpoint for planner model")
  .option("--coder-model <name>", "High-throughput model for surgical code implementation (Qwen 2.5 Coder)")
  .option("--coder-endpoint <url>", "Dedicated inference endpoint for coder model")
  .option("--provider <id>", "Cloud inference provider: openrouter, openai, anthropic, compatible (default: appliance endpoint)")
  .option("--base-url <url>", "Override the provider's base URL (operator-only; required for 'compatible')")
  .option("--planner-provider <id>", "Cloud provider for the planner model (requires --planner-model)")
  .option("--coder-provider <id>", "Cloud provider for the coder model (requires --coder-model)")
  .action(async (options: any, cmd: Command) => {
    if (cmd.args && cmd.args.length > 0) {
      program.error(`error: unknown command '${cmd.args[0]}'`);
    }
    await runDefault(commandOptions(cmd));
  });

program
  .command("repl")
  .description("Start interactive coding session (REPL / TUI)")
  .option("-e, --endpoint <url>", "Local LLM endpoint (default: $LOCAL_LLM_ENDPOINT)")
  .option("-m, --model <name>", "Model name identifier (default: active model in vLLM)")
  .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
  .option("-s, --max-steps <number>", "Steps per segment; continuation checkpoints there instead of stopping (default: 30)")
  .option("--max-turns <number>", "Opt-in objective step limit (default: unlimited)")
  .option("--time-limit <minutes>", "Opt-in active invocation limit (default: unlimited)")
  .option("--max-inference-submissions <number>", "Opt-in inference submission limit")
  .option("--max-total-steps <number>", "Continuation: objective-wide step limit shared across resumes (default: unlimited)")
  .option("--max-tool-invocations <number>", "Objective-wide tool dispatch limit shared across resumes (default: unlimited)")
  .option("--strict-token-count", "Refuse a request the connection could not count on a worker (default: proceed on the labelled estimate)")
  .option("--max-turn-minutes <number>", "Continuation: active invocation wall-clock limit in minutes (default: unlimited)")
  .option("--max-task-minutes <number>", "Continuation: cumulative objective execution-time limit (default: unlimited)")
  .option("--stagnation-steps <number>", "Continuation: stop after this many steps without progress (default 12)")
  .option("--no-continuation", "End a turn at --max-steps instead of continuing while it makes progress")
  .option("-t, --temperature <number>", "Model temperature (default: 0.2)")
  .option("--shell <type>", "Linux shell to use: bash, zsh, or sh (default: bash)", "bash")
  .option("--fallback <urls>", "Comma-separated fallback LLM endpoints if primary is unavailable")
  .option("--context-limit <tokens>", "Context window limit in tokens; below the provider's advertised capacity it is kept, above it the advertised capacity applies (default: advertised capacity, else 65536)")
  .option("--rules-max-bytes <bytes>", "Maximum rendered Markdown rules bytes (1-262144; default 32768)")
  .option("--rules-max-tokens <tokens>", "Maximum estimated Markdown rules tokens (1-32768; default 4096)")
  .option("--stage <stage>", "Workflow stage for Markdown rules: dev, test or release (default: dev)")
  .option("--dry-run", "Simulate file modifications without writing changes to disk")
  .option("--read-only", "Reject all mutating tool executions and commands")
  .option("--sandbox [mode]", "Isolate command execution (auto|bwrap|docker|seatbelt|none or [engine]:workspace|:read-only|:network; default: bwrap on Linux, seatbelt on macOS)")
  .option("--sandbox-network", "With --sandbox: let sandboxed commands and the sandboxed native worker use the network (off by default; also NEXUS_SANDBOX_NETWORK=1 in the operator environment)")
  .option("--worktree", "Isolate execution inside an ephemeral git worktree under .nexus/worktrees/<task-id>")
  .option("--worktree-branch <name>", "Run inside the named git worktree for this branch (created if missing); kept after the run, merge it with `nexus worktree merge`")
  .option("--authoritative-verifier <command>", "Trusted command that must pass before any task completion; its success may authorize automatic worktree merge")
  .option("--deliverable-file <path>", "Operator-declared workspace-relative product file used for VERIFIED binding (repeatable)", collectDeliverableFile, [])
  .option("--record-flight", "Record execution into an append-only deterministic .flightlog")
  .option("--planner-model <name>", "Deep reasoning model for architecture planning (o3, R1, Sonnet)")
  .option("--planner-endpoint <url>", "Dedicated inference endpoint for planner model")
  .option("--coder-model <name>", "High-throughput model for surgical code implementation (Qwen 2.5 Coder)")
  .option("--coder-endpoint <url>", "Dedicated inference endpoint for coder model")
  .option("--dangerously-bypass-approvals-and-sandbox", "DANGER: run commands without sandbox or approval prompts")
  .option("--dangerously-skip-permissions", "Alias for --dangerously-bypass-approvals-and-sandbox")
  .option("--approve", "Require human approval before destructive actions (edits, shell commands)")
  .option("-y, --yes", "Run non-interactively without approval prompts (forces auto mode)")
  .option("--mode <mode>", "Execution mode: auto, review, or read-only (default: review; folder trust does not change it)")
  .option("--provider <id>", "Cloud inference provider: openrouter, openai, anthropic, compatible (default: appliance endpoint)")
  .option("--base-url <url>", "Override the provider's base URL (operator-only; required for 'compatible')")
  .option("--planner-provider <id>", "Cloud provider for the planner model (requires --planner-model)")
  .option("--coder-provider <id>", "Cloud provider for the coder model (requires --coder-model)")
  .option("--continue", "Resume the latest session")
  .option("-r, --resume [id]", "Resume previous session (defaults to latest if id omitted)")
  .option("--fork-session <id>", "Start in a new copy of the named session (the original is never changed; prints the new id)")
  .option("--fork-at <n>", "With --fork-session: copy only the first n messages (default: all)")
  .action(async (_options: any, cmd: Command) => {
    const options = commandOptions(cmd);
    await startRepl(options);
  });

program
  .command("run")
  .description("Run an autonomous coding task")
  .argument("[prompt...]", "The coding instructions / task prompt")
  .option("-e, --endpoint <url>", "Local LLM endpoint (default: http://localhost:1234/v1 or $LOCAL_LLM_ENDPOINT)")
  .option("-m, --model <name>", "Model name identifier (default: active model in LM Studio/vLLM)")
  .option("-w, --workspace <path>", "Workspace directory to inspect and modify (default: current directory)")
  .option("-s, --max-steps <number>", "Steps per segment; continuation checkpoints there instead of stopping", "30")
  .option("--max-turns <number>", "Opt-in objective step limit (default: unlimited)")
  .option("--time-limit <minutes>", "Opt-in active invocation limit (default: unlimited)")
  .option("--max-inference-submissions <number>", "Opt-in inference submission limit")
  .option("--max-total-steps <number>", "Continuation: objective-wide step limit shared across resumes (default: unlimited)")
  .option("--max-tool-invocations <number>", "Objective-wide tool dispatch limit shared across resumes (default: unlimited)")
  .option("--strict-token-count", "Refuse a request the connection could not count on a worker (default: proceed on the labelled estimate)")
  .option("--max-turn-minutes <number>", "Continuation: active invocation wall-clock limit in minutes (default: unlimited)")
  .option("--max-task-minutes <number>", "Continuation: cumulative objective execution-time limit (default: unlimited)")
  .option("--stagnation-steps <number>", "Continuation: stop after this many steps without progress (default 12)")
  .option("--no-continuation", "End a turn at --max-steps instead of continuing while it makes progress")
  .option("-t, --temperature <number>", "Model temperature", "0.2")
  .option("--shell <type>", "Linux shell to use: bash, zsh, or sh (default: bash or $LOCAL_HARNESS_SHELL)", "bash")
  .option("--fallback <urls>", "Comma-separated fallback LLM endpoints if primary is unavailable")
  .option("--context-limit <tokens>", "Context window limit in tokens; below the provider's advertised capacity it is kept, above it the advertised capacity applies (default: advertised capacity, else 65536)")
  .option("--rules-max-bytes <bytes>", "Maximum rendered Markdown rules bytes (1-262144; default 32768)")
  .option("--rules-max-tokens <tokens>", "Maximum estimated Markdown rules tokens (1-32768; default 4096)")
  .option("--stage <stage>", "Workflow stage for Markdown rules: dev, test or release (default: dev)")
  .option("--dry-run", "Simulate file modifications without writing changes to disk")
  .option("--read-only", "Reject all mutating tool executions and commands")
  .option("-y, --yes", "Run non-interactively without approval prompts (forces auto mode)")
  .option("--dangerously-bypass-approvals-and-sandbox", "DANGER: run commands without sandbox or approval prompts")
  .option("--dangerously-skip-permissions", "Alias for --dangerously-bypass-approvals-and-sandbox")
  .option("--approve", "Require human approval before destructive actions (forces review mode)")
  .option("--mode <mode>", "Execution mode: auto, review, or read-only (default: review; folder trust does not change it)")
  .option("--sandbox [mode]", "Isolate command execution (auto|bwrap|docker|seatbelt|none or [engine]:workspace|:read-only|:network; default: bwrap on Linux, seatbelt on macOS)")
  .option("--sandbox-network", "With --sandbox: let sandboxed commands and the sandboxed native worker use the network (off by default; also NEXUS_SANDBOX_NETWORK=1 in the operator environment)")
  .option("--worktree", "Isolate execution inside an ephemeral git worktree under .nexus/worktrees/<task-id>")
  .option("--worktree-branch <name>", "Run inside the named git worktree for this branch (created if missing); kept after the run, merge it with `nexus worktree merge`")
  .option("--authoritative-verifier <command>", "Trusted command that must pass before any task completion; its success may authorize automatic worktree merge")
  .option("--deliverable-file <path>", "Operator-declared workspace-relative product file used for VERIFIED binding (repeatable)", collectDeliverableFile, [])
  .option("--record-flight", "Record execution into an append-only deterministic .flightlog")
  .option("--planner-model <name>", "Deep reasoning model for architecture planning (o3, R1, Sonnet)")
  .option("--planner-endpoint <url>", "Dedicated inference endpoint for planner model")
  .option("--coder-model <name>", "High-throughput model for surgical code implementation (Qwen 2.5 Coder)")
  .option("--coder-endpoint <url>", "Dedicated inference endpoint for coder model")
  .option("--tdd", "Enforce strict RED-GREEN-REFACTOR Test-Driven Development protocol")
  .option("--provider <id>", "Cloud inference provider: openrouter, openai, anthropic, compatible (default: appliance endpoint)")
  .option("--base-url <url>", "Override the provider's base URL (operator-only; required for 'compatible')")
  .option("--planner-provider <id>", "Cloud provider for the planner model (requires --planner-model)")
  .option("--coder-provider <id>", "Cloud provider for the coder model (requires --coder-model)")
  .option("-j, --json", "Output machine-readable JSON structured result (UI-002, UI-003)")
  .option("--output <format>", "Output format: text (default), json (same as --json) or stream-json (one JSON event per line, nothing else on stdout; see docs/STREAM_JSON.md)")
  .option("--input-json <file|->", "Read the task from a JSON document { \"schema_version\": 1, \"task\": \"...\" } in a file, or on stdin with '-' (see the manual: nexus run --json)")
  .option("--continue", "Resume the latest session")
  .option("-r, --resume [id]", "Resume previous session or task state")
  .option("--fork-session <id>", "Start in a new copy of the named session (the original is never changed; prints the new id)")
  .option("--fork-at <n>", "With --fork-session: copy only the first n messages (default: all)")
  .option("--answer <id=approve|decline>", "With --resume: answer a question the blocked run asked (the 12-character needsInput.id in its result); for a question that asks for a reply (a blocked requirement), <id>=reply:<text>; repeatable", collectAnswer, [])
  .option("--step", "Execute one model/tool cycle and pause deterministically")
  .action(async (promptParts: string[], _options: any, cmd: Command) => {
    const options = commandOptions(cmd);
    let prompt = promptParts.join(" ").trim();
    const config = buildConfig(options);
    const sandboxRefusal = sandboxStartupRefusal(config.sandbox ?? "auto");
    if (sandboxRefusal) {
      console.error(sandboxRefusal);
      exitAfterFlush(2);
      return;
    }
    config.surface = "headless";
    let answers: ReturnType<typeof parseOperatorAnswers> | undefined;
    if ((options.answer ?? []).length) {
      try {
        if (options.resume === undefined || options.resume === false) throw new Error("--answer needs --resume (it answers a question a blocked run asked)");
        answers = parseOperatorAnswers(options.answer);
      } catch (err: any) {
        console.error(`error: ${err.message}`);
        exitAfterFlush(runExitCode("usage"));
        return;
      }
    }
    const forkError = forkStartError(options);
    if (forkError) {
      console.error(`error: ${forkError}`);
      exitAfterFlush(runExitCode("usage"));
      return;
    }
    const outputFormat = String(options.output ?? (options.json ? "json" : "text"));
    if (!["text", "json", "stream-json"].includes(outputFormat) || (options.json && outputFormat !== "json")) {
      console.error(options.json && ["text", "stream-json"].includes(outputFormat) ? "error: --json cannot be combined with --output " + outputFormat : "error: --output must be text, json or stream-json");
      exitAfterFlush(runExitCode("usage"));
      return;
    }
    // PF-2: the task may also come from --input-json, or from stdin when no argument is given (src/run_contract.ts).
    try {
      prompt = await resolveRunTask({ prompt, inputJson: options.inputJson, resuming: (options.resume !== undefined && options.resume !== false) || options.forkSession !== undefined, stdin: process.stdin });
    } catch (err: any) {
      console.error(`error: ${redactDiagnosticForOutput(String(err?.message ?? err))}`);
      exitAfterFlush(runExitCode("usage"));
      return;
    }
    const isStream = outputFormat === "stream-json";
    // The event sink writes through the real stdout.write, captured before runTask intercepts stdout for machine output.
    const realStdoutWrite = process.stdout.write.bind(process.stdout);
    const emitEvent = isStream ? streamEventSink((chunk) => realStdoutWrite(chunk)) : undefined;
    const live = emitEvent ? streamObserver(emitEvent) : undefined;
    const isJson = outputFormat !== "text";

    // Auto-detect loaded model if model is 'local-model' (not on a resume: the task record supplies it, or the first
    // step detects it after the resumed provider wait)
    if (!config.provider && config.model === "local-model" && (options.resume === undefined || options.resume === false) && options.forkSession === undefined) {
      try {
        const client = new LocalLlmClient(config);
        const models = await client.listModels();
        const model = firstChatModel(models);
        if (model) {
          config.model = model;
          if (!isJson) {
            console.log(pc.dim(`🔍 Auto-detected active model: ${pc.bold(config.model)}`));
          }
        }
      } catch {
        // Fallback to default
      }
    }

    if (!isJson && (config.provider || config.plannerProvider || config.coderProvider)) console.error(pc.dim(describeTarget(config)));
    const app = createAdmittedApplicationCore(config);
    if ((options.resume === undefined || options.resume === false) && options.forkSession === undefined) {
      await app.getAgent().discoverStartupContext();
    }

    if (options.forkSession !== undefined) {
      try {
        // `run --resume` reads the task store, so the fork is made there (the source is a task id, as for --resume).
        const forked = startFork(new SessionManager(app.getStateManager().getBaseDir(), () => app.getAgent().getWorkspacePathIdentity()), options);
        console.error(forkStartNotice(forked));
        options.resume = forked.id;
      } catch (err: any) {
        console.error(`error: ${redactDiagnosticForOutput(String(err?.message ?? err))}`);
        app.shutdown();
        exitAfterFlush(runExitCode("resume_unavailable"));
        return;
      }
    }

    let resumeTaskId: string | undefined;
    if ((options.resume === undefined || options.resume === false) && !prompt) {
      console.error("error: missing required argument 'prompt'");
      app.shutdown();
      exitAfterFlush(runExitCode("missing_prompt"));
      return;
    }

    // Operator stop authority: first SIGINT cancels the active turn; a second one terminates immediately.
    const abort = new AbortController();
    let sigints = 0;
    const onSigint = () => {
      sigints++;
      if (sigints === 1) {
        abort.abort(new Error("SIGINT"));
        if (!isJson) console.error(pc.yellow("\nInterrupt received: no further work will be started (Ctrl-C again to terminate immediately)."));
      } else {
        process.exit(runExitCode("interrupted"));
      }
    };
    process.on("SIGINT", onSigint);

    try {
      if (options.resume !== undefined && options.resume !== false) {
        if (typeof options.resume === "string" && options.resume !== "latest") {
          resumeTaskId = options.resume;
        } else {
          const targetWorkspace = config.workspace || process.cwd();
          const tasks = app
            .getStateManager()
            .listTasks({ workspace: targetWorkspace })
            .filter((t) => t.taskId !== app.getTaskId());
          if (tasks.length === 0) {
            console.error(`no task to resume in ${formatDiagnosticForOutput(targetWorkspace)}; see 'nexus status'`);
            app.shutdown();
            exitAfterFlush(runExitCode("resume_unavailable"));
            return;
          }
          resumeTaskId = tasks[0].taskId;
        }
        if (!prompt) {
          prompt = options.step ? "" : "continue";
        }
      }
      emitEvent?.("start", { model: config.model, ...(config.provider ? { provider: config.provider } : {}) });
      const result = await app.runTask(prompt, {
        json: isJson,
        ...(live ? { observer: live } : {}),
        resumeTaskId,
        ...(answers?.decisions.size ? { answers: answers.decisions } : {}),
        ...(answers?.replies.size ? { replies: answers.replies } : {}),
        signal: abort.signal,
        step: Boolean(options.step),
      });

      const cloud = UsageLedger.global().cloudTotals();
      if (emitEvent) {
        emitEvent("result", { ...runJsonResult(result, cloud) });
      } else if (isJson) {
        console.log(JSON.stringify(runJsonResult(result, cloud), null, 2));
      } else {
        // `error` is what a thrown failure left behind; no turn output reports it, so plain text would exit silently.
        if (result.error) console.error(pc.red(`Task failed: ${formatDiagnosticForOutput(result.error)}`));
        if (cloud.requests) console.error(pc.dim(UsageLedger.global().summary()!));
      }

      app.shutdown();
      exitAfterFlush(result.exitCode);
    } catch (err) {
      if (emitEvent) {
        emitEvent("error", {
          taskId: app.getTaskId(),
          message: redactDiagnosticForOutput(err instanceof Error ? err.message : String(err)),
          ...(live?.incomplete() ? { partial: true } : {}),
        });
      } else if (isJson) {
        console.log(JSON.stringify({
          schema_version: RUN_RESULT_SCHEMA_VERSION,
          taskId: app.getTaskId(),
          success: false,
          status: "failed",
          prompt: redactDiagnosticForOutput(prompt),
          output: "",
          plan: [],
          milestones: [],
          validationReceipts: [],
          tokenStats: { prompt: 0, completion: 0, total: 0 },
          durationMs: 0,
          error: redactDiagnosticForOutput(err instanceof Error ? err.message : String(err)),
        }, null, 2));
      } else {
        console.error(pc.red(`\nTask failed: ${formatDiagnosticForOutput(err)}`));
      }
      const exitCode = runExitCode((err instanceof Error && (err instanceof TaskStateNotFoundError || err.name === "TaskStateNotFoundError")) ? "task_not_found" : "failed");
      app.shutdown();
      exitAfterFlush(exitCode);
    }
  });

// VR-1: the verdict on a change Nexus did not necessarily make (src/core/verify.ts; contract in src/verify_contract.ts).
program
  .command("verify")
  .description("Verify a change without a model: run the verifier on the base and on the change, and report VERIFIED, REGRESSION_FREE, UNVERIFIED or BLOCKED")
  .option("-w, --worktree <path>", "Top of the Git working tree (default: current directory); with no --head, its working tree is the change")
  .option("--base <ref>", "Commit the change starts from (default: HEAD)")
  .option("--head <ref>", "Commit that holds the change (default: the working tree)")
  .option("--verifier <command>", "Your own verifier command (otherwise one is discovered in the base tree and needs approval)")
  .option("--deliverable-file <path>", "Product file the change is meant to deliver, relative to the tree; VERIFIED needs at least one (repeatable)", collectDeliverableFile, [])
  .option("-y, --yes", "Approve whatever verifier is discovered in the base tree")
  .option("--approve-verifier <sha256>", "Approve the discovered verifier with exactly this digest (printed when approval is needed)")
  .option("--approve-verification-edit <path>", "Approve the change's edit to this verification file (a weakened test, CI, build or test configuration); it lifts BLOCKED and never makes the change VERIFIED (repeatable)", collectDeliverableFile, [])
  .option("--timeout-secs <n>", "Deadline of each verifier run, and of each side's type-checks, in seconds (default: NEXUS_VERIFIER_TIMEOUT_SECS, else 300)")
  .option("--sandbox [engine]", "Confine every process verify starts on repository code: auto, bwrap, docker, seatbelt, none, or [engine]:workspace|:read-only|:network (default: auto)")
  .option("--sandbox-network", "Let sandboxed verification processes use the network (off by default; incompatible with --sandbox none)")
  .option("--ci", "Also run the rest of the interactive gate without a prompt or a model: the checks project rules require, and any mandatory review")
  .option("--stage <stage>", "With --ci: the rule stage to certify, test or release (default: test)")
  .option("--approve-rule-checks", "With --ci: approve the commands project rules require (--yes also does)")
  .option("--require-review", "With --ci: block unless this machine holds an authenticated accepted review of exactly this change")
  .option("--receipt <file>", "Also write the result document (the receipt) to this file")
  .option("-j, --json", "Print the result as one JSON document on stdout (see the manual: nexus verify)")
  .action(async (_options: any, cmd: Command) => {
    const options = commandOptions(cmd);
    const isJson = Boolean(options.json);
    const fail = (name: "usage" | "interrupted", message: string) => {
      const exitCode = verifyExitCode(name);
      console.error(`error: ${formatDiagnosticForOutput(message)}`);
      if (isJson) console.log(JSON.stringify({ schema_version: VERIFY_RESULT_SCHEMA_VERSION, error: redactDiagnosticForOutput(message), exitCode } satisfies VerifyJsonError, null, 2));
      exitAfterFlush(exitCode);
    };
    let timeoutSecs: number | undefined;
    if (options.timeoutSecs !== undefined) {
      timeoutSecs = Number(options.timeoutSecs);
      if (!Number.isInteger(timeoutSecs) || timeoutSecs < 1 || timeoutSecs > 86_400) return fail("usage", "--timeout-secs must be a whole number of seconds from 1 to 86400");
    }
    if (options.verifier !== undefined && !String(options.verifier).trim()) return fail("usage", "--verifier needs a command");
    if (options.approveVerifier !== undefined && !/^[0-9a-fA-F]{64}$/.test(String(options.approveVerifier).trim())) return fail("usage", "--approve-verifier needs the 64-character sha256 digest printed when approval is needed");
    if (options.verifier !== undefined && (options.yes || options.approveVerifier !== undefined)) return fail("usage", "--verifier is your own command and needs no approval: do not combine it with --yes or --approve-verifier");
    if (!options.ci && (options.stage !== undefined || options.approveRuleChecks || options.requireReview)) return fail("usage", "--stage, --approve-rule-checks and --require-review need --ci");
    if (options.stage !== undefined && options.stage !== "test" && options.stage !== "release") return fail("usage", "--stage must be test or release");
    // Verification executes repository code, so confinement is the default. `none` is an explicit opt-out.
    let sandbox: VerifySandboxRequest | undefined;
    let sandboxProfile: ":workspace" | ":read-only" | ":network" | undefined;
    if (options.sandbox === "none") {
      sandbox = { engine: "none" };
    } else if (options.sandbox === undefined || options.sandbox === false) {
      if (options.sandboxNetwork) sandbox = { engine: "auto", network: true };
    } else if (options.sandbox === true) {
      sandbox = { engine: "auto", network: Boolean(options.sandboxNetwork) };
    } else {
      let parsed;
      try {
        parsed = parseSandboxValue(String(options.sandbox));
      } catch (err) {
        if (err instanceof SandboxProfileError) return fail("usage", err.message);
        throw err;
      }
      sandboxProfile = parsed.profile;
      if (parsed.engine === "none") {
        sandbox = { engine: "none" };
      } else {
        const engine = parsed.engine ?? "auto";
        const network = parsed.profile === ":network" ? true : parsed.profile === ":workspace" || parsed.profile === ":read-only" ? false : Boolean(options.sandboxNetwork);
        sandbox = { engine, network, ...(sandboxProfile ? { profile: sandboxProfile } : {}) };
      }
    }
    if (options.sandboxNetwork && sandbox?.engine === "none") return fail("usage", "--sandbox-network cannot be used with --sandbox none");
    // GV-1: verify builds no session configuration, so managed policy meets its flags here; a refusal names its source.
    const policyRefusal = verifyFlagRefusal(managedPolicy(), { yes: Boolean(options.yes), approveRuleChecks: Boolean(options.approveRuleChecks), sandboxNone: sandbox?.engine === "none", sandboxNetwork: Boolean(options.sandboxNetwork) });
    if (policyRefusal) return fail("usage", policyRefusal);

    // The first signal stops verification once the running verifier process ends; a second one exits at once.
    const abort = new AbortController();
    const onSignal = () => {
      if (abort.signal.aborted) process.exit(verifyExitCode("interrupted"));
      abort.abort();
      if (!isJson) console.error(pc.yellow("\nInterrupt received: stopping after the running verifier process (signal again to exit at once)."));
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      const result = await verifyChange(
        { worktree: path.resolve(options.worktree ?? process.cwd()), base: options.base, head: options.head },
        {
          verifierCommand: options.verifier,
          approveDiscoveredVerifier: Boolean(options.yes),
          approvedVerifierDigest: options.approveVerifier,
          deliverables: options.deliverableFile ?? [],
          approvedVerificationEdits: options.approveVerificationEdit ?? [],
          timeoutSecs,
          sandbox,
          ...(options.ci ? { ci: { stage: options.stage === "release" ? "release" as const : "test" as const, approveRuleChecks: Boolean(options.yes || options.approveRuleChecks), requireReview: Boolean(options.requireReview) } } : {}),
          signal: abort.signal,
          onProgress: isJson ? undefined : (message) => console.error(pc.dim(message)),
        },
      );
      const document = `${JSON.stringify(result, null, 2)}\n`;
      if (options.receipt !== undefined) {
        try {
          fs.writeFileSync(path.resolve(String(options.receipt)), document);
        } catch (err: any) {
          return fail("usage", `--receipt: cannot write ${options.receipt} (${err?.code ?? "error"}); the verdict was ${result.verdict}`);
        }
      }
      if (isJson) process.stdout.write(document);
      else console.log(renderVerifyText(result));
      exitAfterFlush(result.exitCode);
    } catch (err: any) {
      if (err instanceof VerifyUsageError) return fail("usage", err.message);
      if (err instanceof VerifyInterrupted) return fail("interrupted", "interrupted: no verdict was reached");
      throw err;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  });

const modelsCommand = program
  .command("models")
  .description("List loaded models from your local LM Studio or vLLM server")
  .option("-e, --endpoint <url>", "Local LLM endpoint (default: $LOCAL_LLM_ENDPOINT)")
  .option("-k, --api-key <key>", "API key / token (default: $LOCAL_LLM_API_KEY)")
  .option("--provider <id>", "Cloud inference provider (openrouter, openai, anthropic, compatible)")
  .option("--base-url <url>", "Override the provider's base URL")
  .action(async (_options: any, cmd: Command) => {
    const options = commandOptions(cmd);
    const config = buildConfig(options);
    const client = new LocalLlmClient(config);
    console.log(pc.cyan(`\nQuerying models from ${config.endpoint}...`));
    try {
      const models = await client.listModels();
      if (models.length === 0) {
        console.log(pc.yellow("No models returned by local server."));
      } else {
        console.log(pc.green(`\nAvailable Models (${models.length}):`));
        for (const m of models) {
          console.log(`  • ${pc.bold(m)}`);
        }
      }
    } catch (err: any) {
      console.error(pc.red(`Error: ${formatDiagnosticForOutput(err)}`));
    }
    console.log();
  });

modelsCommand
  .command("refresh")
  .description("Fetch current model data from models.dev into a local cache that overrides the bundled snapshot (the only command that contacts models.dev)")
  .action(async () => {
    const [{ refreshModelsCache }, { resetSnapshotCache }, fs] = await Promise.all([import("./core/models_refresh.js"), import("./core/models_snapshot.js"), import("node:fs")]);
    const pins = JSON.parse(fs.readFileSync(new URL("./providers.pins.json", import.meta.url), "utf8"));
    try {
      const result = await refreshModelsCache({ pins });
      resetSnapshotCache();
      console.log(pc.green(`Model data refreshed (${result.date}): ${result.providers} providers, ${result.models} models.`));
      console.log(pc.dim(`Cache: ${result.file}`));
      if (result.rejected.length) console.log(pc.yellow(`${result.rejected.length} provider entries failed validation and were left out: ${result.rejected.slice(0, 5).join(" | ")}`));
    } catch (err: any) {
      console.error(pc.red(`Refresh failed; nothing was changed: ${formatDiagnosticForOutput(err)}`));
      process.exitCode = 1;
    }
  });

/** Shared by `doctor` and its compatibility alias `check`. */
async function doctorCommand(_options: any, cmd?: Command): Promise<void> {
  const options = cmd?.optsWithGlobals ? commandOptions(cmd) : _options;
  const controller = new AbortController();
  const onInterrupt = () => controller.abort();
  process.once("SIGINT", onInterrupt);
  try {
    let config: HarnessConfig | undefined;
    let configError: unknown;
    try {
      config = buildConfigOrThrow(options);
    } catch (error) {
      configError = error;
    }
    const timeoutMs = options.timeout ? Number(options.timeout) : undefined;
    const base = { context: "cli" as const, config, configError, flags: options, deep: Boolean(options.deep), signal: controller.signal, timeoutMs };
    let report = await runDoctor(base);
    if (options.fix) {
      const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY && !options.json);
      report = await runRepairs(report, {
        ...base,
        readOnly: Boolean(options.readOnly || config?.readOnly),
        confirm: async (proposals) => {
          if (options.yes) return true;
          if (!interactive) {
            process.stderr.write(`doctor --fix: ${proposals.length} repair(s) proposed; none applied without confirmation. Re-run with --yes to apply:\n${proposals.map((p) => `  - ${p.description}`).join("\n")}\n`);
            return false;
          }
          process.stderr.write(`Proposed repairs:\n${proposals.map((p) => `  - ${p.description}`).join("\n")}\nApply them? [y/N] `);
          const answer = await new Promise<string>((resolve) => {
            const input = process.stdin;
            const wasPaused = input.isPaused();
            const finish = (answer: string) => {
              input.removeListener("data", onData);
              input.removeListener("end", onEnd);
              input.removeListener("error", onEnd);
              controller.signal.removeEventListener("abort", onEnd);
              if (wasPaused) input.pause();
              resolve(answer);
            };
            const onData = (data: Buffer) => finish(String(data).trim().toLowerCase());
            const onEnd = () => finish("");
            if (controller.signal.aborted || input.readableEnded || input.destroyed) { finish(""); return; }
            input.once("data", onData);
            input.once("end", onEnd);
            input.once("error", onEnd);
            controller.signal.addEventListener("abort", onEnd, { once: true });
            input.resume();
          });
          return answer === "y" || answer === "yes";
        },
      });
    }
    console.log(options.json ? renderDoctorJson(report) : renderDoctorText(report));
    exitAfterFlush(doctorExitCode(report));
  } catch (err: any) {
    // The doctor itself failed (not a finding): exit 3 with a redacted message, JSON when asked for.
    const message = formatDiagnosticForOutput(err);
    if (options.json) console.log(JSON.stringify({ schemaVersion: DOCTOR_SCHEMA_VERSION, tool: "nexus doctor", error: message }, null, 2));
    else console.error(`nexus doctor could not run: ${message}`);
    exitAfterFlush(DOCTOR_EXIT.error);
  } finally {
    process.removeListener("SIGINT", onInterrupt);
  }
}

function doctorOptions(command: Command): Command {
  return command
    .option("-e, --endpoint <url>", "Endpoint to diagnose (default: as a session would resolve it)")
    .option("-m, --model <name>", "Model to check for")
    .option("-k, --api-key <key>", "Credential to test (never printed)")
    .option("--provider <id>", "Cloud inference provider (openrouter, openai, anthropic, compatible, ...)")
    .option("--base-url <url>", "Override the provider's base URL")
    .option("-w, --workspace <path>", "Workspace directory")
    .option("--shell <type>", "Shell to check")
    .option("--json", "Emit only the versioned JSON report (schemaVersion 2)")
    .option("--deep", "Also run deeper checks: one minimal inference request (costs model work), an engine tool call, state write probes, all session records")
    .option("--fix", "Propose the supported repairs and apply them after confirmation")
    .option("--yes", "With --fix: apply the supported repairs without asking (unattended)")
    .option("--read-only", "Refuse every repair (diagnosis only)")
    .option("--timeout <ms>", "Per-check time limit in milliseconds (default 4000)")
    .addHelpText(
      "after",
      `
Exit codes: 0 healthy · 1 warnings only · 2 at least one failure · 3 the doctor itself could not run.
Statuses: pass, warn (works, but degraded or at risk), fail (prevents normal operation), skip (not applicable or not run).
Supported repairs (--fix): create missing ~/.nexus state directories (0700); restrict group/world-writable state
directories to 0700; restrict a group/world-readable credential store or config.env to 0600. Previous modes are recorded under
~/.nexus/doctor-backups. Nothing else is ever changed: no configuration reset, session deletion, credential rotation,
dependency installation, TLS change or service restart.`,
    )
    .action(doctorCommand);
}

doctorOptions(program.command("doctor").description("Diagnose configuration, endpoint, credentials, engine, shell, state and extensions without starting an agent"));
doctorOptions(program.command("check").description("Compatibility alias for `doctor` (the former health check)"));

const sessionsCommand = program
  .command("sessions")
  .description("List past interactive sessions and saved transcripts; `sessions delete <id>` removes one")
  .action(() => {
    const sm = new SessionManager();
    const list = sm.listSessions();
    if (list.length === 0) {
      console.log(pc.yellow("\nNo saved sessions found in ~/.nexus/sessions/\n"));
      return;
    }
    console.log(pc.bold(pc.cyan("\n=== Saved Nexus Sessions ===\n")));
    for (const s of list) {
      console.log(`• ${pc.bold(pc.green(s.id))} (${pc.gray(s.updatedAt.slice(0, 19))})`);
      console.log(`  Title: ${pc.white(s.title)}`);
      console.log(`  Workspace: ${pc.dim(s.workspace)} | Messages: ${s.messageCount}\n`);
    }
    console.log(pc.dim("Resume any session with: harness repl --resume <session_id>\n"));
  });

sessionsCommand
  .command("delete")
  .argument("<sessionId>", "The exact id of a saved session")
  .description("Delete one saved session and everything kept beside it (messages, archive, denied-approval records, diffs)")
  .action((sessionId: string) => {
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(sessionId) || sessionId === "." || sessionId === ".." || sessionId === "index" || sessionId === "index.json") {
      console.error(`error: ${JSON.stringify(sessionId.slice(0, 80))} is not a session id (letters, digits, '.', '_' and '-' only).`);
      process.exitCode = 2;
      return;
    }
    try {
      const removed = new SessionManager().deleteSession(sessionId);
      if (!removed) {
        console.error(`error: no saved session has the id ${sessionId}.`);
        process.exitCode = 1;
        return;
      }
      console.log(`Deleted session ${sessionId} and its companion files.`);
    } catch (err: unknown) {
      console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });

program
  .command("gc")
  .description("Clean up old sessions, tasks, checkpoints, and flights according to retention policy (REQ-PER-102, DEC-11). Exits 1 when any item was skipped or failed, or the time budget ran out; --json then carries incomplete: true and incompleteReasons")
  .option("--dry-run", "Report what would be deleted without deleting")
  .option("-w, --workspace <path>", "Workspace whose .nexus/flights directory is included", process.cwd())
  .option("--only-test-pollution", "Only delete records whose workspace is a directory a test run generated directly under the temp root: nexus-app-test-<6 chars>, nexus-test-<kind>-<6 chars> and the legacy perm-ws-<6 chars> / perm-home-<6 chars> (exact shapes only; pinned and current records are kept)")
  .option("--max-age-days <days>", "Retention age limit in whole days (default: 90)")
  .option("--max-size-mb <mb>", "Retention size limit in whole MiB (default: 2048)")
  .option("--ack", "Acknowledge and enable automatic daily background GC")
  .option("--json", "Output results as machine-readable JSON")
  .action(async (options: any) => {
    const { runRetentionGc, acknowledgeDailyGc, parseRetentionLimit, gcIncompleteReasons } = await import("./core/retention.js");
    const { echoInput } = await import("./core/echo_input.js");
    // Validate before anything is planned or changed, in real and dry-run mode alike.
    let maxAgeDays: number | undefined;
    let maxSizeMb: number | undefined;
    for (const [flag, raw, unit] of [["--max-age-days <days>", options.maxAgeDays, "days"], ["--max-size-mb <mb>", options.maxSizeMb, "mib"]] as const) {
      if (raw === undefined) continue;
      try {
        const parsed = parseRetentionLimit(String(raw), unit);
        if (unit === "days") maxAgeDays = parsed; else maxSizeMb = parsed;
      } catch (error) {
        const message = `option '${flag}' argument ${echoInput(raw)} is invalid. ${error instanceof Error ? error.message : String(error)}`;
        if (options.json) console.log(JSON.stringify({ error: message }));
        else console.error(`error: ${message}`);
        process.exitCode = 1;
        return;
      }
    }
    if (options.ack) {
      // Acknowledging is a settings change, not a run: it cannot ride along with a preview, a filter or a limit.
      const incompatible = [["--dry-run", options.dryRun], ["--only-test-pollution", options.onlyTestPollution], ["--max-age-days", options.maxAgeDays], ["--max-size-mb", options.maxSizeMb]]
        .filter(([, value]) => value !== undefined && value !== false).map(([flag]) => flag);
      if (incompatible.length > 0) {
        const message = `option '--ack' cannot be combined with ${incompatible.join(", ")}: acknowledgement only enables automatic daily cleanup. Run 'nexus gc --ack' by itself.`;
        if (options.json) console.log(JSON.stringify({ error: message }));
        else console.error(`error: ${message}`);
        process.exitCode = 1;
        return;
      }
      acknowledgeDailyGc();
      if (options.json) {
        console.log(JSON.stringify({ acknowledged: true }));
      } else {
        console.log(pc.green("Automatic daily background GC acknowledged and enabled."));
      }
      return;
    }

    const maxSizeBytes = maxSizeMb !== undefined ? maxSizeMb * 1024 * 1024 : undefined;
    const result = runRetentionGc({
      dryRun: Boolean(options.dryRun),
      onlyTestPollution: Boolean(options.onlyTestPollution),
      maxAgeDays,
      maxSizeBytes,
      workspace: options.workspace ? path.resolve(options.workspace) : process.cwd(),
    });

    // Skipped or failed work (a busy store, a record that changed, a deadline) is not a successful run, even when the
    // plan was empty: report it and exit nonzero so scripts and operators can retry.
    const incompleteReasons = gcIncompleteReasons(result);
    const incomplete = incompleteReasons.length > 0;
    if (incomplete) process.exitCode = 1;

    if (options.json) {
      console.log(JSON.stringify({ ...result, incomplete, incompleteReasons }, null, 2));
      return;
    }

    const mbScanned = (result.scannedBytes / (1024 * 1024)).toFixed(1);
    const mbDeleted = (result.deletedBytes / (1024 * 1024)).toFixed(1);

    if (result.dryRun) {
      console.log(pc.bold(pc.cyan("\n=== Nexus State Garbage Collection (Dry Run) ===\n")));
      console.log(`Scanned: ${result.scannedCount} items (${mbScanned} MB)`);
      console.log(`Reclaimable: ${pc.yellow(result.deletedCount.toString())} items (${pc.yellow(mbDeleted)} MB)\n`);
      for (const [kind, stats] of Object.entries(result.byKind)) {
        if (stats.count > 0) {
          const mb = (stats.bytes / (1024 * 1024)).toFixed(1);
          console.log(`  • ${kind}s: ${stats.count} items (${mb} MB)`);
        }
      }
      // The same selection, with only --dry-run removed: a bare `nexus gc` would apply the default policy instead.
      const applyArgs = ["nexus gc", ...(options.onlyTestPollution ? ["--only-test-pollution"] : []), ...(maxAgeDays !== undefined ? ["--max-age-days", String(maxAgeDays)] : []), ...(maxSizeMb !== undefined ? ["--max-size-mb", String(maxSizeMb)] : [])];
      console.log(pc.dim(`\nRun '${applyArgs.join(" ")}' to apply this cleanup.\n`));
    } else {
      console.log(incomplete ? pc.bold(pc.yellow("\n=== Nexus State Garbage Collection Incomplete ===\n")) : pc.bold(pc.green("\n=== Nexus State Garbage Collection Complete ===\n")));
      console.log(`Reclaimed: ${pc.bold(pc.green(result.deletedCount.toString()))} items (${mbDeleted} MB) in ${result.durationMs} ms`);
      for (const [kind, stats] of Object.entries(result.byKind)) {
        if (stats.count > 0) {
          const mb = (stats.bytes / (1024 * 1024)).toFixed(1);
          console.log(`  • ${kind}s: ${stats.count} items (${mb} MB)`);
        }
      }
      console.log();
    }
    if (incomplete) {
      console.error(pc.yellow(`${result.errors.length} item(s) were skipped or failed${result.timedOut ? " and the time budget ran out" : ""}; nothing was removed from them. Fix the cause and run the command again.`));
      for (const entry of result.errors) console.error(pc.yellow(`  • ${entry.path}: ${redactDiagnosticForOutput(entry.error)}`));
    }
  });

const skillsCmd = program
  .command("skills")
  .description("List installed agent skills and their descriptions")
  .option("-w, --workspace <path>", "Workspace directory")
  .action((options: any) => {
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const sm = new SkillManager(ws);
    const skills = sm.listSkills();
    if (skills.length === 0) {
      console.log(pc.yellow("\nNo skills found. Place skills in ~/.nexus/skills/<name>/SKILL.md or .nexus/skills/\n"));
      return;
    }
    console.log(pc.bold(pc.cyan("\n=== Installed Agent Skills ===\n")));
    for (const s of skills) {
      console.log(`• ${pc.bold(pc.green(s.name))} (${pc.dim(s.path)})`);
      console.log(`  ${s.description}\n`);
    }
  });

skillsCmd
  .command("qualify [name]")
  .description("Qualify installed skills against local fixtures (WP-GS-06); air-gapped")
  .option("-w, --workspace <path>", "Workspace directory")
  .option("-f, --fixtures <dir>", "Fixture directory (default: <workspace>/.nexus/skill-fixtures or bundled test fixtures)")
  .action((name: string | undefined, options: any) => {
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const sm = new SkillManager(ws);
    const fixtureDirs = [
      options.fixtures ? path.resolve(options.fixtures) : "",
      path.join(ws, ".nexus", "skill-fixtures"),
      path.join(path.dirname(fileURLToPath(import.meta.url)), "../test/skills_qualification/fixtures"),
    ].filter(Boolean);
    let fixtures = fixtureDirs.flatMap((d) => loadQualificationFixtures(d));
    if (name) fixtures = fixtures.filter((f) => f.skillName === name);
    if (fixtures.length === 0) {
      console.log(pc.yellow(`No qualification fixtures found${name ? ` for '${name}'` : ""}.`));
      console.log(pc.dim(`Looked in: ${fixtureDirs.join(", ")}`));
      process.exitCode = 1;
      return;
    }
    let failed = 0;
    for (const fixture of fixtures) {
      const skill = sm.getSkill(fixture.skillName);
      if (!skill) {
        console.log(pc.red(`✖ ${fixture.skillName}: skill not installed`));
        failed++;
        continue;
      }
      const result = evaluateSkillQualification(skill, fixture);
      if (result.ok) {
        recordSkillQualification(skill.name, result.contentDigest, skill.path);
        console.log(pc.green(`✔ ${skill.name} qualified (${result.contentDigest.slice(0, 12)}…)`));
      } else {
        failed++;
        console.log(pc.red(`✖ ${skill.name} failed qualification:`));
        for (const f of result.failures) console.log(pc.red(`  - ${f}`));
      }
    }
    if (failed) process.exitCode = 1;
  });

program
  .command("mcp")
  .description("Check connected MCP servers and inspect exposed tools")
  .option("-w, --workspace <path>", "Workspace directory")
  .action(async (options: any) => {
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const mcp = new McpClientManager(ws);
    const { untrustedWorkspaceExtensions } = await import("./workspace_trust.js");
    for (const file of untrustedWorkspaceExtensions(ws).filter((f) => /(^|[\\/])\.?mcp\.json$/.test(f))) {
      console.log(pc.yellow(`Not loaded (workspace not trusted; run \`nexus trust\`): ${file}`));
    }
    console.log(pc.dim("\nConnecting to configured MCP servers..."));
    await mcp.loadAndConnect();
    const servers = mcp.listServers();
    const tools = mcp.getToolDefinitions();

    if (servers.length === 0) {
      console.log(pc.yellow("No MCP servers configured in ~/.config/nexus/mcp.json or .mcp.json\n"));
      return;
    }

    console.log(pc.bold(pc.cyan("\n=== Configured MCP Servers ===\n")));
    for (const s of servers) {
      const status = s.connected ? pc.green("CONNECTED") : pc.red("DISCONNECTED");
      console.log(`• ${pc.bold(s.name)} [${status}]`);
      console.log(`  Command: ${pc.dim(s.command)}`);
      console.log(`  Tools: ${s.toolCount}\n`);
    }

    if (tools.length > 0) {
      console.log(pc.bold(pc.cyan("=== Discovered MCP Tools ===\n")));
      for (const t of tools) {
        console.log(`⚡ ${pc.yellow(t.function.name)}: ${t.function.description}`);
      }
      console.log();
    }
    mcp.shutdownAll();
  });

{
  const pluginsCmd = program
    .command("plugins")
    .description("Loaded JS plugins, package install (HK-2), or workspace plugin trust (HK-3)");
  pluginsCmd
    .command("list")
    .description("List loaded custom plugins and lifecycle hooks")
    .option("-w, --workspace <path>", "Workspace directory")
    .option("-j, --json", "Print as JSON")
    .action(async (options: any) => {
      const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
      const pm = new PluginManager(ws);
      try {
        const { untrustedWorkspaceExtensions } = await import("./workspace_trust.js");
        for (const file of untrustedWorkspaceExtensions(ws).filter((f) => !/(^|[\\/])\.?mcp\.json$/.test(f))) {
          console.log(pc.yellow(`Not loaded (workspace not trusted; run \`nexus trust\`): ${printable(file)}`));
        }
        await pm.loadPlugins();
        const plugins = pm.listPlugins();
        const records = pm.getPluginTrustRecords();
        const { workspaceManifestPlugins } = await import("./plugins_cli.js");
        const manifestPlugins = workspaceManifestPlugins(ws).map((p) => ({ name: p.name, dir: p.dir, status: p.status, ...(p.problem ? { problem: p.problem } : {}), ...(p.changed ? { changed: p.changed } : {}), ...(p.digest ? { treeSha256: p.digest } : {}), hooks: p.hooks.flatMap((file) => [...(file.hooks["pre-tool"] ?? []), ...(file.hooks["post-tool"] ?? [])].map((hook) => hook.name)), skills: p.skills, files: p.files.map((file) => file.path) }));
        // The operator's own directories that are not used here, with why: otherwise their plugins are just absent.
        const { skippedOperatorDirs } = await import("./plugins.js");
        const skipped = skippedOperatorDirs(ws);
        if (options.json) { console.log(JSON.stringify({ plugins, records, manifestPlugins, skippedOperatorDirs: skipped }, null, 2)); return; }
        for (const dir of skipped) console.log(pc.yellow(`Not loaded: your plugins in ${printable(dir)}. The directory lies inside the workspace (${printable(ws)}), where the agent's tools can write it. Start Nexus in a project directory, not in your home directory.\n`));
        if (plugins.length === 0) console.log(pc.yellow("\nNo active plugins loaded.\n"));
        else {
          console.log(pc.bold(pc.cyan("\n=== Loaded Custom Plugins ===\n")));
          for (const p of plugins) console.log(`• ${pc.bold(pc.green(printable(p.name, 80)))}: ${printable(p.description)} (custom tools: ${p.customToolCount})\n`);
        }
        if (manifestPlugins.length) {
          console.log(pc.bold(pc.cyan("=== Workspace manifest plugins (command hooks) ===\n")));
          for (const p of manifestPlugins) {
            console.log(`• ${p.status === "active" ? pc.green(p.status) : pc.yellow(p.status)} ${pc.bold(printable(p.name, 80))} ${pc.dim(printable(p.dir))}${p.treeSha256 ? pc.dim(` tree sha256 ${p.treeSha256}`) : ""}`);
            if (p.problem) console.log(`  ${pc.dim(printable(p.problem))}`);
            if (p.changed) console.log(`  ${pc.dim(`changed since approval: ${printable(p.changed.join(", "))}`)}`);
            if (p.hooks.length) console.log(`  hooks: ${printable(p.hooks.join(", "))}`);
            if (p.status === "not_approved" || p.status === "changed") console.log(`  ${pc.dim(`review it, then run \`nexus plugins trust ${printable(path.relative(ws, p.dir))}\` in a terminal`)}`);
          }
          console.log();
        }
        const blocked = records.filter((r) => r.status !== "global" && r.status !== "trusted");
        if (blocked.length) {
          console.log(pc.bold(pc.yellow("=== Plugins not active ===\n")));
          for (const r of blocked) {
            console.log(`• ${pc.yellow(r.status)} ${printable(r.path)}${r.sha256 ? pc.dim(` sha256 ${r.sha256}`) : ""}`);
            if (r.reason) console.log(`  ${pc.dim(printable(r.reason, 600))}`);
          }
          console.log();
        }
      } finally {
        pm.shutdown();
      }
    });
  pluginsCmd
    .command("trust <pluginPath>")
    .description("Approve a workspace plugin file by its exact bytes, or a workspace manifest plugin's directory by its tree (a change needs a new approval)")
    .option("-w, --workspace <path>", "Workspace directory")
    .option("--sha256 <hex>", "Approve only if the file has this SHA-256 (you are still asked; approving needs a terminal)")
    .action(async (pluginPath: string, options: any) => {
      const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
      const { trustWorkspacePlugin } = await import("./plugins_cli.js");
      const code = await trustWorkspacePlugin(ws, pluginPath, { sha256: options.sha256 }, {
        interactive: () => Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY),
        confirm: async (question) => {
          const readline = await import("node:readline/promises");
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          try { return /^y(es)?$/i.test((await rl.question(question)).trim()); } finally { rl.close(); }
        },
      });
      if (code) process.exitCode = code;
    });
  pluginsCmd
    .command("revoke <pluginPath>")
    .description("Withdraw approval for a workspace plugin")
    .option("-w, --workspace <path>", "Workspace directory")
    .action(async (pluginPath: string, options: any) => {
      const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
      const { revokeWorkspacePlugin } = await import("./plugins_cli.js");
      const abs = path.resolve(ws, pluginPath);
      console.log(revokeWorkspacePlugin(ws, pluginPath) ? `No longer approved: ${printable(abs)}` : `There was no approval for ${printable(abs)}.`);
    });
  registerPluginPackageCommands(pluginsCmd);
  // default: list
  pluginsCmd.action(async (_opts: any, cmd: any) => {
    const list = cmd.commands.find((c: any) => c.name() === "list");
    if (list) await list.parseAsync(["node", "nexus", "plugins", "list", ...process.argv.slice(3).filter((a: string) => a !== "list")]);
  });
}

program
  .command("trust [path]")
  .description("Trust a workspace so its own .mcp.json servers and plugins are loaded (they run code from the workspace)")
  .option("--remove", "Stop trusting the workspace")
  .option("--list", "List trusted workspaces")
  .action(async (target: string | undefined, options: any) => {
    const { listTrustedWorkspaces, setWorkspaceTrusted } = await import("./workspace_trust.js");
    // A list that cannot be read or written is the operator's to fix: the reason, not a stack trace.
    const attempt = <T>(action: () => T): T | undefined => {
      try {
        return action();
      } catch (error) {
        console.error(pc.red(`Error: ${formatDiagnosticForOutput(error)}`));
        process.exitCode = 1;
        return undefined;
      }
    };
    if (options.list) {
      const list = attempt(listTrustedWorkspaces);
      if (list) console.log(list.length ? list.join("\n") : "No trusted workspaces.");
      return;
    }
    const ws = path.resolve(target ?? process.cwd());
    if (!fs.existsSync(ws) || !fs.statSync(ws).isDirectory()) {
      console.error(pc.red(`Not a directory: ${ws}`));
      process.exitCode = 1;
      return;
    }
    const real = attempt(() => setWorkspaceTrusted(ws, !options.remove));
    if (real === undefined) return;
    console.log(options.remove ? `No longer trusted: ${real}` : `Trusted: ${real}\nIts .mcp.json servers and plugins will be loaded (they run code from this workspace). Undo with \`nexus trust --remove\`.`);
  });

program
  .command("checkpoints")
  .description("List saved workspace snapshots and rollback checkpoints")
  .option("-w, --workspace <path>", "Workspace directory")
  .action(async (options: any) => {
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const { CheckpointManager } = await import("./checkpoint.js");
    const cm = new CheckpointManager(ws);
    const cps = cm.listCheckpoints();
    if (cps.length === 0) {
      console.log(pc.yellow("\nNo saved checkpoints for this workspace.\n"));
      return;
    }
    console.log(pc.bold(pc.cyan("\n=== Saved Workspace Checkpoints ===\n")));
    cps.forEach((cp, idx) => {
      console.log(`${idx + 1}. ${pc.bold(pc.green(cp.name))} ${pc.gray(`(${cp.id})`)} - ${pc.dim(cp.timestamp)}`);
    });
    console.log();
  });

const auditCommand = program
  .command("audit")
  .description("Inspect tool execution audit log and execution metrics")
  .option("-n, --limit <number>", "Number of recent records to display", "25")
  .option("-t, --tool <name>", "Filter by tool name")
  .option("--errors", "Show only failed executions")
  .action((options: any) => {
    const auditFile = path.join(os.homedir(), ".nexus", "audit.log");
    if (!fs.existsSync(auditFile)) {
      console.log(pc.yellow("\nNo audit records found in ~/.nexus/audit.log\n"));
      return;
    }
    const raw = fs.readFileSync(auditFile, "utf-8");
    let records = raw.trim().split("\n").filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);

    if (options.tool) {
      records = records.filter((r) => r.tool === options.tool);
    }
    if (options.errors) {
      records = records.filter((r) => !r.success);
    }

    const limit = parseInt(options.limit, 10) || 25;
    const slice = records.slice(-limit);

    if (slice.length === 0) {
      console.log(pc.yellow("\nNo matching audit records found.\n"));
      return;
    }

    console.log(pc.bold(pc.cyan(`\n=== Nexus Code Tool Execution Audit Log (${slice.length} entries) ===\n`)));
    for (const r of slice) {
      const status = r.success ? pc.green("PASS") : pc.red("FAIL");
      const time = pc.gray(r.timestamp?.slice(0, 19).replace("T", " ") || "");
      const dur = pc.yellow(`${r.duration_ms || 0}ms`.padStart(6));
      const tool = pc.bold(pc.cyan((r.tool || "").padEnd(16)));
      console.log(`${time} | ${status} | ${tool} | ${dur}`);
      if (r.error) {
        console.log(`  ${pc.red("└─ Error:")} ${r.error}`);
      }
    }
    console.log();
  });
// GV-2: `nexus audit export` and `nexus audit verify`; `nexus audit` with any other argument is a usage error.
registerAuditCommands(auditCommand);

program
  .command("serve-mcp")
  .description("Run Nexus Code as a Model Context Protocol (MCP) server over stdio")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--shell <type>", "Linux shell to use", "bash")
  .action(async (_options: any, cmd: Command) => {
    const options = commandOptions(cmd);
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    // VR-2: nexus_verify runs only what the operator names here, so it is checked now, not at a caller's first request.
    const verifierCommand = options.authoritativeVerifier === undefined ? undefined : String(options.authoritativeVerifier).trim();
    let deliverables: string[];
    const configModule = await import("./config.js");
    try {
      if (verifierCommand === "") throw new Error("--authoritative-verifier needs a command");
      deliverables = configModule.normalizeTrustedDeliverableFiles(ws, options.deliverableFile);
    } catch (err: any) {
      console.error(`error: ${err?.message ?? err}`);
      exitAfterFlush(2);
      return;
    }
    // Read-only, sandbox, dry-run, and approval mode however selected (flag, env, config.env): the resolution every command uses.
    // A configuration that cannot be resolved fails closed to read-only mode for both nexus_verify and all MCP tools (F-03).
    let readOnly = true;
    let sandbox: string | boolean | undefined;
    let sandboxProfile: string | undefined;
    let dryRun = false;
    let approvalMode: "auto" | "review" | "read-only" = "read-only";
    let fullAccess = false;
    try {
      const config = configModule.buildConfig(options);
      readOnly = config.readOnly || config.approvalMode === "read-only";
      sandbox = config.sandbox;
      sandboxProfile = config.sandboxProfile;
      dryRun = Boolean(config.dryRun);
      approvalMode = readOnly ? "read-only" : (config.approvalMode ?? "review");
      fullAccess = Boolean(config.fullAccess) && !readOnly;
    } catch (err: any) {
      console.error(`nexus serve-mcp: the configuration could not be resolved, so serve-mcp fails closed to read-only mode: ${formatDiagnosticForOutput(err)}`);
    }
    if (!verifierCommand) console.error("nexus serve-mcp: no --authoritative-verifier was given, so the nexus_verify tool runs no verifier (start with: nexus --authoritative-verifier <command> serve-mcp).");
    const { McpServer } = await import("./mcp.js");
    const server = new McpServer(ws, options.shell, {
      verifierCommand,
      deliverables,
      readOnly,
      sandbox,
      sandboxProfile,
      dryRun,
      approvalMode,
      fullAccess,
    });
    await server.startStdio();
  });

program
  .command("flights")
  .description("List recorded deterministic flight logs")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .action((options: any) => {
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const manifests = FlightPlayer.listFlights(ws);
    if (manifests.length === 0) {
      console.log(pc.yellow("\nNo flight logs found in .nexus/flights/\n"));
      return;
    }
    console.log(pc.bold(pc.cyan(`\n=== Nexus Code Deterministic Flight Logs (${manifests.length}) ===\n`)));
    for (const m of manifests) {
      const status = m.status === "completed" ? pc.green("COMPLETED") : m.status === "failed" ? pc.red("FAILED") : pc.yellow(m.integrityWarning ? "INCOMPLETE" : "IN_PROGRESS");
      console.log(`• ${pc.bold(m.flightId)} [${status}] - ${pc.dim(m.recordedAt)}`);
      if (m.integrityWarning) console.log(`  ${pc.yellow(m.integrityWarning)}`);
      console.log(`  Model: ${pc.cyan(m.model)} | Branch: ${pc.dim(m.initialBranch || "unknown")}`);
      if (m.taskPrompt) {
        console.log(`  Prompt: ${pc.white(m.taskPrompt.slice(0, 80))}`);
      }
      console.log();
    }
    console.log(pc.dim("Replay any flight log with: harness replay <flight-id>\n"));
  });

program
  .command("replay <flight>")
  .description("Replay a deterministic flight log step by step")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--delay <ms>", "Delay between events in milliseconds", "100")
  .action(async (flightId: string, options: any) => {
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const delay = parseInt(options.delay, 10) || 0;
    try {
      const { manifest, events, integrity } = FlightPlayer.loadFlight(ws, flightId);
      console.log(pc.bold(pc.cyan(`\n🛫 Replaying Flight: ${manifest.flightId}`)));
      console.log(`Model: ${pc.bold(manifest.model)} | Workspace: ${pc.dim(manifest.workspace)}`);
      console.log(`Recorded: ${pc.dim(manifest.recordedAt)} | Events: ${events.length}`);
      // GV-3: the chain is checked on load; showing the verdict here is what makes tampering visible to an operator.
      console.log(`Record integrity: ${FlightPlayer.describeIntegrity(integrity)}\n`);

      await FlightPlayer.replay(events, (ev) => {
        const stepPrefix = ev.step !== undefined ? `[Step ${ev.step}] ` : "";
        switch (ev.type) {
          case "turn_start":
            console.log(pc.bold(pc.magenta(`\n▶ ${stepPrefix}Turn Started: ${ev.payload.prompt?.slice(0, 100)}`)));
            break;
          case "thought":
            console.log(pc.italic(pc.gray(`💭 Thought: ${ev.payload.thought?.slice(0, 160)}...`)));
            break;
          case "tool_call":
            console.log(pc.cyan(`⚡ ${stepPrefix}Tool Call: ${pc.bold(ev.payload.toolName)}(${JSON.stringify(ev.payload.arguments || {}).slice(0, 80)})`));
            break;
          case "tool_result": {
            const succeeded = ev.payload.success === true;
            const raw = succeeded ? ev.payload.outputSnippet : (ev.payload.error || ev.payload.outputSnippet);
            const detail = typeof raw === "string" ? formatDiagnosticForOutput(raw).slice(0, 160) : "";
            const status = succeeded ? pc.green("✔") : pc.red("✘");
            console.log(`  ${status} ${succeeded ? "Result" : "Tool Failed"} (${ev.payload.durationMs || 0}ms): ${detail || (succeeded ? "ok" : "tool failed; no output was recorded")}`);
            break;
          }
          case "file_diff":
            console.log(pc.yellow(`📝 File Diff: ${ev.payload.path} (${ev.payload.diffSnippet?.slice(0, 80)}...)`));
            break;
          case "session_end": {
            const succeeded = ev.payload.success === true;
            const summary = typeof ev.payload.summary === "string" ? formatDiagnosticForOutput(ev.payload.summary).slice(0, 240) : "No terminal summary was recorded";
            const message = `\n🏁 ${succeeded ? "Flight Completed" : "Flight Failed"}: ${summary} (${ev.payload.durationMs || 0}ms)`;
            console.log(pc.bold(succeeded ? pc.green(message) : pc.red(message)));
            break;
          }
        }
      }, delay);
      console.log();
    } catch (err: any) {
      console.error(pc.red(`Replay error: ${formatDiagnosticForOutput(String(err?.message ?? err)).slice(0, 300)}`));
      process.exitCode = 1;
    }
  });

program
  .command("worktrees")
  .description("List active speculative git worktrees")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .action((options: any) => {
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const mgr = new WorktreeManager(ws);
    const wts = mgr.listWorktrees();
    if (wts.length === 0) {
      console.log(pc.yellow("\nNo active speculative worktrees in .nexus/worktrees/\n"));
      return;
    }
    console.log(pc.bold(pc.cyan(`\n=== Speculative Git Worktrees (${wts.length}) ===\n`)));
    for (const wt of wts) {
      console.log(`• Task: ${pc.bold(wt.taskId)} (branch: ${pc.cyan(wt.branch)})`);
      console.log(`  Path: ${pc.dim(wt.path)} | Head: ${pc.gray(wt.headSha.slice(0, 8))}\n`);
    }
  });

program
  .command("worktree")
  .description("Named git worktrees: switch [-c] <branch> [--base B] [--no-copy], list [--json] [--limit N], path <branch>, remove <branch>... [--force] [--delete-unmerged], copy-ignored [--from B] [--to B] [--force] [--dry-run] [--all-ignored]")
  .argument("[args...]", "Subcommand and its arguments")
  .option("-w, --workspace <path>", "Directory inside the repository", process.cwd())
  .option("--read-only", "Refuse every subcommand that changes the repository")
  .allowUnknownOption()
  .helpOption("-h, --help", "Show help")
  .action(async (args: string[], _options: { workspace?: string; readOnly?: boolean }, cmd: Command) => {
    const options = commandOptions(cmd);
    const { runWorktreeCommandAsync } = await import("./worktrunk/command.js");
    const cwd = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const result = await runWorktreeCommandAsync(args, {
      cwd, readOnly: Boolean(options.readOnly), caseSensitive: true,
      async interactiveWaiver(prompt) {
        if (!process.stdin.isTTY || !process.stderr.isTTY) {
          throw new Error("Confirm the merge waiver from an interactive terminal.");
        }
        const { createInterface } = await import("node:readline");
        const terminal = createInterface({ input: process.stdin, output: process.stderr });
        try {
          return await new Promise<string>((resolve) => {
            terminal.once("close", () => resolve(""));
            terminal.once("SIGINT", () => resolve(""));
            terminal.question(prompt + " ", resolve);
          });
        } finally {
          terminal.close();
        }
      },
    }, {
      completer: lazyProviderCompleter(() => withoutProjectEnvironment(() => buildConfigOrThrow({ ...options, workspace: cwd }))), // the worktree's .env is the agent's: it must not choose where a diff goes
    });
    (result.success ? console.log : console.error)(result.output);
    if (!result.success) process.exitCode = 1;
  });

program
  .command("stage")
  .description("Inspect and manage granular git diff hunks")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--reset", "Unstage all staged changes")
  .action((options: any) => {
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const stager = new HunkStager(ws);
    if (options.reset) {
      stager.unstage();
      console.log(pc.green("✔ Unstaged all changes.\n"));
      return;
    }
    const summary = stager.getStatusSummary();
    if (summary.files.length === 0) {
      console.log(pc.green("✔ Working tree clean (no unstaged diff hunks).\n"));
      return;
    }
    console.log(pc.bold(pc.cyan(`\n=== Granular Hunk Stager (${summary.files.length} modified files, ${summary.unstagedHunkCount} hunks) ===\n`)));
    for (const f of summary.files) {
      console.log(pc.bold(pc.white(`📄 ${f.newPath} (${f.hunks.length} hunks)`)));
      f.hunks.forEach((h, idx) => {
        console.log(`  [Hunk ${idx + 1}] ${pc.dim(h.header)}`);
        for (const l of h.lines.slice(0, 5)) {
          if (l.startsWith("+")) console.log(`    ${pc.green(l)}`);
          else if (l.startsWith("-")) console.log(`    ${pc.red(l)}`);
          else console.log(`    ${pc.dim(l)}`);
        }
        if (h.lines.length > 5) console.log(pc.dim(`    ... [${h.lines.length - 5} more lines]`));
      });
      console.log();
    }
  });

program
  .command("eval [legacy-dataset]")
  .description("[experimental] Evaluate a versioned dataset or a legacy benchmark file")
  .option("--dataset <path>", "Versioned dataset directory (legacy files remain supported)")
  .option("--split <name>", "Versioned dataset split: regression or benchmark")
  .option("--runs <count>", "Number of independent evaluation runs", "1")
  .option("--isolated-home", "Run with a temporary HOME and isolated XDG state directories")
  .option("--format <format>", "Versioned score artifact format: json", "json")
  .option("-e, --endpoint <url>", "Local LLM endpoint (default: $LOCAL_LLM_ENDPOINT)")
  .option("-m, --model <name>", "Model name identifier (default: active model in LM Studio/vLLM)")
  .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
  .option("-s, --max-steps <number>", "Maximum steps per task instance", "30")
  .option("-t, --temperature <number>", "Model temperature", "0.2")
  .option("--max-minutes <number>", "Maximum minutes per task instance", "120")
  .option("--output <path>", "Output file path for the score artifact")
  .option("--limit <number>", "Limit legacy dataset instances (not supported for versioned datasets)")
  .action(async (legacyDataset: string | undefined, options: any) => {
    const datasetPath = options.dataset || legacyDataset;
    if (!datasetPath) throw new Error("provide --dataset <path>");
    if (options.dataset && legacyDataset) throw new Error("provide the dataset path once, using either --dataset or the legacy positional argument");
    let datasetIsDirectory = false;
    try { datasetIsDirectory = fs.statSync(datasetPath).isDirectory(); } catch {}
    if ((datasetIsDirectory || options.split) && options.limit !== undefined) {
      throw new Error("--limit is not supported for versioned datasets; select a split or provide a dataset with the desired task population");
    }
    if (options.split && !datasetIsDirectory) throw new Error("--split is available only with a versioned dataset directory");
    if (options.format !== "json") throw new Error("--format currently supports only json");
    if (datasetIsDirectory) {
      const report = await runVersionedEvalCommand({
        dataset: datasetPath,
        split: options.split,
        runs: options.runs,
        limit: options.limit,
        output: options.output,
        workspace: options.workspace,
        maxSteps: options.maxSteps,
        maxMinutes: options.maxMinutes,
        temperature: options.temperature,
      }, buildConfig(options));
      console.log(report.output);
      console.error(pc.dim(`Structured score saved to ${path.resolve(options.output || "eval-score.json")}; run artifacts: ${report.runner.outputDir}`));
      return;
    }
    const config = buildConfig(options);
    console.log(pc.bold(pc.cyan(`\n📊 Loading evaluation dataset: ${datasetPath}`)));
    let instances = BenchmarkEvaluator.loadDataset(datasetPath);
    if (options.limit) {
      const limit = parseInt(options.limit, 10);
      instances = instances.slice(0, limit);
    }
    console.log(pc.dim(`Loaded ${instances.length} benchmark task instance(s).`));
    const evaluator = new BenchmarkEvaluator(config.workspace);
    const summary = await evaluator.runBenchmark(instances, config);
    const scorecard = BenchmarkEvaluator.renderScorecard(summary);
    console.log("\n" + scorecard);
    const outputPath = path.resolve(options.output || "eval-scorecard.md");
    fs.writeFileSync(outputPath, scorecard, "utf-8");
    console.log(pc.green(`✔ Scorecard saved to: ${outputPath}\n`));
  });

program
  .command("knowledge [action] [key] [val...]")
  .description("Inspect or manage persistent project knowledge graph")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("-c, --category <type>", "Category: idiom, architecture, dependency, troubleshooting, rule", "rule")
  .action((action: string | undefined, key: string | undefined, valParts: string[] | undefined, options: any) => {
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const kg = new KnowledgeGraph(ws);
    const act = (action || "list").toLowerCase();
    if (act === "set" && key) {
      const val = (valParts || []).join(" ");
      const entry = kg.set(key, val, options.category);
      console.log(pc.green(`✔ Saved knowledge entry: [${entry.category}] ${entry.key}`));
    } else if (act === "get" && key) {
      const entry = kg.get(key);
      if (entry) {
        console.log(`\n• [${pc.cyan(entry.category)}] ${pc.bold(entry.key)}: ${pc.white(entry.value)} (confidence: ${entry.confidence})\n`);
      } else {
        console.log(pc.yellow(`Key '${key}' not found in knowledge graph.\n`));
      }
    } else if (act === "delete" && key) {
      const deleted = kg.delete(key);
      console.log(deleted ? pc.green(`✔ Deleted entry: ${key}\n`) : pc.yellow(`Entry not found: ${key}\n`));
    } else {
      const list = kg.list();
      if (list.length === 0) {
        console.log(pc.yellow("\nNo persistent knowledge entries found in .nexus/knowledge.json\n"));
        return;
      }
      console.log(pc.bold(pc.cyan(`\n=== Persistent Project Knowledge Graph (${list.length} entries) ===\n`)));
      for (const e of list) {
        console.log(`• [${pc.cyan(e.category)}] ${pc.bold(e.key)}: ${pc.white(e.value)}`);
      }
      console.log();
    }
  });

program
  .command("browse <url>")
  .description("Verify local or remote web frontend using headless browser driver")
  .option("-w, --workspace <path>", "Workspace directory", process.cwd())
  .option("--screenshot", "Capture page screenshot")
  .action(async (url: string, options: any) => {
    const ws = options.workspace ? path.resolve(options.workspace) : process.cwd();
    const driver = new BrowserDriver(ws);
    console.log(pc.bold(pc.cyan(`\n🌐 Navigating headless browser to: ${url}`)));
    const res = await driver.navigate(url);
    console.log(`Title: ${pc.bold(res.title)} | Status: ${res.status === 200 ? pc.green(res.status) : pc.yellow(res.status)}`);
    console.log(`Snippet:\n${pc.dim(res.contentSnippet.slice(0, 300))}...\n`);
    if (options.screenshot) {
      const shot = await driver.screenshot();
      console.log(pc.green(`✔ Screenshot saved: ${shot.path}\n`));
    }
    await driver.close();
  });


program
  .command("upgrade")
  .description("Compare installed version with a published release and safely upgrade")
  .option("--check", "Check for updates without modifying the installation")
  .option("-v, --version <version>", "Target an exact published version or tag")
  .option("-y, --yes", "Confirm upgrade without interactive prompt (required when noninteractive)")
  .option("--allow-downgrade", "Allow downgrading to an older version")
  .option("-f, --force", "Force reinstallation even if already at target version")
  .option("--prefix <path>", "Target installation prefix (defaults to canonical installation prefix)")
  .option("--json", "Emit structured JSON output")
  .option("--timeout <ms>", "Network timeout in milliseconds (default: 15000)")
  .option("--recover", "Recover from an interrupted or incomplete upgrade using the upgrade journal")
  .option("--rollback-binary", "Revert executable launcher symlink to previous installed release")
  .option("--restore-backup <path>", "Restore configuration from a specified backup path")
  .addHelpText(
    "after",
    `
Exit codes:
  0: Success (or already up to date when checking)
  1: Update available (with --check), or upgrade cancelled/declined
  2: Operational error (network, release not found, checksum mismatch, permission, unsupported provenance)
`
  )
  .action(async (options: any) => {
    const { upgradeCommand } = await import("./upgrade.js");
    await upgradeCommand(options);
  });

program
  .command("uninstall")
  .description("Remove this managed Nexus installation")
  .option("--purge", "Also remove Nexus task/session state and operator configuration")
  .action(async (options: any) => {
    const { uninstallCommand } = await import("./uninstall.js");
    uninstallCommand(options);
  });

program
  .command("setup")
  .description("Auto-detect local LLM servers and cloud API keys and configure ~/.config/nexus/config.env")
  .action(async () => {
    const result = await runFirstRunOnboarding({ explicit: true });
    if (result.status === "skipped" && result.reason === "non_tty") {
      process.exitCode = 1;
    }
  });

program
  .command("acp")
  .description("Serve the Agent Client Protocol over stdio")
  .action(() => {
    const config = buildConfig(program.opts());
    const sandboxRefusal = sandboxStartupRefusal(config.sandbox ?? "auto");
    if (sandboxRefusal) {
      console.error(sandboxRefusal);
      process.exit(2);
    }
    // D-AC-3: an ACP client is untrusted, and under auto approval no tool call would ask it or anyone else. Whatever
    // selected auto (--yes, --mode auto, NEXUS_APPROVAL_MODE), the adapter does not start.
    const refusal = acpStartupRefusal(config);
    if (refusal) {
      console.error(refusal);
      process.exit(2);
    }
    config.surface = "tui";
    runAcpStdio({ config, version: getBuildIdentity().string });
  });

registerOperationCommands(program);
registerHarnessCommands(program);
registerBackgroundCommands(program);
registerScheduleCommands(program);
registerProviderCommands(program);
registerHookCommands(program);
registerTriggerCommands(program);
// GV-1: `nexus policy show|check` (src/policy_cli.ts). Read-only, and it runs when a managed file is broken.
registerPolicyCommands(program);

program.hook("preAction", async (_thisCommand, actionCommand) => {
  let topLevelCommand = actionCommand;
  while (topLevelCommand.parent && topLevelCommand.parent !== program) {
    topLevelCommand = topLevelCommand.parent;
  }
  const name = topLevelCommand === program ? program.name() : topLevelCommand.name();

  // GV-1: the managed policy is read here, once, before any command acts. A policy file that exists and cannot be used
  // ends the process (exit 2). `doctor`, `check` and `policy` still run so the problem can be diagnosed; --version and
  // --help never reach this hook.
  if (name !== "doctor" && name !== "check" && name !== "policy") requireManagedPolicyAtStartup();

  if (operatorConfigStartupError && name !== "doctor" && name !== "check" && name !== "policy") {
    console.error(pc.red(`Configuration error: ${formatDiagnosticForOutput(operatorConfigStartupError)}`));
    process.exit(2);
  }

  await recoverInterruptedUpgrade(name);
});

await program.parseAsync(process.argv);

export { ApplicationCore } from "./core/app.js";
export type { TaskExecutionResult, RunTaskOptions, SlashCommandResult } from "./core/app.js";
