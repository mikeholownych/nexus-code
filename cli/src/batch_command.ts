import { BatchOrchestrator, batchStatus, parseBatchWords, readBatchInputFile, readBatchSpecFile, renderBatchResult } from "./batch.js";
import { BatchPlanStore, parseBatchPlan, type BatchPlanDraft } from "./batch_plan.js";
import { generateBatchPlanProposal, generateBatchPlanReview } from "./batch_plan_generation.js";
import { visibleControls } from "./file_diff.js";
import { formatDiagnosticForOutput, safeTerminal } from "./ui.js";
import type { OperationEvent } from "./core/operation.js";
import type { HarnessConfig } from "./types.js";
import { mergeOperationPolicy } from "./config.js";

export interface BatchCommandResult {
  success: boolean;
  output: string;
}

const PLAN_USAGE = "Usage: /batch plan <objective> | plan show <draft-id> [page] | plan review <draft-id> | plan accept <draft-id> <digest> [review-digest] | plan import <file> [previous-draft-id]";
const PLAN_PAGE_CHARS = 6_000;

function pagePlanOutput(output: string, page: number, identity: string): string {
  const lines = output.split("\n");
  const chunks: string[] = [];
  let current = "";
  for (const line of lines) {
    const parts = line.length <= PLAN_PAGE_CHARS ? [line] : Array.from(line).reduce<string[]>((rows, point) => {
      if (!rows.length || rows.at(-1)!.length + point.length > PLAN_PAGE_CHARS) rows.push(point);
      else rows[rows.length - 1] += point;
      return rows;
    }, []);
    for (const part of parts) {
      const next = current ? `${current}\n${part}` : part;
      if (current && next.length > PLAN_PAGE_CHARS) {
        chunks.push(current);
        current = part;
      } else current = next;
    }
  }
  if (current || !chunks.length) chunks.push(current);
  if (chunks.length === 1) return output;
  if (page >= chunks.length) throw new Error(`plan page ${page} does not exist; available pages are 0-${chunks.length - 1}`);
  return `Plan page ${page + 1} of ${chunks.length} for ${identity}. Use 'plan show <draft-id> <page>' to continue.\n${chunks[page]}`;
}

interface BatchPlanDependencies {
  propose?: typeof generateBatchPlanProposal;
  review?: typeof generateBatchPlanReview;
}

const USAGE = [
  "Usage: /batch <spec-file> | run <spec-file> | validate <spec-file>",
  PLAN_USAGE,
  "       /batch status [id] | list | pause [id] | resume [id] | cancel [id] | results [id]",
].join("\n");

function loadSpec(file: string, config: HarnessConfig): unknown {
  return readBatchSpecFile(file, config.workspace);
}

function listOutput(config: HarnessConfig): string {
  const batches = new BatchOrchestrator(config).list();
  if (!batches.length) return "No batches in this workspace.";
  return batches.map((batch) => `${batch.id}  ${batchStatus(batch)}  ${batch.objective}`).join("\n");
}

async function executePlanCommand(
  words: string[],
  config: HarnessConfig,
  signal: AbortSignal | undefined,
  onEvent: ((event: OperationEvent) => void) | undefined,
  dependencies: BatchPlanDependencies,
): Promise<BatchCommandResult> {
  const action = words[0]?.toLowerCase();
  if ((action === "accept" && (words.length < 3 || words.length > 4)) ||
      (action === "show" && (words.length < 2 || words.length > 3)) ||
      (action === "review" && words.length !== 2) ||
      (action === "import" && (words.length < 2 || words.length > 3))) {
    return { success: false, output: PLAN_USAGE };
  }
  try {
    const store = new BatchPlanStore(config.workspace);
    if (action === "show" && words[2] !== undefined && (!/^(?:0|[1-9]\d{0,5})$/.test(words[2]))) {
      throw new Error("plan page must be a non-negative integer");
    }
    if (action === "accept") {
      if (config.readOnly || config.approvalMode === "read-only" || config.dryRun) {
        throw new Error("This mode cannot execute an approved plan.");
      }
      const runner = new BatchOrchestrator(config, { signal, onEvent, maxInProcessWaitMs: 60_000 });
      const result = await runner.runAcceptedPlan(store, words[1], words[2], words[3]);
      return { success: result.status === "COMPLETE", output: renderBatchResult(result) };
    }
    let draft: BatchPlanDraft;
    if (words[0] === "show") {
      draft = store.read(words[1]);
    } else {
      if (config.readOnly || config.approvalMode === "read-only" || config.dryRun) {
        throw new Error("This mode cannot save a plan draft.");
      }
      signal?.throwIfAborted();
      if (action === "review") {
        draft = store.read(words[1]);
        if (store.readAcceptance(draft.id)) throw new Error("batch plan is already accepted");
        const priorReview = store.readReview(draft.id);
        if (priorReview?.findings.some((finding) => finding.blocking)) throw new Error("a blocking review requires a revised draft");
        const reviewPlan = dependencies.review ?? generateBatchPlanReview;
        const { review, provenance } = await reviewPlan(draft, config, signal);
        signal?.throwIfAborted();
        store.recordReview(draft.id, draft.digest, provenance, review);
      } else if (action === "import") {
        const previous = words[2] ? store.read(words[2]) : undefined;
        const plan = parseBatchPlan(readBatchInputFile(words[1], config.workspace), config.workspace);
        draft = store.create(plan, previous?.provenance, previous?.requestedObjective);
      } else {
        const propose = dependencies.propose ?? generateBatchPlanProposal;
        const input = words.join(" ").trim();
        if (!input) throw new Error(PLAN_USAGE);
        const { plan, provenance } = await propose(input, config, signal);
        signal?.throwIfAborted();
        draft = store.create(plan, provenance, input);
      }
    }
    const review = store.readReview(draft.id);
    const normalized = JSON.stringify({
      ...draft,
      workspace: safeTerminal(draft.workspace),
      ...(review ? { review } : {}),
    }, null, 2)
      // The generic terminal formatter recognizes literal \r and \u escape spellings.
      // Use JSON's equivalent code point form for a literal backslash.
      .replace(/\\\\/g, "\\u005c")
      .split("\n").map(visibleControls).join("\n");
    const status = review ? "Advisory review recorded." : "Proposal saved for review.";
    const output = `${status}\n${normalized}`;
    const identity = `draft ${draft.id} (${draft.digest})${review ? `, review ${review.digest}` : ""}`;
    return { success: true, output: pagePlanOutput(output, action === "show" ? Number(words[2] ?? 0) : 0, identity) };
  } catch (error) {
    return { success: false, output: formatDiagnosticForOutput(error) };
  }
}

/** Shared by the REPL and sidecar so both interfaces drive the same durable operation records. */
export async function executeBatchCommand(
  args: string,
  config: HarnessConfig,
  signal?: AbortSignal,
  onEvent?: (event: OperationEvent) => void,
  dependencies: BatchPlanDependencies = {},
): Promise<BatchCommandResult> {
  const words = parseBatchWords(args);
  const first = words[0]?.toLowerCase();
  if (first === "plan" && words.length > 1) {
    return executePlanCommand(words.slice(1), config, signal, onEvent, dependencies);
  }
  const operation = new BatchOrchestrator(config, {
    signal,
    onEvent,
    maxInProcessWaitMs: 60_000,
  });

  if (!words.length) return { success: false, output: USAGE };
  if (first === "list") {
    if (words.length !== 1) return { success: false, output: "Usage: /batch list" };
    return { success: true, output: listOutput(config) };
  }
  if (first === "pause") {
    if (words.length > 2) return { success: false, output: "Usage: /batch pause [id]" };
    const result = await operation.pause(words[1]);
    return { success: result.status === "PAUSED", output: renderBatchResult(result) };
  }
  if (first === "status" || first === "results") {
    if (words.length > 2) return { success: false, output: `Usage: /batch ${first} [id]` };
    const result = operation.results(words[1]);
    return { success: true, output: renderBatchResult(result) };
  }
  if (first === "cancel" || first === "resume") {
    if (words.length > 2) return { success: false, output: `Usage: /batch ${first} [id]` };
    const result = first === "cancel" ? await operation.cancel(words[1]) : await operation.resume(words[1]);
    return { success: result.status === "COMPLETE" || result.status === "CANCELLED", output: renderBatchResult(result) };
  }

  const action = first === "run" || first === "validate" ? first : "run";
  const file = action === first ? words[1] : words[0];
  const expectedWords = action === first ? 2 : 1;
  if (!file || words.length !== expectedWords) return { success: false, output: USAGE };
  const spec = loadSpec(file, config);
  if (action === "validate") {
    mergeOperationPolicy(config.operationPolicy, (spec as { policy?: import("./core/operation.js").OperationPolicy }).policy);
    const batch = spec as { objective: string; units: Array<{ id: string; dependsOn?: string[] }> };
    const rows = batch.units.map((unit) => `  ${unit.id}${unit.dependsOn?.length ? ` ← ${unit.dependsOn.join(", ")}` : ""}`);
    return { success: true, output: [`Batch specification is valid: ${batch.objective}`, ...rows].join("\n") };
  }
  const result = await operation.run(spec);
  return { success: result.status === "COMPLETE", output: renderBatchResult(result) };
}
