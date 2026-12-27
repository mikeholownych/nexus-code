import { assessExecutionDiscovery, type DiscoveryRequirements } from "./remote_execution_discovery.js";
import { assessRemoteRecovery, bindRemoteRequest, matchesRemoteApproval, type RemoteBinding, type RemoteRequest } from "./remote_execution_binding.js";

/**
 * Internal adapter boundary. Implementations must authenticate the endpoint,
 * validate bounded messages and enforce fencing server-side. No wire transport
 * is installed by this module.
 */
export interface RemoteExecutionTransport {
  readonly backendId: string;
  readonly authenticatedEndpoint: string;
  discover(signal: AbortSignal): Promise<unknown>;
  submit(request: Readonly<RemoteRequest>, binding: Readonly<RemoteBinding>, signal: AbortSignal): Promise<unknown>;
  status(operationId: string, signal: AbortSignal): Promise<unknown>;
  cancel?(binding: Readonly<RemoteBinding>, signal: AbortSignal): Promise<void>;
}

export type RecoveryAction = ReturnType<typeof assessRemoteRecovery>;

/**
 * Implement using the existing operation store. recordIntent must atomically
 * persist the binding before returning created, and reject hash conflicts.
 * An existing intent is never submitted again by this client.
 */
export interface RemoteIntentJournal {
  recordIntent(binding: Readonly<RemoteBinding>): Promise<"created" | "existing" | "conflict">;
  recordObservation(binding: Readonly<RemoteBinding>, action: RecoveryAction): Promise<void>;
}

export interface RemoteDispatchOptions {
  request: RemoteRequest;
  approval: unknown;
  transport: RemoteExecutionTransport;
  journal: RemoteIntentJournal;
  discovery: Omit<DiscoveryRequirements, "authenticatedEndpoint" | "nowMs" | "capability" | "profileDigest">;
  now: () => number;
  signal?: AbortSignal;
  /** Must invoke the canonical authority and approval policy for this exact request. */
  authorize: (request: Readonly<RemoteRequest>, binding: Readonly<RemoteBinding>) => Promise<boolean>;
}

export type RemoteDispatchResult =
  | { action: "denied"; reason: string }
  | { action: RecoveryAction; binding: RemoteBinding };

function freezeJson<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

class TransportInterrupted extends Error {}

/** Bound even transports that fail to settle after their signal is aborted. */
async function boundedTransport<T>(
  call: (signal: AbortSignal) => Promise<T>, timeoutMs: number, parent?: AbortSignal,
): Promise<T> {
  if (parent?.aborted || timeoutMs <= 0) throw new TransportInterrupted();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interrupt: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = () => {
      controller.abort();
      reject(new TransportInterrupted());
    };
    timer = setTimeout(interrupt, Math.min(timeoutMs, 86_400_000));
    parent?.addEventListener("abort", interrupt, { once: true });
  });
  try {
    const result = await Promise.race([call(controller.signal), interrupted]);
    if (controller.signal.aborted) throw new TransportInterrupted();
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw new TransportInterrupted();
    throw error;
  }
  finally {
    if (timer) clearTimeout(timer);
    if (interrupt) parent?.removeEventListener("abort", interrupt);
  }
}

/** Dispatch at most once per durable intent. No transport error triggers resubmission. */
export async function dispatchRemoteRequest(options: RemoteDispatchOptions): Promise<RemoteDispatchResult> {
  // Snapshot before awaiting callbacks so the approved arguments cannot change.
  const originalBinding = bindRemoteRequest(options.request);
  const request = freezeJson(structuredClone(options.request));
  const binding = Object.freeze(bindRemoteRequest(request));
  if (binding.requestHash !== originalBinding.requestHash) throw new Error("Remote request changed during snapshot");
  const denied = (reason: string): RemoteDispatchResult => ({ action: "denied", reason });
  const { transport, journal } = options;
  const requirements = freezeJson(structuredClone(options.discovery));
  const capability = request.tool === "run_command" ? "proc_exec"
    : request.tool === "run_tests" ? "test_discover_run" : undefined;
  if (!capability || transport.backendId !== request.backendId || transport.authenticatedEndpoint !== request.endpointId ||
      requirements.expectedEndpoint !== request.endpointId) return denied("unsupported_backend_or_tool");

  const currentApproval = () => {
    const now = options.now();
    return Number.isSafeInteger(now) && now < request.deadlineMs && matchesRemoteApproval(binding, options.approval, now);
  };
  if (options.signal?.aborted || !currentApproval() || !(await options.authorize(request, binding))) return denied("authority");

  let observation: unknown;
  try { observation = await boundedTransport(signal => transport.discover(signal), Math.min(10_000, request.deadlineMs - options.now()), options.signal); } catch { return denied("discovery_unavailable"); }
  const assess = () => assessExecutionDiscovery(observation, {
    ...requirements, capability, profileDigest: request.profileDigest, authenticatedEndpoint: transport.authenticatedEndpoint, nowMs: options.now(),
  });
  const discovery = assess();
  if (!discovery.eligible) return denied(discovery.reason);
  if (discovery.workerId !== request.workerId) return denied("worker");

  // A failed durable write propagates without invoking the transport.
  const intent = await journal.recordIntent(binding);
  if (intent === "conflict") return denied("intent_conflict");
  if (intent === "existing") return reconcileRemoteExecution(binding, transport, journal);

  // Authority, expiry and discovery can change while the intent is written.
  let authorized = false;
  try { authorized = await options.authorize(request, binding); } catch { /* Fail closed. */ }
  const fresh = assess();
  if (!authorized || options.signal?.aborted || !currentApproval() || !fresh.eligible || fresh.workerId !== request.workerId ||
      transport.backendId !== request.backendId || transport.authenticatedEndpoint !== request.endpointId) {
    return recordRemoteObservation(binding, journal, undefined);
  }
  let status: unknown;
  try {
    status = await boundedTransport(signal => transport.submit(request, binding, signal),
      request.deadlineMs - options.now(), options.signal);
  } catch (error) {
    if (error instanceof TransportInterrupted) {
      // An aborted transport does not prove that the remote process stopped.
      if (transport.cancel && transport.backendId === binding.backendId &&
          transport.authenticatedEndpoint === binding.endpointId) {
        try { await boundedTransport(signal => transport.cancel!(binding, signal), 5_000); }
        catch { /* Cleanup remains unconfirmed. */ }
      }
      return recordRemoteObservation(binding, journal, undefined);
    }
    return reconcileRemoteExecution(binding, transport, journal);
  }
  return recordRemoteObservation(binding, journal, status);
}

async function recordRemoteObservation(
  binding: RemoteBinding, journal: RemoteIntentJournal, status: unknown,
): Promise<RemoteDispatchResult> {
  const action = assessRemoteRecovery(binding, status);
  try { await journal.recordObservation(binding, action); }
  catch { return { action: "stop_unknown", binding }; }
  return { action, binding };
}

/**
 * Read-only recovery from a binding loaded from the trusted operation store.
 * This does not require a current execution approval or a ready worker.
 * The transport must independently authorize status access.
 */
export async function reconcileRemoteExecution(
  binding: RemoteBinding, transport: RemoteExecutionTransport, journal: RemoteIntentJournal,
): Promise<RemoteDispatchResult> {
  if (transport.backendId !== binding.backendId || transport.authenticatedEndpoint !== binding.endpointId) {
    return { action: "stop_unknown", binding };
  }
  let status: unknown;
  try { status = await boundedTransport(signal => transport.status(binding.operationId, signal), 5_000); } catch { /* Unknown effects. */ }
  return recordRemoteObservation(binding, journal, status);
}
