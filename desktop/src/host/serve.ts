import { FrameDecoder, frame } from "../contracts/framing.js";
import { RpcServer } from "../contracts/rpc.js";
import { StreamRegistry } from "../contracts/streams.js";
import { DesktopError, LIMITS, VERSION, type Scope, type Hello } from "../contracts/protocol.js";
import { connectReadOnlySdk } from "./sdk.js";
import { Workspace } from "./workspace.js";
import { probe, type Policy } from "../sandbox/adapter.js";
import * as path from "node:path";
import { existsSync } from "node:fs";

export function serve(): void {
  const decoder = new FrameDecoder();
  let workspace: Workspace | undefined;
  let opening = false;
  let negotiated = false;
  let lastHeartbeat = Date.now();
  let closing = false;
  const send = (value: unknown) => {
    if (process.stdout.writableLength > LIMITS.session) { shutdown(1); return; }
    process.stdout.write(frame(value));
  };
  const requireScope = (scope: Scope) => {
    if (!workspace || closing) throw new DesktopError("denied", "Workspace unavailable");
    workspace.check(scope); return workspace;
  };
  const streams = new StreamRegistry(send);
  const server = new RpcServer(send, {
    "host.hello": (): Hello => {
      if (negotiated) throw new DesktopError("denied", "Hello already completed");
      negotiated = true;
      return { ...VERSION, build: process.env.NEXUS_DESKTOP_BUILD || "development",
      platform: process.platform as Hello["platform"], arch: process.arch as Hello["arch"],
      capabilities: ["workspace", "fs.read", "health.heartbeat", "workspace.close", ...(existsSync(path.join(__dirname, "cli/dist/lib.js")) ? ["runtime.check"] : [])], frame: LIMITS.frame, credit: LIMITS.stream,
      heartbeatMs: LIMITS.heartbeatMs, leaseMs: LIMITS.leaseMs,
      posture: { state: "blocked", reason: "Agent execution requires a qualified sandbox" },
    }; },
    "workspace.open": async p => {
      const { root, trusted } = p as { root: string; trusted: boolean };
      if (!negotiated || workspace || opening || closing) throw new DesktopError("denied", "Window already bound");
      opening = true;
      try {
        const opened = await Workspace.open(root, trusted);
        const landlock = path.join(__dirname, "landlock-helper");
        const policy: Policy = {
          workspace: opened.displayPath, scope: opened.scope, revision: "desktop-v1", network: false,
          engine: process.platform === "darwin" ? "seatbelt" : process.platform === "win32" ? "windows-appcontainer" :
            existsSync(landlock) ? "bubblewrap-landlock" : "bubblewrap",
          helper: process.platform === "darwin" ? "/usr/bin/sandbox-exec" : process.platform === "win32" ?
            path.join(__dirname, "NexusContainment.exe") : "/usr/bin/bwrap",
          ...(existsSync(landlock) ? { landlockHelper: landlock } : {}),
          readOnly: [process.execPath],
        };
        const posture = await probe(policy, process.execPath);
        workspace = opened;
        lastHeartbeat = Date.now();
        return { ...opened.scope, root: opened.root, displayPath: opened.displayPath, posture };
      } finally { opening = false; }
    },
    "health.heartbeat": p => { requireScope(p as Scope); lastHeartbeat = Date.now(); return { alive: true }; },
    "runtime.check": async (p, signal) => {
      const root = requireScope(p as Scope).displayPath;
      if (!existsSync(path.join(__dirname, "cli/dist/lib.js"))) throw new DesktopError("unavailable", "Bundled SDK unavailable");
      const sdk = await connectReadOnlySdk(__dirname, root, signal);
      try { return { sdk: 3, sidecar: sdk.protocol }; } finally { await sdk.close(); }
    },
    "fs.read": async p => {
      const v = p as Scope & { uri: string };
      return requireScope(v).read(v, v.uri);
    },
    "workspace.close": p => {
      requireScope(p as Scope); closing = true;
      setTimeout(() => shutdown(0), 50).unref();
      return { closed: true };
    },
  }, streams);
  const timer = setInterval(() => {
    if (Date.now() - lastHeartbeat > LIMITS.leaseMs) shutdown(1);
  }, LIMITS.heartbeatMs);
  function shutdown(code: number): void {
    clearInterval(timer); server.close(); closing = true;
    process.stdin.destroy(); process.stdout.end(() => process.exit(code));
  }
  process.stdin.on("data", (chunk: Buffer) => {
    try {
      for (const msg of decoder.push(chunk)) void server.receive(msg).catch(() => shutdown(1));
    } catch { shutdown(1); }
  });
  process.stdin.on("end", () => { try { decoder.finish(); } finally { shutdown(0); } });
  process.stdin.on("error", () => shutdown(1));
  process.stdout.on("error", () => shutdown(1));
}
