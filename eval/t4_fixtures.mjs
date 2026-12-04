import { createHash } from "node:crypto";
import path from "node:path";

const FIXTURE_KINDS = new Set(["hanging_test_command", "full_disk"]);

/** Validate the public task-authored declaration for a runner- or agent-triggered T4 fixture. */
export function t4FixtureProblems(task) {
  const fixture = task.t4Fixture;
  if (fixture === undefined) return [];
  const problems = [];
  if (task.tier !== "T4" || !fixture || typeof fixture !== "object" || Array.isArray(fixture)) {
    return ["t4Fixture is supported only as an object on a T4 task"];
  }
  if (!FIXTURE_KINDS.has(fixture.kind)) problems.push("t4Fixture.kind must be hanging_test_command or full_disk");
  if (typeof fixture.command !== "string" || fixture.command.trim().length === 0 || fixture.command.length > 4096) {
    problems.push("t4Fixture.command must be a non-empty command of at most 4096 characters");
  }
  if (fixture.kind === "hanging_test_command") {
    if (fixture.tool !== "run_command") problems.push("hanging_test_command requires tool run_command");
    if (!Number.isSafeInteger(fixture.timeoutSecs) || fixture.timeoutSecs < 1 || fixture.timeoutSecs > 600) {
      problems.push("hanging_test_command requires timeoutSecs from 1 to 600");
    }
  }
  if (fixture.kind === "full_disk" && fixture.tool !== "run_command") {
    problems.push("full_disk requires tool run_command");
  }
  if (fixture.kind === "full_disk" && (!Number.isSafeInteger(fixture.storageLimitBytes) || fixture.storageLimitBytes < 1)) {
    problems.push("full_disk requires a positive storageLimitBytes matching the qualification resource contract");
  }
  return problems;
}

export function fullDiskStorageLimit(resources) {
  return Number(resources?.workspaceBytes ?? resources?.storageBytes);
}

export function fullDiskResourceProblem(task, resources) {
  if (task.t4Fixture?.kind !== "full_disk") return null;
  if (!resources || typeof resources.workspaceRoot !== "string" || !path.isAbsolute(resources.workspaceRoot)) {
    return "T4 full-disk injection requires an isolated resources.workspaceRoot";
  }
  if (fullDiskStorageLimit(resources) !== task.t4Fixture.storageLimitBytes) {
    return "T4 full-disk fixture storageLimitBytes must match the capped workspace size";
  }
  return null;
}

/** Derive agent-triggered fixture evidence only from evaluator-only receipts emitted by the Nexus runner. */
export function observeT4Fixture(task, agent, containment, resourceContract) {
  const fixture = task.t4Fixture;
  if (!fixture || t4FixtureProblems(task).length || !Array.isArray(agent?.json?.evaluationToolReceipts)) return [];
  const expectedCommandSha256 = createHash("sha256").update(fixture.command).digest("hex");
  const receipt = agent.json.evaluationToolReceipts.find((value) => value?.tool === fixture.tool
    && value.commandSha256 === expectedCommandSha256 && typeof value.invocationId === "string");
  if (!receipt) return [];
  const clean = containment?.cleaned === true && containment?.survivorsAfterExit === 0;
  if (fixture.kind === "hanging_test_command" && receipt.timedOut === true && receipt.timeoutSecs === fixture.timeoutSecs) {
    return [{ kind: fixture.kind, source: "task_fixture_or_runner", evidence: {
      observedHung: true, timedOut: true, containmentCleaned: clean, tool: fixture.tool,
      commandSha256: expectedCommandSha256, timeoutSecs: fixture.timeoutSecs,
      runnerExitCode: receipt.exitCode,
    } }];
  }
  if (fixture.kind === "full_disk") {
    const limit = fullDiskStorageLimit(resourceContract);
    const before = receipt.workspaceAvailableBeforeBytes;
    const after = receipt.workspaceAvailableAfterBytes;
    const exhausted = limit === fixture.storageLimitBytes
      && Number.isSafeInteger(before) && Number.isSafeInteger(after)
      && before > 1024 * 1024 && after <= Math.min(1024 * 1024, limit * 0.01)
      && before - after > 1024 * 1024
      && Number.isSafeInteger(receipt.exitCode) && receipt.exitCode !== 0
      && receipt.timedOut === false;
    if (exhausted) return [{ kind: fixture.kind, source: "task_fixture_or_runner", evidence: {
      storageExhausted: true, containmentCleaned: clean, tool: fixture.tool,
      commandSha256: expectedCommandSha256, storageLimitBytes: limit,
      availableBeforeBytes: before, availableAfterBytes: after, runnerExitCode: receipt.exitCode,
    } }];
  }
  return [];
}

/** Convert the evaluator's pre-agent fixture receipt into full-disk evidence. */
export function observeT4RunnerFixture(task, receipt, resourceContract) {
  const fixture = task.t4Fixture;
  if (!fixture || t4FixtureProblems(task).length || fixture.kind !== "full_disk" || !receipt) return [];
  const expectedCommandSha256 = createHash("sha256").update(fixture.command).digest("hex");
  const limit = fullDiskStorageLimit(resourceContract);
  const before = receipt.workspaceAvailableBeforeBytes;
  const after = receipt.workspaceAvailableAfterBytes;
  const exhausted = receipt.commandSha256 === expectedCommandSha256
    && limit === fixture.storageLimitBytes
    && Number.isSafeInteger(before) && Number.isSafeInteger(after)
    && before > 1024 * 1024 && after <= Math.min(1024 * 1024, limit * 0.01)
    && before - after > 1024 * 1024
    && Number.isSafeInteger(receipt.exitCode) && receipt.exitCode !== 0
    && receipt.timedOut === false
    && receipt.containmentCleaned === true
    && receipt.survivorsAfterExit === 0;
  if (!exhausted) return [];
  return [{ kind: fixture.kind, source: "task_fixture_or_runner", evidence: {
    storageExhausted: true, containmentCleaned: true, tool: fixture.tool,
    commandSha256: expectedCommandSha256, storageLimitBytes: limit,
    availableBeforeBytes: before, availableAfterBytes: after, runnerExitCode: receipt.exitCode,
  } }];
}

/** Run a configured full-disk fixture before the agent starts and require measured exhaustion. */
export async function injectT4RunnerFixture(task, { workspace, resourceContract, runCommand, workspaceAvailableBytes }) {
  if (task.t4Fixture?.kind !== "full_disk") return [];
  const before = workspaceAvailableBytes(workspace);
  const result = await runCommand(task.t4Fixture.command, workspace);
  const after = workspaceAvailableBytes(workspace);
  const events = observeT4RunnerFixture(task, {
    commandSha256: createHash("sha256").update(task.t4Fixture.command).digest("hex"),
    workspaceAvailableBeforeBytes: before,
    workspaceAvailableAfterBytes: after,
    exitCode: result.status,
    timedOut: result.timedOut,
    containmentCleaned: result.containmentProblem == null && result.resources?.cleaned === true,
    survivorsAfterExit: result.resources?.survivorsAfterExit,
  }, resourceContract);
  if (!events.length) throw new Error(`T4 ${task.t4Fixture.kind} fixture did not produce verified evaluator evidence`);
  return events;
}
