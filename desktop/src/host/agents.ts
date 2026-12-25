import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { DesktopError, LIMITS } from "../contracts/protocol.js";
import { frame } from "../contracts/framing.js";
import type { Stream, StreamRegistry } from "../contracts/streams.js";
import type { Files } from "./files.js";
import type { Workspace } from "./workspace.js";
import { workspaceUri } from "../contracts/uri.js";
import { stopTree } from "./terminals.js";

/** LSP and DAP use Content-Length framing, with optional Content-Type headers. */
class Tool {
  private child: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private seq = 0;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  private closed = false;
  private initialized = false;
  private ready?: { resolve(): void; reject(e: Error): void; timer: NodeJS.Timeout };
  waitInitialized(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.ready = undefined; reject(new DesktopError("timeout", "Debugger initialization timed out")); }, 15000);
      this.ready = { resolve, reject, timer };
    });
  }
  constructor(exe: string, args: string[], cwd: string, private readonly event: (v: unknown) => void, private readonly exit: () => void, private readonly dap = false) {
    this.child = spawn(exe, args, { cwd, stdio: "pipe", detached: process.platform !== "win32", windowsHide: true, shell: false });
    this.child.stderr.resume(); this.child.stdin.on("error", () => this.close());
    this.child.on("error", () => this.close());
    this.child.on("exit", () => this.close());
    this.child.stdout.on("data", (chunk: Buffer) => {
      try {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        while (this.buffer.length) {
          const end = this.buffer.indexOf("\r\n\r\n");
          if (end < 0) { if (this.buffer.length > 256) throw new Error(); return; }
          if (end > 256) throw new Error();
          const length = Number(/(?:^|\r\n)Content-Length: (\d+)(?:\r\n|$)/i.exec(this.buffer.subarray(0, end).toString("ascii"))?.[1]);
          if (!length || length > LIMITS.frame) throw new Error();
          if (this.buffer.length < end + 4 + length) return;
          const msg = JSON.parse(this.buffer.subarray(end + 4, end + 4 + length).toString("utf8")) as Record<string, unknown>;
          this.buffer = this.buffer.subarray(end + 4 + length);
          if (this.dap && msg.type === "event" && msg.event === "initialized") {
            this.initialized = true;
            if (this.ready) { clearTimeout(this.ready.timer); this.ready.resolve(); this.ready = undefined; }
          }
          const key = Number(this.dap ? msg.request_seq : msg.id);
          const response = this.dap ? msg.type === "response" : !("method" in msg);
          const p = this.pending.get(key);
          if (response && p) {
            this.pending.delete(key); clearTimeout(p.timer);
            if ("error" in msg || (this.dap && msg.success !== true)) p.reject(new DesktopError("unavailable", "Tool request failed"));
            else p.resolve(this.dap ? msg.body : msg.result);
          } else if (this.dap ? msg.type === "event" : typeof msg.method === "string" && !("id" in msg)) this.event(msg);
          else if (!this.dap && typeof msg.method === "string" && "id" in msg) {
            this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unsupported client request" } });
          }
        }
      } catch { this.close(); }
    });
  }
  private send(msg: unknown) {
    if (this.closed || this.child.stdin.writableLength > LIMITS.session) throw new DesktopError("disconnected", "Tool disconnected");
    this.child.stdin.write(frame(msg));
  }
  request(method: string, params: unknown): Promise<unknown> {
    if (this.pending.size >= 32) return Promise.reject(new DesktopError("overflow", "Too many tool requests"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new DesktopError("timeout", "Tool timed out")); }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send(this.dap ? { seq: id, type: "request", command: method, arguments: params } : { jsonrpc: "2.0", id, method, params }); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }
  notify(method: string, params: unknown) { this.send({ jsonrpc: "2.0", method, params }); }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new DesktopError("disconnected", "Tool disconnected")); }
    this.pending.clear();
    if (this.ready) { clearTimeout(this.ready.timer); this.ready.reject(new DesktopError("disconnected", "Debugger disconnected")); this.ready = undefined; }
    if (this.child.pid) stopTree(this.child.pid, () => { this.child.kill(); });
    this.exit();
  }
}

const position = z.object({ line: z.number().int().nonnegative(), character: z.number().int().nonnegative() }).strict();
const location = z.object({ uri: z.string(), position: position.optional(), text: z.string().max(512 * 1024).optional(), newName: z.string().regex(/^[\p{L}_][\p{L}\p{N}_]*$/u).optional(), version: z.number().int().optional() }).strict();
export class Tools {
  private tools = new Map<string, { tool: Tool; stream: Stream; kind: "language" | "debug" }>();
  constructor(private readonly workspace: Workspace, private readonly files: Files, private readonly streams: StreamRegistry,
    private readonly commands = {
      typescript: { exe: "typescript-language-server", args: ["--stdio"] },
      rust: { exe: "rust-analyzer", args: [] as string[] },
      jsDebug: { exe: "js-debug-adapter", args: [] as string[] },
      rustDebug: { exe: "lldb-dap", args: [] as string[] },
    }) {}
  private create(exe: string, args: string[], kind: "language" | "debug") {
    if (this.tools.size >= 8) throw new DesktopError("overflow", "Too many tools");
    const stream = this.streams.open(this.workspace.scope);
    let chain = Promise.resolve(), queued = 0;
    const tool = new Tool(exe, args, this.workspace.displayPath, msg => {
      const size = Buffer.byteLength(JSON.stringify(msg));
      if (size > LIMITS.chunk || queued + size > LIMITS.stream) { stream.end("failed"); return; }
      queued += size;
      chain = chain.then(async () => {
        let mapped: unknown;
        try { mapped = kind === "language" ? await this.mapOut(msg) : msg; }
        catch { return; } // Ignore notifications referring to files outside this workspace.
        await stream.write(Buffer.from(JSON.stringify(mapped)));
      }).catch(() => stream.end("failed")).finally(() => { queued -= size; });
    }, () => {
      this.tools.delete(stream.id);
      void chain.then(() => stream.end("complete"), () => stream.end("failed"));
    }, kind === "debug");
    this.tools.set(stream.id, { tool, stream, kind });
    stream.whenEnded(() => tool.close());
    return { tool, stream };
  }
  private async mapOut(value: unknown): Promise<unknown> {
    if (typeof value === "string" && value.startsWith("file://")) {
      const rel = path.relative(this.workspace.displayPath, fileURLToPath(value));
      if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new DesktopError("denied", "Tool returned foreign path");
      return workspaceUri(this.workspace.scope.workspaceId, rel.split(path.sep).filter(Boolean));
    }
    if (Array.isArray(value)) return Promise.all(value.map(v => this.mapOut(v)));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const key = k.startsWith("file://") ? String(await this.mapOut(k)) : k;
        out[key] = await this.mapOut(v);
      }
      return out;
    }
    return value;
  }
  async language(language: "typescript" | "rust") {
    const command = this.commands[language];
    const { tool, stream } = this.create(command.exe, command.args, "language");
    try {
      const rootUri = pathToFileURL(this.workspace.displayPath).href;
      await tool.request("initialize", { processId: process.pid, rootUri, capabilities: { textDocument: { rename: { prepareSupport: false } } } });
      tool.notify("initialized", {});
      return { stream: stream.id };
    } catch (e) { stream.end("failed"); throw e; }
  }
  async languageCall(id: string, method: string, raw: unknown) {
    const s = this.tools.get(id);
    if (!s || s.kind !== "language") throw new DesktopError("denied", "Foreign language session");
    const p = location.parse(raw), target = await this.files.resolve(p.uri);
    const uri = pathToFileURL(target).href;
    let params: unknown;
    if (method === "textDocument/didOpen") params = { textDocument: { uri, languageId: target.endsWith(".rs") ? "rust" : "typescript", version: p.version ?? 1, text: p.text ?? (await this.files.document(p.uri)).text } };
    else if (method === "textDocument/didChange") {
      if (p.text === undefined || p.version === undefined) throw new DesktopError("invalid", "Version and text required");
      params = { textDocument: { uri, version: p.version }, contentChanges: [{ text: p.text }] };
    } else {
      if (!p.position || (method === "textDocument/rename" && !p.newName)) throw new DesktopError("invalid", "Position required");
      params = { textDocument: { uri }, position: p.position, ...(p.newName ? { newName: p.newName } : {}) };
    }
    if (method.endsWith("didOpen") || method.endsWith("didChange")) { s.tool.notify(method, params); return { result: null }; }
    return { result: await this.mapOut(await s.tool.request(method, params)) };
  }
  async debug(language: "typescript" | "rust", program: string, line: number) {
    const target = await this.files.resolve(program);
    const command = language === "typescript" ? this.commands.jsDebug : this.commands.rustDebug;
    const { tool, stream } = this.create(command.exe, command.args, "debug");
    try {
      await tool.request("initialize", { adapterID: language === "typescript" ? "pwa-node" : "lldb", linesStartAt1: true, columnsStartAt1: true, pathFormat: "path" });
      const launch = tool.request("launch", { program: target, cwd: this.workspace.displayPath, stopOnEntry: false });
      void launch.catch(() => {});
      await tool.waitInitialized();
      await tool.request("setBreakpoints", { source: { path: target }, breakpoints: [{ line }] });
      await tool.request("configurationDone", {});
      await launch;
      return { stream: stream.id };
    } catch (e) { stream.end("failed"); throw e; }
  }
  async debugCall(id: string, command: string, args: Record<string, unknown>) {
    const s = this.tools.get(id);
    if (!s || s.kind !== "debug") throw new DesktopError("denied", "Foreign debug session");
    const allowed = z.object({ threadId: z.number().int().optional(), frameId: z.number().int().optional(), variablesReference: z.number().int().optional() }).strict().parse(args);
    const result = await s.tool.request(command, allowed);
    if (command === "disconnect") s.stream.end("complete");
    return { result };
  }
  close() { for (const s of [...this.tools.values()]) s.stream.end("cancelled"); }
}
