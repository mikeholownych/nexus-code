import { isDeepStrictEqual } from "node:util";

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

async function bounded<T>(work: Promise<T>, ms: number, controller?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller?.abort(); reject(new Timeout()); }, ms);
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
  const ensureActive = () => { if (controller.signal.aborted) throw new Timeout(); };
  let session: ObservedSession | undefined;
  let result: Result;
  const opening = Promise.resolve().then(async () => {
    const opened = await open(scenario.id, structuredClone(scenario.initialState),
      structuredClone(scenario.fault), controller.signal);
    // A late opening is still closed. Its rejection is observed by bounded's race.
    if (controller.signal.aborted) {
      await opened.close();
      throw new Timeout();
    }
    return opened;
  });
  try {
    session = await bounded(opening, timeoutMs, controller);
    const observe = async () => {
      for (const step of scenario.steps) {
        ensureActive();
        const actual = await session!.invoke(step.operation, structuredClone(step.input));
        ensureActive();
        if (!isDeepStrictEqual(actual, step.expected)) throw new Mismatch();
      }
      ensureActive();
      const actual = await session!.snapshot();
      if (!isDeepStrictEqual(actual.state, scenario.finalState) ||
          !isDeepStrictEqual(actual.effects, scenario.effects)) throw new Mismatch();
    };
    await bounded(observe(), timeoutMs, controller);
    result = { status: "PASSED" };
  } catch (error) {
    result = error instanceof Mismatch ? { status: "FAILED", reason: "observation_mismatch" }
      : { status: "BLOCKED", reason: error instanceof Timeout ? "adapter_timeout_cleanup_unconfirmed" : "adapter_error" };
  }
  controller.abort();
  if (session) {
    try { await bounded(Promise.resolve().then(() => session!.close()), timeoutMs); }
    catch (error) {
      const cleanupReason = error instanceof Timeout ? "cleanup_timeout" : "cleanup_failed";
      result = result.status === "FAILED" ? { ...result, cleanupReason } : { status: "BLOCKED", reason: cleanupReason };
    }
  }
  return result;
}
