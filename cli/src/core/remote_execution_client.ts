import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assessExecutionDiscovery, type DiscoveryRequirements } from "./remote_execution_discovery.js";
import { assessRemoteRecovery, bindRemoteRequest, matchesRemoteApproval, type RemoteBinding, type RemoteRequest } from "./remote_execution_binding.js";
import type { RemoteExecutionRecord } from "./remote_execution_store.js";
import { remotePolicyDigest, type RemoteExecutionPolicy } from "./remote_execution_policy.js";

/**
 * Internal adapter boundary. Implementations must authenticate the endpoint,
 * validate bounded messages and enforce fencing server-side. No wire transport
 * is installed by this module.
 */
export interface RemoteExecutionTransport {
  readonly backendId: string;
  readonly authenticatedEndpoint: string;
  discover(signal: AbortSignal): Promise<unknown>;
  submit(request: Readonly<RemoteRequest>, binding: Readonly<RemoteBinding>, signal: AbortSignal,
    policy: Readonly<RemoteExecutionPolicy>): Promise<unknown>;
  status(operationId: string, signal: AbortSignal): Promise<unknown>;
  /** True only when the provider contract guarantees repeated bound cancellation is safe. */
  readonly cancelIdempotent?: true;
  cancel?(binding: Readonly<RemoteBinding>, signal: AbortSignal): Promise<void>;
}

export type RecoveryAction = ReturnType<typeof assessRemoteRecovery> | "pending_dispatch" | "denied_before_submit";

type JournalResult<T> = T | Promise<T>;

/**
 * Implement using the existing operation store. recordIntent must atomically
 * persist the binding before returning created, and reject hash conflicts.
 * An existing intent is never submitted again by this client.
 */
export interface RemoteIntentJournal {
  intent(binding: Readonly<RemoteBinding>): JournalResult<"created" | "existing" | "conflict">;
  /** Synchronous final read prevents an asynchronous gap after authority checks. */
  read(binding: Readonly<RemoteBinding>): RemoteExecutionRecord | undefined;
  claim(binding: Readonly<RemoteBinding>, owner: string): JournalResult<boolean>;
  denyBeforeSubmit(binding: Readonly<RemoteBinding>, owner: string): JournalResult<void>;
  requestCancel(binding: Readonly<RemoteBinding>): JournalResult<boolean>;
  observe(binding: Readonly<RemoteBinding>, status: unknown): JournalResult<void>;
}

export interface RemoteDispatchOptions {
  request: RemoteRequest;
  approval: unknown;
  transport: RemoteExecutionTransport;
  journal: RemoteIntentJournal;
  discovery: Omit<DiscoveryRequirements, "authenticatedEndpoint" | "nowMs" | "capability" | "profileDigest">;
  now: () => number;
  signal?: AbortSignal;
  /** Reserve and persist one invocation using the active Nexus budget. */
  reserveInvocation: () => boolean;
  /** Resolve the digest from the trusted effective policy source. */
  resolvePolicy: () => RemoteExecutionPolicy;
  /** Explicit recovery of an unclaimed intent requires fresh authority. */
  resumeUnclaimedIntent?: boolean;
  /** Must invoke the canonical authority and approval policy for this exact request. */
  authorize: (request: Readonly<RemoteRequest>, binding: Readonly<RemoteBinding>,
    discovery: Omit<DiscoveryRequirements, "authenticatedEndpoint" | "nowMs" | "capability" | "profileDigest">,
    /** Aborted when the dispatch no longer waits for this answer. */
    signal: AbortSignal) => Promise<boolean>;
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

class CallInterrupted extends Error {}

/** Bound even calls that fail to settle after their signal is aborted. */
async function boundedCall<T>(
  call: (signal: AbortSignal) => Promise<T>, timeoutMs: number, parent?: AbortSignal,
): Promise<T> {
  if (parent?.aborted || timeoutMs <= 0) throw new CallInterrupted();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interrupt: (() => void) | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = () => {
      controller.abort();
      reject(new CallInterrupted());
    };
    timer = setTimeout(interrupt, Math.min(timeoutMs, 86_400_000));
    parent?.addEventListener("abort", interrupt, { once: true });
  });
  try {
    const result = await Promise.race([call(controller.signal), interrupted]);
    if (controller.signal.aborted) throw new CallInterrupted();
    return result;
  } catch (error) {
    if (controller.signal.aborted) throw new CallInterrupted();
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
  if (requirements.enabled !== true) return denied("disabled");
  const capability = request.tool === "run_command" ? "proc_exec"
    : request.tool === "run_tests" ? "test_discover_run" : undefined;
  if (!capability || transport.backendId !== request.backendId || transport.authenticatedEndpoint !== request.endpointId ||
      requirements.expectedEndpoint !== request.endpointId) return denied("unsupported_backend_or_tool");

  let policy: RemoteExecutionPolicy;
  try {
    policy = freezeJson(structuredClone(options.resolvePolicy()));
    if (remotePolicyDigest(policy) !== request.policyDigest || policy.workspaceId !== request.workspaceId ||
        policy.candidateId !== request.candidateId || policy.profileDigest !== request.profileDigest ||
        policy.tool !== request.tool || request.deadlineMs > policy.deadlineMs ||
        !isDeepStrictEqual(policy.resources, requirements.resources) ||
        (policy.readOnly && !requirements.requiredGuarantees.includes("read_only_workspace"))) return denied("policy");
  } catch { return denied("policy"); }

  const currentApproval = () => {
    const now = options.now();
    try {
      return remotePolicyDigest(options.resolvePolicy()) === request.policyDigest && Number.isSafeInteger(now) &&
        now < request.deadlineMs && matchesRemoteApproval(binding, options.approval, now);
    } catch { return false; }
  };
  // Authority can wait for an operator. Cancellation and the request deadline release the caller.
  const authorize = () => boundedCall(signal => options.authorize(request, binding, requirements, signal),
    request.deadlineMs - options.now(), options.signal);
  if (options.signal?.aborted || !currentApproval()) return denied("authority");
  let initiallyAuthorized = false;
  try { initiallyAuthorized = await authorize(); } catch { /* Fail closed. */ }
  if (!initiallyAuthorized) return denied("authority");

  let observation: unknown;
  try { observation = await boundedCall(signal => transport.discover(signal), Math.min(10_000, request.deadlineMs - options.now()), options.signal); } catch { return denied("discovery_unavailable"); }
  const assess = () => assessExecutionDiscovery(observation, {
    ...requirements, capability, profileDigest: request.profileDigest, authenticatedEndpoint: transport.authenticatedEndpoint, nowMs: options.now(),
  });
  const discovery = assess();
  if (!discovery.eligible) return denied(discovery.reason);
  if (discovery.workerId !== request.workerId) return denied("worker");

  // A failed durable write propagates without invoking the transport.
  const intent = await journal.intent(binding);
  if (intent === "conflict") return denied("intent_conflict");
  if (intent === "existing") {
    const prior = journal.read(binding);
    if (prior?.phase !== "intent") return reconcileRemoteExecution(binding, transport, journal);
    if (prior.cancelRequested || !options.resumeUnclaimedIntent) return { action: rowAction(prior), binding };
  }

  // Authority, expiry and discovery can change while the intent is written.
  let authorized = false;
  try { authorized = await authorize(); } catch { /* Fail closed. */ }
  const fresh = assess();
  if (!authorized || options.signal?.aborted || !currentApproval() || !fresh.eligible || fresh.workerId !== request.workerId ||
      transport.backendId !== request.backendId || transport.authenticatedEndpoint !== request.endpointId) {
    return denied("authority_changed_before_submission");
  }
  const owner = randomUUID();
  if (!(await journal.claim(binding, owner))) {
    const current = journal.read(binding);
    const cancelled = current?.phase === "intent" && current.cancelRequested;
    return { action: cancelled ? "denied_before_submit" : "pending_dispatch", binding };
  }
  // A persisted claim means a crash can leave submission uncertain. Only this
  // caller can prove it has not yet invoked the transport.
  let stillAuthorized = false;
  try { stillAuthorized = await authorize(); } catch { /* Fail closed. */ }
  const owned = journal.read(binding);
  const finalDiscovery = assess();
  if (!stillAuthorized || options.signal?.aborted || !currentApproval() || !finalDiscovery.eligible ||
      finalDiscovery.workerId !== request.workerId || !owned || owned.owner !== owner ||
      owned.phase !== "submission_possible" || owned.cancelRequested || transport.backendId !== request.backendId ||
      transport.authenticatedEndpoint !== request.endpointId) {
    try { await journal.denyBeforeSubmit(binding, owner); return { action: "denied_before_submit", binding }; }
    catch { return { action: "stop_unknown", binding }; }
  }
  let reserved = false;
  try { reserved = options.reserveInvocation(); } catch { /* Fail closed. */ }
  // Read the durable state before the final asynchronous authority check.
  // The final synchronous read below also catches cancellation during it.
  try { journal.read(binding); } catch { return { action: "stop_unknown", binding }; }
  let finalAuthority = false;
  if (reserved) {
    try { finalAuthority = await authorize(); } catch { /* Fail closed. */ }
  }
  let finalOwner: RemoteExecutionRecord | undefined;
  try { finalOwner = journal.read(binding); } catch { return { action: "stop_unknown", binding }; }
  const lastDiscovery = assess();
  if (!reserved || !finalAuthority || options.signal?.aborted || !currentApproval() ||
      !finalOwner || finalOwner.owner !== owner || finalOwner.phase !== "submission_possible" ||
      finalOwner.cancelRequested || !lastDiscovery.eligible || lastDiscovery.workerId !== request.workerId ||
      transport.backendId !== request.backendId || transport.authenticatedEndpoint !== request.endpointId) {
    try { await journal.denyBeforeSubmit(binding, owner); return { action: "denied_before_submit", binding }; }
    catch { return { action: "stop_unknown", binding }; }
  }
  let status: unknown;
  let submitStarted = false;
  try {
    status = await boundedCall(signal => {
      submitStarted = true;
      return transport.submit(request, binding, signal, policy);
    }, request.deadlineMs - options.now(), options.signal);
  } catch (error) {
    if (!submitStarted) {
      try { await journal.denyBeforeSubmit(binding, owner); return { action: "denied_before_submit", binding }; }
      catch { return { action: "stop_unknown", binding }; }
    }
    if (error instanceof CallInterrupted) {
      // An aborted transport does not prove that the remote process stopped.
      let sendCancel = false;
      try { sendCancel = await journal.requestCancel(binding); } catch { /* Preserve uncertainty. */ }
      if (sendCancel && transport.cancel && transport.backendId === binding.backendId &&
          transport.authenticatedEndpoint === binding.endpointId) {
        try { await boundedCall(signal => transport.cancel!(binding, signal), 5_000); }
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
  try {
    await journal.observe(binding, status);
    const row = journal.read(binding);
    return { action: rowAction(row), binding };
  } catch { return { action: "stop_unknown", binding }; }
}

function rowAction(row: RemoteExecutionRecord | undefined): RecoveryAction {
  if (!row || row.conflict) return "stop_unknown";
  if (row.phase === "intent") return row.cancelRequested ? "denied_before_submit" : "pending_dispatch";
  if (row.phase === "denied_before_submit") return "denied_before_submit";
  if (row.phase === "terminal") return "validate_receipt";
  if (row.phase === "accepted" || row.phase === "running") return row.reconciliationRequired ? "stop_unknown" : "poll";
  return "stop_unknown";
}

/** Persist cancellation ownership before asking the provider to stop. */
export async function cancelRemoteExecution(
  binding: RemoteBinding, transport: RemoteExecutionTransport, journal: RemoteIntentJournal,
): Promise<RemoteDispatchResult> {
  if (transport.backendId !== binding.backendId || transport.authenticatedEndpoint !== binding.endpointId)
    return { action: "stop_unknown", binding };
  try {
    const send = await journal.requestCancel(binding);
    const row = journal.read(binding);
    const mayRetry = transport.cancelIdempotent === true && row?.cancelRequested &&
      (row.phase === "submission_possible" || row.phase === "accepted" || row.phase === "running");
    if ((send || mayRetry) && transport.cancel &&
        transport.backendId === binding.backendId && transport.authenticatedEndpoint === binding.endpointId) {
      try { await boundedCall(signal => transport.cancel!(binding, signal), 5_000); }
      catch { /* A cancellation request cannot establish cleanup. */ }
    }
    return await reconcileRemoteExecution(binding, transport, journal);
  } catch { return { action: "stop_unknown", binding }; }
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
  try {
    const row = journal.read(binding);
    if (!row || row.phase === "intent" || row.phase === "denied_before_submit" || row.phase === "terminal")
      return { action: rowAction(row), binding };
  } catch { return { action: "stop_unknown", binding }; }
  let status: unknown;
  try { status = await boundedCall(signal => transport.status(binding.operationId, signal), 5_000); } catch { /* Unknown effects. */ }
  return recordRemoteObservation(binding, journal, status);
}
