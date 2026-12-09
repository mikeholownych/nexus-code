/**
 * SDK-1 slice (i): session lifecycle over SidecarClient. Importing this module starts nothing. `connect` is the
 * only call that spawns a sidecar. The client speaks protocol 1 only; any other negotiated version shuts the child
 * down. A child that exits is not replaced.
 */
import {
  SidecarClient,
  SidecarClientError,
  spawnSidecar,
  type SidecarExit,
  type SpawnSidecarOptions,
} from "./sidecar_client.js";

/** Inclusive protocol versions this client will accept. No silent downgrade and no higher version. */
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

/** Distinct from SidecarClientError: a caller can tell an SDK failure from a raw client failure. */
export class NexusClientError extends Error {
  constructor(public readonly code: NexusClientErrorCode, message: string) {
    super(message);
    this.name = "NexusClientError";
  }
}

export interface NexusClientOptions {
  workspace: string;
  endpoint?: string;
  model?: string;
  /** "auto" is not offered. The sidecar's own default is "review". */
  mode?: "review" | "read-only";
  authoritativeVerifier?: string;
  deliverableFiles?: readonly string[];
  sandbox?: string;
  env?: NodeJS.ProcessEnv;
  node?: string;
  sidecarScript?: string;
  extraArgs?: readonly string[];
  /** How long connect waits for `hello` (default: the sidecar client's own 30 s). */
  readyTimeoutMs?: number;
  /** Test seam. Production connect uses spawnSidecar. */
  spawn?: (options: SpawnSidecarOptions) => Promise<SidecarClient>;
}

type Phase = "idle" | "connected" | "closed" | "exited";

export class NexusClient {
  private phase: Phase = "idle";
  private sidecar?: SidecarClient;
  private closePromise?: Promise<void>;

  constructor(private readonly options: NexusClientOptions) {}

  /** Spawns the sidecar, waits for `hello`, and negotiates protocol 1. A second call does not spawn again. */
  async connect(): Promise<void> {
    if (this.phase === "exited") {
      throw new NexusClientError("CHILD_EXITED", "the sidecar exited; this client does not start another");
    }
    if (this.phase === "closed") throw new NexusClientError("CLOSED", "the client is closed");
    if (this.phase === "connected") throw new NexusClientError("BUSY", "the client is already connected");
    const spawn = this.options.spawn ?? spawnSidecar;
    let sidecar: SidecarClient;
    try {
      sidecar = await spawn(this.spawnOptions());
    } catch (error) {
      throw this.fromSpawn(error);
    }
    this.sidecar = sidecar;
    sidecar.on("exit", () => {
      if (this.phase === "connected") this.phase = "exited";
    });
    try {
      const initialized = await sidecar.initialize(
        { name: "nexus-sdk", version: "1" },
        { protocol_min: NEXUS_PROTOCOL_MIN, protocol_max: NEXUS_PROTOCOL_MAX },
      );
      if (initialized.protocol < NEXUS_PROTOCOL_MIN || initialized.protocol > NEXUS_PROTOCOL_MAX) {
        await this.shutdown();
        throw new NexusClientError("PROTOCOL_ERROR", `the sidecar negotiated protocol ${initialized.protocol}, which this client does not speak`);
      }
      if (this.phase === "idle") this.phase = "connected";
    } catch (error) {
      if (error instanceof NexusClientError) throw error;
      await this.shutdown();
      throw this.fromNegotiation(error);
    }
  }

  /** Shuts the sidecar down. Safe to call more than once, and before connect. */
  async close(): Promise<void> {
    if (this.phase === "idle") {
      this.phase = "closed";
      return;
    }
    await this.shutdown();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private spawnOptions(): SpawnSidecarOptions {
    const { spawn: _spawn, ...options } = this.options;
    return options;
  }

  private async shutdown(): Promise<void> {
    if (!this.sidecar) {
      this.phase = "closed";
      return;
    }
    this.closePromise ??= this.sidecar.shutdown().then((exit: SidecarExit) => {
      this.phase = exit.signal || (exit.code !== 0 && exit.code !== null) ? "exited" : "closed";
    });
    await this.closePromise;
  }

  private fromSpawn(error: unknown): NexusClientError {
    if (error instanceof SidecarClientError && (error.code === "TIMEOUT" || error.code === "SPAWN_FAILED")) {
      return new NexusClientError(error.code, error.message);
    }
    if (error instanceof NexusClientError) return error;
    const message = error instanceof Error ? error.message : String(error);
    return new NexusClientError("SPAWN_FAILED", message);
  }

  private fromNegotiation(error: unknown): NexusClientError {
    if (error instanceof SidecarClientError && error.code === "UNSUPPORTED_PROTOCOL") {
      return new NexusClientError("PROTOCOL_ERROR", error.message);
    }
    if (error instanceof SidecarClientError && error.code === "CHILD_EXITED") {
      this.phase = "exited";
      return new NexusClientError("CHILD_EXITED", error.message);
    }
    const message = error instanceof Error ? error.message : String(error);
    return new NexusClientError("PROTOCOL_ERROR", message);
  }
}
