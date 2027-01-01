import { channel } from "node:diagnostics_channel";
import { isDeepStrictEqual, types } from "node:util";

// Observers receive fixed codes only. Never publish adapter values or rejection details.
const lateFailure = channel("nexus.ec1.late_failure");
type Stage = "open" | "close" | "late_close" | "response";
export function reportLateFailure(stage: Stage, error: unknown): void {
  // Brand checks do not invoke untrusted getters or inspect the rejection message.
  const suffix = types.isNativeError(error) ? "rejected" : "rejected_non_error";
  lateFailure.publish(`${stage}_${suffix}`);
}

type Awaitable<T> = T | Promise<T>;
export type ObservedSession = {
  invoke(operation: string, input: unknown): Awaitable<unknown>;
  snapshot(): Awaitable<{ state: unknown; effects: unknown }>;
  close(): Awaitable<void>;
};
export type ObservedScenario = {
  id: string;
  initialState: unknown;
  fault: unknown;
  steps: Array<{ operation: string; input: unknown; expected: unknown }>;
  finalState: unknown;
  effects: unknown;
};
export type OpenObservedSession = (
  id: string, initialState: unknown, fault: unknown, signal: AbortSignal
) => Awaitable<ObservedSession>;
type Result = { status: "PASSED" | "FAILED" | "BLOCKED"; reason?: string; cleanupReason?: string };

class Mismatch extends Error {}
class Timeout extends Error {}
const expired = new Timeout();

async function bounded<T>(work: Promise<T>, ms: number, stage: () => Stage, controller?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(expired);
        // The race has settled. Observe late adapter failures without
        // publishing payloads or changing the terminal outcome.
        void work.catch(error => {
          if (error !== expired) reportLateFailure(stage(), error);
        });
        controller?.abort();
      }, ms);
    })]);
  } finally { clearTimeout(timer); }
}

/** Expected values remain in the harness. Adapter errors and unconfirmed
 * cleanup block qualification. Adapters must honor the signal and isolate
 * resources independently of this in-process timeout. */
export async function runObservedScenario(
  scenario: ObservedScenario, open: OpenObservedSession, timeoutMs = 30_000,
): Promise<Result> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300_000)
    return { status: "BLOCKED", reason: "invalid_timeout" };
  const controller = new AbortController();
  const ensureActive = () => { if (controller.signal.aborted) throw expired; };
  let session: ObservedSession | undefined;
  let result: Result;
  let openingStage: Stage = "open";
  const opening = Promise.resolve().then(async () => {
    const opened = await open(scenario.id, structuredClone(scenario.initialState),
      structuredClone(scenario.fault), controller.signal);
    // Keep ownership of cleanup even after the opening deadline.
    if (controller.signal.aborted) {
      openingStage = "late_close";
      await opened.close();
      throw expired;
    }
    return opened;
  });
  try {
    session = await bounded(opening, timeoutMs, () => openingStage, controller);
    const observe = async () => {
      for (const step of scenario.steps) {
        ensureActive();
        const actual = await session!.invoke(step.operation, structuredClone(step.input));
        ensureActive();
        if (!isDeepStrictEqual(actual, step.expected)) throw new Mismatch();
      }
      ensureActive();
      const actual = await session!.snapshot();
      ensureActive();
      if (!isDeepStrictEqual(actual.state, scenario.finalState) ||
          !isDeepStrictEqual(actual.effects, scenario.effects)) throw new Mismatch();
    };
    await bounded(observe(), timeoutMs, () => "response", controller);
    result = { status: "PASSED" };
  } catch (error) {
    result = error instanceof Mismatch ? { status: "FAILED", reason: "observation_mismatch" }
      : { status: "BLOCKED", reason: error instanceof Timeout ? "adapter_timeout_cleanup_unconfirmed" : "adapter_error" };
  }
  controller.abort();
  if (session) {
    try { await bounded(Promise.resolve().then(() => session!.close()), timeoutMs, () => "close"); }
    catch (error) {
      const cleanupReason = error instanceof Timeout ? "cleanup_timeout" : "cleanup_failed";
      result = result.status === "FAILED" ? { ...result, cleanupReason } : { status: "BLOCKED", reason: cleanupReason };
    }
  }
  return result;
}
