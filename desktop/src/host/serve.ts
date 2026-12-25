import { FrameDecoder, frame } from "../contracts/framing.js";
import { RpcServer } from "../contracts/rpc.js";
import { StreamRegistry } from "../contracts/streams.js";
import { DesktopError, LIMITS, VERSION, type Scope, type Hello } from "../contracts/protocol.js";
import { connectReadOnlySdk } from "./sdk.js";
import { Workspace } from "./workspace.js";
import { Files } from "./files.js";
import { Git } from "./git.js";
import { Terminals } from "./terminals.js";
import { Tools } from "./agents.js";
import { Agent } from "./agent.js";
import { agentOperations } from "../contracts/agent.js";
import { Tests } from "./tests.js";
import { probe, type Policy } from "../sandbox/adapter.js";
import * as path from "node:path";
import { existsSync } from "node:fs";

export function serve(): void {
  const decoder = new FrameDecoder();
  let workspace: Workspace | undefined;
  let files: Files, git: Git, terminals: Terminals, tools: Tools, tests: Tests, agent: Agent;
  const capabilities = [...Object.keys(agentOperations), "fs.document", "fs.write", "fs.create", "fs.move", "fs.remove", "fs.list", "fs.find", "fs.observe", "search.preview", "search.cancel", "search.apply", "git.inspect", "git.patch", "git.stage", "git.stageFile", "git.commit", "git.resolve", "pty.start", "pty.input", "pty.resize", "language.start", "language.call", "debug.start", "debug.call", "tests.discover", "tests.run"];
  const searches = new Map<string, AbortController>();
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
  const streams = new StreamRegistry(send, true);
  const server = new RpcServer(send, {
    "host.hello": (): Hello => {
      if (negotiated) throw new DesktopError("denied", "Hello already completed");
      negotiated = true;
      return { ...VERSION, build: process.env.NEXUS_DESKTOP_BUILD || "development",
      platform: process.platform as Hello["platform"], arch: process.arch as Hello["arch"],
      capabilities: ["workspace", ...capabilities, "fs.read", "health.heartbeat", "workspace.close", ...(existsSync(path.join(__dirname, "cli/dist/lib.js")) ? ["runtime.check"] : [])], frame: LIMITS.frame, credit: LIMITS.stream,
      heartbeatMs: LIMITS.heartbeatMs, leaseMs: LIMITS.leaseMs,
      posture: { state: "blocked", reason: "Agent execution requires a qualified sandbox" },
    }; },
    "workspace.open": async (p, signal) => {
      const { root, trusted } = p as { root: string; trusted: boolean };
      if (!negotiated || workspace || opening || closing) throw new DesktopError("denied", "Window already bound");
      opening = true;
      try {
        const opened = await Workspace.open(root, trusted);
        if (signal.aborted || closing) throw new DesktopError("cancelled", "Workspace open cancelled");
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
        if (signal.aborted || closing) throw new DesktopError("cancelled", "Workspace open cancelled");
        workspace = opened;
        files = new Files(opened); git = new Git(opened);
        const helper = path.join(__dirname, "NexusContainment.exe");
        terminals = new Terminals(opened, streams, existsSync(helper) ? helper : process.env.NEXUS_TEST_WINDOWS_HELPER);
        tools = new Tools(opened, files, streams); tests = new Tests(opened, files, streams);
        agent = new Agent(opened, files, streams, posture, __dirname);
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
    "agent.info": p => { requireScope(p as Scope); return agent.info(); },
    "agent.models": p => { requireScope(p as Scope); return agent.models(); },
    "agent.route": p => { const v = p as Scope & { provider: string; model: string }; requireScope(v); return agent.route({ provider: v.provider, model: v.model }); },
    "agent.resetRoute": p => { requireScope(p as Scope); return agent.resetRoute(); },
    "agent.childOpen": p => { const v = p as Scope & { turnId: string; callId: string }; requireScope(v); return agent.childOpen(v.turnId, v.callId); },
    "agent.child": p => { const v = p as Scope & { turnId: string; callId: string }; requireScope(v); return agent.childDetail(v.turnId, v.callId); },
    "agent.hunk": p => { const v = p as Scope & { turnId: string; hunkId: string }; requireScope(v); return agent.hunk(v.turnId, v.hunkId); },
    "agent.restore": p => { const v = p as Scope & { session: string }; requireScope(v); return agent.restore(v.session); },
    "agent.submit": p => { const v = p as Scope & { intent: Parameters<Agent["submit"]>[0]; prompt: string; files: Parameters<Agent["submit"]>[2]; operationId: string }; requireScope(v); return agent.submit(v.intent, v.prompt, v.files, v.operationId); },
    "agent.answer": p => { const v = p as Scope & { turnId: string; requestId: string; actionDigest: string; decision: "approve" | "deny" }; requireScope(v); return agent.answer({ turnId: v.turnId, requestId: v.requestId, actionDigest: v.actionDigest }, v.decision); },
    "agent.stop": p => { const v = p as Scope & { turnId: string }; requireScope(v); return agent.stop(v.turnId); },
    "agent.waiver": p => { const v = p as Scope & Parameters<Agent["requestWaiver"]>[0] & { reason: string }; requireScope(v); return agent.requestWaiver(v, v.reason); },
    "agent.waiverDecide": p => { const v = p as Scope & Parameters<Agent["decideWaiver"]>[0] & { reviewId: string; decision: "grant" | "deny" }; requireScope(v); return agent.decideWaiver(v, v.reviewId, v.decision); },
    "agent.gate": p => { requireScope(p as Scope); return agent.gate(); },
    "agent.inspectReceipt": p => { const v = p as Scope & { turnId: string }; requireScope(v); return agent.receipt(v.turnId); },
    "agent.export": p => {
      const v = p as Scope & { turnId: string }; requireScope(v);
      return { preview: agent.exportEvidence(v.turnId) };
    },
    "fs.read": async p => {
      const v = p as Scope & { uri: string };
      return requireScope(v).read(v, v.uri);
    },
    "fs.document": async p => { const v = p as Scope & { uri: string }; requireScope(v); return files.document(v.uri); },
    "fs.write": async p => { const v = p as Scope & { uri: string; revision: string; text: string }; requireScope(v); return files.write(v.uri, v.revision, v.text); },
    "fs.create": p => { const v = p as Scope & { uri: string; directory: boolean }; requireScope(v); return files.create(v.uri, v.directory); },
    "fs.move": p => { const v = p as Scope & { uri: string; destination: string; revision: string }; requireScope(v); return files.move(v.uri, v.destination, v.revision); },
    "fs.remove": p => { const v = p as Scope & { uri: string; revision: string }; requireScope(v); return files.remove(v.uri, v.revision); },
    "fs.list": async p => { const v = p as Scope & { uri: string }; requireScope(v); return files.list(v.uri); },
    "fs.find": p => { const v = p as Scope & { query: string }; requireScope(v); return files.find(v.query); },
    "fs.observe": p => {
      const v = p as Scope; requireScope(v);
      const stream = streams.open(v);
      try {
        const stop = files.watch(() => { void stream.write(Buffer.from("rescan")).catch(() => stream.end("failed")); });
        stream.whenEnded(stop);
      } catch { stream.end("failed"); throw new DesktopError("unavailable", "Watcher unavailable"); }
      return { stream: stream.id };
    },
    "search.preview": async (p, signal) => {
      const v = p as Scope & { root: string; query: string; includeIgnored?: boolean; operationId: string }; requireScope(v);
      if (searches.has(v.operationId) || searches.size >= 4) throw new DesktopError("denied", "Search unavailable");
      const abort = new AbortController(); searches.set(v.operationId, abort);
      const cancel = () => abort.abort();
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) abort.abort();
      try { return await files.search(v.root, v.query, v.includeIgnored, abort.signal); }
      finally { signal.removeEventListener("abort", cancel); searches.delete(v.operationId); }
    },
    "search.cancel": p => {
      const v = p as Scope & { operationId: string }; requireScope(v);
      const abort = searches.get(v.operationId); abort?.abort(); return { cancelled: !!abort };
    },
    "search.apply": async p => {
      const v = p as Scope & { uri: string; revision: string; query: string; replacement: string }; requireScope(v);
      const doc = await files.document(v.uri);
      if (doc.revision !== v.revision) throw new DesktopError("conflict", "Search result changed");
      let count = 0, offset = 0;
      while ((offset = doc.text.indexOf(v.query, offset)) !== -1) { count++; offset += v.query.length; }
      const projectedLength = doc.text.length + count * (v.replacement.length - v.query.length);
      if (projectedLength > LIMITS.chunk * 10) throw new DesktopError("overflow", "Replacement output too large");
      return files.write(v.uri, v.revision, doc.text.split(v.query).join(v.replacement));
    },
    "git.inspect": p => { requireScope(p as Scope); return git.inspect(); },
    "git.patch": p => { const v = p as Scope & { path: string; staged: boolean }; requireScope(v); return git.patch(v.path, v.staged); },
    "git.stage": p => { const v = p as Scope & { path: string; hunk: number; lines: number[]; head: string; index: string; patchDigest: string; reverse: boolean }; requireScope(v); return git.selection(v.path, v.hunk, v.lines, v.head, v.index, v.patchDigest, v.reverse); },
    "git.stageFile": p => { const v = p as Scope & { uri: string; revision: string; head: string; index: string }; requireScope(v); return git.stageFile(files, v.uri, v.revision, v.head, v.index); },
    "git.commit": p => { const v = p as Scope & { message: string; head: string; index: string }; requireScope(v); return git.commit(v.message, v.head, v.index); },
    "git.resolve": async p => {
      const v = p as Scope & { uri: string; revision: string; text: string }; requireScope(v);
      return files.write(v.uri, v.revision, v.text);
    },
    "pty.start": p => { const v = p as Scope & { rows: number; cols: number; task?: Parameters<Terminals["open"]>[2] }; requireScope(v); return terminals.open(v.rows, v.cols, v.task); },
    "pty.input": p => { const v = p as Scope & { stream: string; data: string }; requireScope(v); return terminals.input(v.stream, v.data); },
    "pty.resize": p => { const v = p as Scope & { stream: string; rows: number; cols: number }; requireScope(v); return terminals.resize(v.stream, v.rows, v.cols); },
    "language.start": p => { const v = p as Scope & { language: "typescript" | "rust" }; requireScope(v); return tools.language(v.language); },
    "language.call": p => { const v = p as Scope & { stream: string; method: string; params: unknown }; requireScope(v); return tools.languageCall(v.stream, v.method, v.params); },
    "debug.start": p => { const v = p as Scope & { language: "typescript" | "rust"; program: string; line: number }; requireScope(v); return tools.debug(v.language, v.program, v.line); },
    "debug.call": p => { const v = p as Scope & { stream: string; command: string; args: Record<string, unknown> }; requireScope(v); return tools.debugCall(v.stream, v.command, v.args); },
    "tests.discover": p => { const v = p as Scope & { language: "typescript" | "rust" }; requireScope(v); return tests.discover(v.language); },
    "tests.run": p => { const v = p as Scope & { targetId: string }; requireScope(v); return tests.run(v.targetId); },
    "workspace.close": p => {
      requireScope(p as Scope); closing = true;
      setTimeout(() => shutdown(0), 50).unref();
      return { closed: true };
    },
  }, streams);
  const timer = setInterval(() => {
    if (Date.now() - lastHeartbeat > LIMITS.leaseMs) shutdown(1);
  }, LIMITS.heartbeatMs);
  let shutdownStarted = false;
  function shutdown(code: number): void {
    if (shutdownStarted) return;
    shutdownStarted = true;
    clearInterval(timer); server.close(); for (const s of searches.values()) s.abort(); files?.close(); terminals?.close(); tools?.close(); void agent?.close(); closing = true;
    process.stdin.destroy();
    const deadline = setTimeout(() => process.exit(code), 1000);
    process.stdout.end(() => { clearTimeout(deadline); process.exit(code); });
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
