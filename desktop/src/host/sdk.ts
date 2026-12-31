import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { DesktopError } from "../contracts/protocol.js";

/** The public SDK is loaded only on the execution host. Agent launch remains policy gated. */
export async function connectReadOnlySdk(runtime: string, workspace: string, signal?: AbortSignal) {
  const lib = pathToFileURL(path.join(runtime, "cli", "dist", "lib.js")).href;
  const sdk = await import(lib) as { NEXUS_LIB_API_VERSION: number; NexusClient: new (options: object) => {
    connect(): Promise<void>; close(): Promise<void>; readonly hello: { protocol?: number } | undefined;
  } };
  if (sdk.NEXUS_LIB_API_VERSION !== 3) throw new DesktopError("incompatible", "SDK version mismatch");
  const client = new sdk.NexusClient({
    workspace, mode: "read-only", node: path.join(runtime, process.platform === "win32" ? "node.exe" : "node"),
    sidecarScript: path.join(runtime, "cli", "dist", "sidecar.js"), signal, readyTimeoutMs: 15000,
  });
  try {
    await client.connect();
    if (client.hello?.protocol !== 1) throw new DesktopError("incompatible", "Sidecar protocol mismatch");
    return { protocol: 1 as const, close: () => client.close() };
  } catch (e) { await client.close(); throw e; }
}
