import * as path from "node:path";
import * as fs from "node:fs/promises";
import { app } from "electron";
import { DesktopError } from "../contracts/protocol.js";
import { localLaunch } from "../host/runtime.js";
import type { Launch } from "../host/supervisor.js";
import type { RemoteRuntime } from "../ssh/provision.js";

export async function resolveLocal(): Promise<Launch> {
  if (!app.isPackaged) {
    const node = process.env.NEXUS_DESKTOP_DEV_NODE;
    if (!node || !path.isAbsolute(node)) throw new DesktopError("unavailable", "Start using the desktop development script");
    return { executable: node, args: [path.join(app.getAppPath(), "dist", "host.cjs")] };
  }
  const root = path.join(process.resourcesPath, "runtime");
  return localLaunch(path.join(root, "local"), await fs.readFile(path.join(root, "trust.pem"), "utf8"));
}
export async function resolveRemote(arch: "x64" | "arm64"): Promise<RemoteRuntime> {
  if (!app.isPackaged) throw new DesktopError("unavailable", "Remote provisioning requires packaged signed runtimes");
  const root = path.join(process.resourcesPath, "runtime");
  const base = path.join(root, "remote", "linux-" + arch);
  return { manifest: base + ".json", signature: base + ".sig", archive: base + ".tar", publicKey: await fs.readFile(path.join(root, "trust.pem"), "utf8") };
}
