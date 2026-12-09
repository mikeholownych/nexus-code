/**
 * SDK-1 slice (i): NexusClient session lifecycle over SidecarClient.
 * Importing this module has no side effects. `connect()` is the only entry that spawns a sidecar,
 * negotiates protocol version 1..1, and refuses restart once closed or exited (F-14).
 */
import type { SidecarEvent } from "./protocol.js";
import {
  SidecarClient,
  SidecarClientError,
  spawnSidecar,
  type SidecarExit,
  type SpawnSidecarOptions,
} from "./sidecar_client.js";

/** Inclusive protocol versions this client accepts. No silent downgrade or higher-version tolerance. */
export const NEXUS_PROTOCOL_MIN = 1;
export const NEXUS_PROTOCOL_MAX = 1;

export type NexusClientErrorCode =
  | "ABORTED"
  | "BUSY"
  | "CHILD_EXITED"
  | "CLOSED"
  | "EXPERIMENTAL_DISABLED"
  | "NOT_FOUND"
  | "PROTOCOL_ERROR"
  | "SPAWN_FAILED"
  | "TIMEOUT";

/** Distinct error class from SidecarClientError (Q13). */
export class NexusClientError extends Error {
  constructor(public readonly code: NexusClientErrorCode, message: string) {
    super(message);
    this.name = "NexusClientError";
  }
}

/**
 * Public SDK client options. Process selection options are embedder authority (Q4),
 * while protocol and Nexus gates remain enforced by the selected sidecar.
 */
export interface NexusClientOptions {
  workspace: string;
  endpoint?: string;
  model?: string;
  /** "auto" is never offered. The sidecar defaults to "review". */
  mode?: "review" | "read-only";
  sandbox?: "bwrap" | "docker" | "none";
  authoritativeVerifier?: string;
  deliverableFiles?: readonly string[];
  env?: NodeJS.ProcessEnv;
  node?: string;
  sidecarScript?: string;
  extraArgs?: readonly string[];
  signal?: AbortSignal;
  readyTimeoutMs?: number;
}

export type SidecarHello = Extract<SidecarEvent, { type: "hello" }>;
export type SidecarSpawner = (options: SpawnSidecarOptions) => Promise<SidecarClient>;

type Phase = "idle" | "connecting" | "connected" | "closing" | "closed" | "exited";

export class NexusClient implements AsyncDisposable {
  private phase: Phase = "idle";
  private closeReason?: "closed" | "signal";
  private sidecar?: SidecarClient;
  private startupAbort?: AbortController;
  private startupPromise?: Promise<void>;
  private sidecarShutdownPromise?: Promise<void>;
  private closePromise?: Promise<void>;
  private userAbortCleanup?: () => void;
  private readonly spawner: SidecarSpawner;

  constructor(private readonly options: NexusClientOptions, spawner: SidecarSpawner = spawnSidecar) {
    this.spawner = spawner;
  }

  /** Sidecar hello banner captured before connect() resolves. */
  get hello(): SidecarHello | undefined {
    return this.sidecar?.hello;
  }

  /** Spawns one sidecar, waits for `hello`, and negotiates protocol 1..1. */
  async connect(): Promise<void> {
    if (this.phase === "exited") {
      throw new NexusClientError("CHILD_EXITED", "the sidecar exited; this client does not start another");
    }
    if (this.phase === "closing" || this.phase === "closed") {
      const code = this.closeReason === "signal" ? "ABORTED" : "CLOSED";
      throw new NexusClientError(code, code === "ABORTED" ? "the client was aborted" : "the client is closed");
    }
    if (this.phase === "connecting" || this.phase === "connected") {
      throw new NexusClientError("BUSY", "the client is already connecting or connected");
    }
    if (this.options.signal?.aborted) {
      this.closeReason = "signal";
      this.phase = "closed";
      throw new NexusClientError("ABORTED", "the client signal was already aborted before connect");
    }

    let spawnOpts: SpawnSidecarOptions;
    try {
      spawnOpts = this.validateOptions();
    } catch (error) {
      this.phase = "closed";
      throw error;
    }

    this.phase = "connecting";
    this.bindUserSignal();

    const startupAbort = new AbortController();
    this.startupAbort = startupAbort;
    const spawnCall = this.spawner({ ...spawnOpts, signal: startupAbort.signal });
    this.startupPromise = spawnCall.then(() => undefined, () => undefined);

    let sidecar: SidecarClient;
    try {
      sidecar = await spawnCall;
    } catch (error) {
      this.startupAbort = undefined;
      this.startupPromise = undefined;
      if ((this.phase as Phase) === "closing" || (this.phase as Phase) === "closed") {
        this.cleanupUserSignal();
        const code = this.closeReason === "signal" ? "ABORTED" : "CLOSED";
        throw new NexusClientError(code, "the client closed before the sidecar finished starting");
      }
      const mapped = this.fromSpawn(error);
      this.phase = mapped.code === "CHILD_EXITED" ? "exited" : "closed";
      this.cleanupUserSignal();
      throw mapped;
    }

    this.startupAbort = undefined;
    this.startupPromise = undefined;

    if ((this.phase as Phase) !== "connecting") {
      this.sidecar ??= sidecar;
      const code = (this.phase as Phase) === "exited" ? "CHILD_EXITED" : this.closeReason === "signal" ? "ABORTED" : "CLOSED";
      await this.shutdownSidecar();
      this.cleanupUserSignal();
      throw new NexusClientError(code, "the client closed before initialization began");
    }

    this.sidecar = sidecar;
    sidecar.on("exit", () => {
      if (this.phase === "connecting" || this.phase === "connected") this.phase = "exited";
      this.cleanupUserSignal();
    });

    try {
      const initialized = await sidecar.initialize(
        { name: "nexus-sdk", version: "1" },
        { protocol_min: NEXUS_PROTOCOL_MIN, protocol_max: NEXUS_PROTOCOL_MAX },
      );
      if ((this.phase as Phase) !== "connecting") {
        const code = (this.phase as Phase) === "exited" ? "CHILD_EXITED" : this.closeReason === "signal" ? "ABORTED" : "CLOSED";
        await this.shutdownSidecar();
        this.cleanupUserSignal();
        throw new NexusClientError(code, "the client closed before initialization finished");
      }
      if (initialized.protocol < NEXUS_PROTOCOL_MIN || initialized.protocol > NEXUS_PROTOCOL_MAX) {
        await this.shutdownSidecar();
        this.cleanupUserSignal();
        throw new NexusClientError(
          "PROTOCOL_ERROR",
          `the sidecar negotiated protocol ${initialized.protocol}, which this client does not speak`,
        );
      }
      this.phase = "connected";
    } catch (error) {
      if (error instanceof NexusClientError) throw error;
      const preShutdownPhase = this.phase as Phase;
      await this.shutdownSidecar();
      this.cleanupUserSignal();
      if (preShutdownPhase === "closing" || preShutdownPhase === "closed") {
        const code = this.closeReason === "signal" ? "ABORTED" : "CLOSED";
        throw new NexusClientError(code, "the client closed while initializing");
      }
      if (preShutdownPhase === "exited") {
        throw new NexusClientError("CHILD_EXITED", "the sidecar stopped while initializing");
      }
      throw this.fromNegotiation(error);
    }
  }

  /** Stops the sidecar gracefully (and aborts startup if still waiting for hello). Safe to call multiple times. */
  close(): Promise<void> {
    this.closeReason ??= "closed";
    if (this.phase === "closed" || this.phase === "exited") {
      this.cleanupUserSignal();
      return Promise.resolve();
    }
    if (this.phase === "idle") {
      this.phase = "closed";
      this.cleanupUserSignal();
      return Promise.resolve();
    }
    if (this.phase === "connecting" || this.phase === "connected") {
      this.phase = "closing";
    }
    this.startupAbort?.abort();
    return (this.closePromise ??= this.finishClose());
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private async finishClose(): Promise<void> {
    try {
      if (this.startupPromise) await this.startupPromise;
      await this.shutdownSidecar();
    } finally {
      if (this.phase === "closing" || this.phase === "connecting" || this.phase === "connected") {
        this.phase = "closed";
      }
      this.cleanupUserSignal();
    }
  }

  private async shutdownSidecar(): Promise<void> {
    if (!this.sidecar) {
      if (this.phase !== "exited" && this.phase !== "closing") this.phase = "closed";
      return;
    }
    if (this.phase === "connecting" || this.phase === "connected") {
      this.phase = "closing";
    }
    this.sidecarShutdownPromise ??= this.sidecar.shutdown().then((exit: SidecarExit) => {
      if (this.phase === "closing" || this.phase === "connecting" || this.phase === "connected") {
        this.phase = exit.signal || (exit.code !== 0 && exit.code !== null) ? "exited" : "closed";
      }
    });
    await this.sidecarShutdownPromise;
  }

  private bindUserSignal(): void {
    const signal = this.options.signal;
    if (!signal) return;
    const onAbort = (): void => {
      this.closeReason ??= "signal";
      void this.close();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    this.userAbortCleanup = () => signal.removeEventListener("abort", onAbort);
  }

  private cleanupUserSignal(): void {
    this.userAbortCleanup?.();
    this.userAbortCleanup = undefined;
  }

  private validateOptions(): SpawnSidecarOptions {
    const raw = this.options as NexusClientOptions & Record<string, unknown>;
    if (raw.mode !== undefined && raw.mode !== "review" && raw.mode !== "read-only") {
      throw new NexusClientError("SPAWN_FAILED", "mode must be review or read-only");
    }
    if (raw.sandbox !== undefined && raw.sandbox !== "bwrap" && raw.sandbox !== "docker" && raw.sandbox !== "none") {
      throw new NexusClientError("SPAWN_FAILED", "sandbox must be bwrap, docker, or none");
    }
    if (raw.extraArgs !== undefined && (!Array.isArray(raw.extraArgs) || raw.extraArgs.some((arg) => typeof arg !== "string"))) {
      throw new NexusClientError("SPAWN_FAILED", "extraArgs must be an array of strings");
    }
    return {
      workspace: raw.workspace,
      endpoint: raw.endpoint,
      model: raw.model,
      mode: raw.mode,
      sandbox: raw.sandbox,
      authoritativeVerifier: raw.authoritativeVerifier,
      deliverableFiles: raw.deliverableFiles,
      env: raw.env,
      node: raw.node,
      sidecarScript: raw.sidecarScript,
      extraArgs: raw.extraArgs,
      readyTimeoutMs: raw.readyTimeoutMs,
    };
  }

  private fromSpawn(error: unknown): NexusClientError {
    if (error instanceof SidecarClientError && (error.code === "TIMEOUT" || error.code === "SPAWN_FAILED" || error.code === "CHILD_EXITED" || error.code === "ABORTED")) {
      return new NexusClientError(error.code, error.message);
    }
    if (error instanceof NexusClientError) return error;
    return new NexusClientError("SPAWN_FAILED", error instanceof Error ? error.message : String(error));
  }

  private fromNegotiation(error: unknown): NexusClientError {
    if (error instanceof SidecarClientError && error.code === "UNSUPPORTED_PROTOCOL") {
      return new NexusClientError("PROTOCOL_ERROR", error.message);
    }
    if (error instanceof SidecarClientError && error.code === "CHILD_EXITED") {
      this.phase = "exited";
      return new NexusClientError("CHILD_EXITED", error.message);
    }
    this.phase = "closed";
    return new NexusClientError("PROTOCOL_ERROR", error instanceof Error ? error.message : String(error));
  }
}

/**
 * @internal Test-only seam for injecting a scripted or custom sidecar spawner while keeping `NexusClientOptions` free
 * of process-authority overrides. Not re-exported from `cli/src/lib.ts`.
 */
export function createNexusClientWithSpawner(options: NexusClientOptions, spawner: SidecarSpawner): NexusClient {
  return new NexusClient(options, spawner);
}
