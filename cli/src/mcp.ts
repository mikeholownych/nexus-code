import { spawn, ChildProcess } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { ToolDefinition, ExecutionResult } from "./types.js";
import { RustCoreBridge } from "./tools.js";
import { baselineTools, createToolRegistry, type ToolRegistry } from "./core/tool_registry.js";
import { isWorkspaceFile, isWorkspaceTrusted, WORKSPACE_MCP_FILES } from "./workspace_trust.js";
import { decideManagedCommand, describeSource, permitsEgressHost, permitsMcpServer, type EffectivePolicy, type McpServerDescriptor } from "./core/managed_policy.js";
import { ManagedPolicyError } from "./core/managed_policy_load.js";
import { approvalDecisionSource, clampApprovalSettings, emitPolicyNotice, humanRequirementForEffect, managedPolicy, printableRefusal } from "./core/policy_runtime.js";
import { VERIFY_RESULT_SCHEMA_VERSION, verifyExitCode, type VerifyJsonError } from "./verify_contract.js";
import { pinBase, VerifyService, VERIFY_KILL_GRACE_MS, VERIFY_RECEIPT_URI_PREFIX, type PinnedBase, type VerifyServiceDeps } from "./core/verify_service.js";
import { sanitizeToolParametersSchema } from "./core/json_schema.js";
import { evaluateCapabilityAvailability, isCapabilityPermittedInReadOnly, type CapabilityPosture } from "./core/capability_availability.js";
import { AuthorityAdmissionEngine, isSafeReadOnlyCommand, READ_ONLY_MUTATING_CAPABILITY_ALLOWLIST } from "./core/authority.js";
import { ApprovalPolicy, type ApprovalMode, type PolicyContext } from "./core/approval_policy.js";
import { ExecutionSpine, extractTargetResources, type ExecutionReceipt } from "./core/spine.js";
import { createContextAdmission, createEvidenceEmission, IntegratorClient } from "./core/context_admission.js";
import { HookRegistry } from "./core/hooks.js";
import { InformationFlowBoundary } from "./core/egress.js";
import { inspectOutbound, sendsExternally } from "./core/egress_inspector.js";
import { EGRESS_SECRET_BLOCKED, splitSubcommands } from "./security.js";
import { decideCommand, describePrefix, NO_COMMAND_RULES, readCommandRulesFile, type CommandRuleSet } from "./core/command_rules.js";
import { KnowledgeGraph } from "./knowledge.js";
import { createManageKnowledgeHandler } from "./core/spine_handlers.js";
import { egressOriginOf, logAudit } from "./core/agent_support.js";
import { effectiveSearchBackendHosts } from "./search_web.js";
import { getBuildIdentity } from "./build_identity.js";
import { readResponseBodyWithSignal } from "./protocols/common.js";
import pc from "picocolors";

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  // Candidate #36: HTTP/SSE and WebSocket transports
  transport?: "stdio" | "sse" | "websocket" | "http";
  url?: string;
}

export interface McpConfigFile {
  mcpServers?: Record<string, McpServerConfig>;
}

export interface McpToolSchema {
  name: string;
  description?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, any>;
    required?: string[];
  };
}

export interface McpResourceSchema {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptSchema {
  name: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
}

/**
 * The environment an MCP server starts with: basic process, locale, proxy and CA-trust variables only (no credentials
 * or other secrets of the Nexus process), plus the server's own `env` from its configuration — which is where a server
 * that needs a token gets it.
 */
export function buildMcpEnvironment(customEnv?: Record<string, string>): Record<string, string> {
  const SAFE_VARS = new Set([
    "PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "USER", "LOGNAME",
    "SHELL", "TMPDIR", "NODE_PATH", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
    // Network access through a proxy and custom certificate authorities (no credentials are implied by these).
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  ]);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && SAFE_VARS.has(k)) {
      env[k] = v;
    }
  }
  if (customEnv) {
    for (const [k, v] of Object.entries(customEnv)) {
      if (v !== undefined) {
        env[k] = v;
      }
    }
  }
  return env;
}

/** A tool call may have reached its server, but Nexus did not receive a usable result. */
export class McpOutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpOutcomeUnknownError";
  }
}

/** The caller cancelled before the MCP request was sent, so no remote effect could have started. */
class McpRequestCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpRequestCancelledError";
  }
}

function rpcObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rpcResult(reply: unknown, id: number): unknown {
  if (!rpcObject(reply) || reply.jsonrpc !== "2.0" || reply.id !== id || "method" in reply ||
      ("error" in reply) === ("result" in reply)) {
    throw new McpOutcomeUnknownError("invalid or unrelated JSON-RPC reply");
  }
  if ("error" in reply) {
    const error = reply.error;
    if (!rpcObject(error) || !Number.isInteger(error.code) || typeof error.message !== "string") {
      throw new McpOutcomeUnknownError("invalid JSON-RPC error");
    }
    throw new Error(error.message || "MCP server rejected the request");
  }
  return reply.result;
}

function validToolContent(item: unknown): boolean {
  if (!rpcObject(item)) return false;
  switch (item.type) {
    case "text": return typeof item.text === "string";
    case "audio":
    case "image": return typeof item.mimeType === "string" && typeof item.data === "string";
    case "resource_link": return typeof item.uri === "string" && typeof item.name === "string";
    case "resource": return rpcObject(item.resource) && typeof item.resource.uri === "string" &&
      (typeof item.resource.text === "string" || typeof item.resource.blob === "string");
    default: return false;
  }
}

/** These responses identify a missing/unsupported route and allow the legacy endpoint to be tried. */
const MCP_ROUTE_ABSENT = new Set([404, 405, 501]);

type InventoryKind = "tools" | "resources" | "prompts";
const MAX_INVENTORY_PAGES = 100;

export class McpConnection {
  private incomplete: InventoryKind[] = [];

  public get discoveryIncomplete(): readonly InventoryKind[] | undefined {
    return this.incomplete.length ? [...this.incomplete] : undefined;
  }

  public serverName: string;
  public config: McpServerConfig;
  public transport: "stdio" | "sse" | "websocket" | "http" = "stdio";
  /** Bounded detail used by the one startup notice for a failed connection. */
  public lastConnectError = "";
  private child: ChildProcess | null = null;
  private ws: any = null;
  private httpEndpoint?: string;
  private readonly httpRequests = new Set<AbortController>();
  private openingSocket?: () => void;
  private generation = 0;
  private nextRequestId: number = 1;
  private pendingRequests: Map<number, { resolve: (val: any) => void; reject: (err: any) => void }> = new Map();
  private tools: McpToolSchema[] = [];
  private resources: McpResourceSchema[] = [];
  private prompts: McpPromptSchema[] = [];
  public connected: boolean = false;
  private stdoutBuffer: string = "";

  constructor(serverName: string, config: McpServerConfig) {
    this.serverName = serverName;
    this.config = config;
    if (config.transport) {
      this.transport = config.transport;
    } else if (config.url) {
      if (config.url.startsWith("ws://") || config.url.startsWith("wss://")) {
        this.transport = "websocket";
      } else {
        this.transport = "sse";
      }
    } else {
      this.transport = "stdio";
    }
  }

  /**
   * GV-5: what managed policy decides on, before anything is started. It names what `connect` would reach: the URL
   * only when the transport uses it, else the program. A program given as a bare name is found through PATH at spawn,
   * so it has no path a `command:` entry could pin, and can be admitted by name only.
   */
  public policyDescriptor(fromWorkspace: boolean): McpServerDescriptor {
    const { command, url } = this.config;
    if (url && (this.transport === "websocket" || this.transport === "sse" || this.transport === "http")) return { name: this.serverName, url: String(url), fromWorkspace };
    return { name: this.serverName, ...(typeof command === "string" && path.isAbsolute(command) ? { command } : {}), fromWorkspace };
  }

  public async connect(): Promise<boolean> {
    if (this.child || this.ws || this.connected || this.httpRequests.size) this.disconnect();
    this.incomplete = [];
    this.tools = [];
    this.resources = [];
    this.prompts = [];
    const generation = this.generation;
    this.lastConnectError = "";
    try {
      const ok = this.transport === "websocket" && this.config.url
        ? await this.connectWebSocket(this.config.url)
        : (this.transport === "sse" || this.transport === "http") && this.config.url
          ? await this.connectHttp()
          : await this.connectStdio();
      if (generation !== this.generation) return false;
      this.connected = ok;
      return ok;
    } catch (err) {
      this.lastConnectError = (err instanceof Error ? err.message : String(err)).replace(/[\r\n]/g, " ").slice(0, 200);
      return false;
    } finally {
      if (generation === this.generation && !this.connected) this.disconnect();
    }
  }

  private async connectStdio(): Promise<boolean> {
    if (!this.config.command) return false;

    const env = buildMcpEnvironment(this.config.env);
    const cwd = this.config.cwd || process.cwd();

    this.child = spawn(this.config.command, this.config.args || [], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const child = this.child;
    const lost = () => {
      if (this.child === child) this.disconnect();
    };
    child.on("error", lost);
    child.stdin?.on("error", lost);
    child.stdout?.on("error", lost);
    child.stderr?.on("error", lost);
    child.stderr?.resume();
    // The stream owns its UTF-8 decoder. Wait for stdout EOF, not process
    // exit, so a reply written immediately before exit is still delivered.
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (data: string) => {
      if (this.child === child) this.handleLineBuffer(data);
    });
    child.stdout?.on("end", lost);
    child.on("close", lost);

    return await this.performHandshake();
  }

  private async connectHttp(): Promise<boolean> {
    // Negotiate with initialize itself. An unrelated SSE probe cannot prove
    // that a server accepts requests on either POST endpoint.
    this.httpEndpoint = undefined;
    this.connected = false;
    return this.performHandshake();
  }

  private async connectWebSocket(url: string): Promise<boolean> {
    if (typeof globalThis.WebSocket === "undefined") return false;
    const socket = new globalThis.WebSocket(url);
    this.ws = socket;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("WS timeout")), 5000);
      this.openingSocket = () => {
        clearTimeout(timeout);
        reject(new Error("MCP WebSocket closed before opening"));
      };
      socket.onopen = () => {
        if (this.ws !== socket) return;
        clearTimeout(timeout);
        this.openingSocket = undefined;
        resolve();
      };
      socket.onclose = socket.onerror = () => {
        if (this.ws === socket) this.disconnect();
      };
      socket.onmessage = event => {
        if (this.ws === socket) this.handleJsonRpcMessage(String(event.data));
      };
    });
    return this.ws === socket && await this.performHandshake();
  }

  private async discover<T>(kind: InventoryKind, destination: T[], generation: number): Promise<void> {
    const items: T[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < MAX_INVENTORY_PAGES; page++) {
        const result = await this.sendRequest(kind + "/list", cursor === undefined ? {} : { cursor }, 4000);
        if (generation !== this.generation) return;
        const entries = result?.[kind];
        if (!Array.isArray(entries) || !entries.every(item => rpcObject(item) &&
            typeof item.name === "string" && (kind !== "resources" || typeof item.uri === "string"))) break;
        for (const entry of entries) items.push(entry);
        // An absent, null or empty cursor all mean the last page.
        if (result.nextCursor === undefined || result.nextCursor === null || result.nextCursor === "") {
          for (const item of items) destination.push(item);
          return;
        }
        if (typeof result.nextCursor !== "string" || cursors.has(result.nextCursor)) break;
        cursor = result.nextCursor;
        cursors.add(result.nextCursor);
      }
    } catch {
      // Do not expose a partial inventory as the complete set of capabilities.
    }
    if (generation === this.generation) this.incomplete.push(kind);
  }

  private async performHandshake(): Promise<boolean> {
    const generation = this.generation;
    try {
      // Handshake: initialize
      const initResult = await this.sendRequest("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {
          tools: {},
          resources: {},
          prompts: {},
        },
        clientInfo: {
          name: "nexus-code",
          version: getBuildIdentity().version,
        },
      });

      if (generation !== this.generation || !initResult) {
        return false;
      }

      // Send initialized notification
      this.sendNotification("notifications/initialized", {});

      const capabilities = initResult.capabilities;
      if (capabilities?.tools !== undefined || !capabilities) {
        await this.discover("tools", this.tools, generation);
      }
      if (generation !== this.generation) return false;
      if (capabilities?.resources !== undefined) {
        await this.discover("resources", this.resources, generation);
      }
      if (generation !== this.generation) return false;
      if (capabilities?.prompts !== undefined) {
        await this.discover("prompts", this.prompts, generation);
      }
      return generation === this.generation;
    } catch {
      return false;
    }
  }

  private handleLineBuffer(chunk: string): void {
    this.stdoutBuffer += chunk;
    const lines = this.stdoutBuffer.split("\n");
    this.stdoutBuffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      this.handleJsonRpcMessage(trimmed);
    }
  }

  private handleJsonRpcMessage(raw: string): void {
    try {
      const msg = JSON.parse(raw);
      if (!rpcObject(msg)) return;
      if ("method" in msg) {
        if (msg.jsonrpc === "2.0" && msg.method === "ping" &&
            (typeof msg.id === "number" || typeof msg.id === "string")) {
          const response = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} });
          if (this.transport === "websocket") this.ws?.send(response);
          else this.child?.stdin?.write(response + "\n");
        }
        return;
      }
      if (typeof msg.id !== "number") return;
      const pending = this.pendingRequests.get(msg.id);
      if (!pending) return;
      this.pendingRequests.delete(msg.id);
      try {
        pending.resolve(rpcResult(msg, msg.id));
      } catch (error) {
        pending.reject(error);
      }
    } catch {
      // Ignore non-JSON line output from MCP servers (logs, etc.)
    }
  }

  public async sendRequest(method: string, params?: any, timeoutMs: number = 30000, signal?: AbortSignal): Promise<any> {
    const id = this.nextRequestId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: params || {},
    });

    if (signal?.aborted) throw new McpRequestCancelledError(`MCP request '${method}' was cancelled before it was sent`);

    if (this.transport === "websocket" && this.ws) {
      return new Promise((resolve, reject) => {
        const finish = (action: () => void): void => {
          clearTimeout(timeout);
          signal?.removeEventListener("abort", abort);
          action();
        };
        const cancel = (message: string): void => {
          if (!this.pendingRequests.has(id)) return;
          this.pendingRequests.delete(id);
          if (method !== "initialize") this.sendCancellation(id, message);
          finish(() => reject(method === "tools/call" ? new McpOutcomeUnknownError(message) : new McpRequestCancelledError(message)));
        };
        const timeout = setTimeout(() => cancel(`MCP WS request '${method}' timed out after ${timeoutMs}ms`), timeoutMs);
        const abort = (): void => cancel(`MCP WS request '${method}' was cancelled after it was sent`);
        this.pendingRequests.set(id, {
          resolve: (val) => finish(() => resolve(val)),
          reject: (err) => finish(() => reject(err)),
        });
        signal?.addEventListener("abort", abort, { once: true });
        try {
          this.ws.send(payload);
        } catch (err: any) {
          this.pendingRequests.delete(id);
          finish(() => reject(method === "tools/call" ? new McpOutcomeUnknownError(`MCP WS request '${method}' send failed (${err?.message ?? err})`) : err));
        }
      });
    }

    if ((this.transport === "sse" || this.transport === "http") && this.config.url) {
      const cleanUrl = this.config.url.replace(/\/+$/, "");
      const requestController = new AbortController();
      this.httpRequests.add(requestController);
      const cancelReason = (reason: string): void => {
        if (method !== "initialize") this.sendCancellation(id, reason);
        requestController.abort(new Error(reason));
      };
      const timeout = setTimeout(() => cancelReason(`MCP request '${method}' timed out after ${timeoutMs}ms`), timeoutMs);
      const abort = (): void => cancelReason(`MCP request '${method}' was cancelled after it was sent`);
      signal?.addEventListener("abort", abort, { once: true });
      const post = (target: string) => fetch(target, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        redirect: "error",
        signal: requestController.signal,
      });
      const execute = async (): Promise<any> => {
        let endpoint = this.httpEndpoint ?? `${cleanUrl}/message`;
        let res: Response;
        if (method === "tools/call") {
          // A lost response does not prove the server did not perform the effect. Never retransmit an ambiguous call.
          let first: Response;
          try {
            first = await post(endpoint);
          } catch (err: any) {
            throw new McpOutcomeUnknownError(`tools/call to '${this.serverName}' got no answer (${err?.message ?? err})`);
          }
          if (!this.httpEndpoint && MCP_ROUTE_ABSENT.has(first.status)) {
            await first.body?.cancel().catch(() => {});
            try {
              res = await post(cleanUrl);
            } catch (err: any) {
              throw new McpOutcomeUnknownError(`tools/call to '${this.serverName}' got no answer from the legacy endpoint (${err?.message ?? err})`);
            }
            if (!res.ok && !MCP_ROUTE_ABSENT.has(res.status)) {
              throw new McpOutcomeUnknownError(`tools/call to '${this.serverName}' received HTTP ${res.status} from the legacy endpoint; the effect may have happened`);
            }
          } else {
            res = first;
            if (!res.ok) {
              throw new McpOutcomeUnknownError(`tools/call to '${this.serverName}' received HTTP ${res.status}; the effect may have happened`);
            }
          }
        } else {
          // Discovery and other read requests retain legacy fallback behavior.
          try {
            res = await post(endpoint);
          } catch (error) {
            if (this.httpEndpoint || requestController.signal.aborted) throw error;
            endpoint = cleanUrl;
            res = await post(endpoint);
          }
          if (!this.httpEndpoint && endpoint !== cleanUrl && MCP_ROUTE_ABSENT.has(res.status)) {
            await res.body?.cancel().catch(() => {});
            endpoint = cleanUrl;
            res = await post(endpoint);
          }
        }

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}: ${res.statusText}`);
        }
        let data: any;
        try {
          data = await readResponseBodyWithSignal(res, () => res.json(), requestController.signal);
        } catch (err: any) {
          if (method === "tools/call") {
            throw new McpOutcomeUnknownError(`tools/call to '${this.serverName}' returned an unreadable response (${err?.message ?? err})`);
          }
          throw err;
        }
        const result = rpcResult(data, id);
        if (method === "initialize") {
          if (!rpcObject(result)) throw new Error("Invalid MCP initialization result");
          this.httpEndpoint = endpoint;
        }
        return result;
      };
      return execute().finally(() => {
        this.httpRequests.delete(requestController);
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
      });
    }

    if (!this.child || !this.child.stdin || this.child.killed) {
      throw new Error(`MCP Server '${this.serverName}' is not running`);
    }

    return new Promise((resolve, reject) => {
      const finish = (action: () => void): void => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        action();
      };
      const cancel = (message: string): void => {
        if (!this.pendingRequests.has(id)) return;
        this.pendingRequests.delete(id);
        if (method !== "initialize") this.sendCancellation(id, message);
        finish(() => reject(method === "tools/call" ? new McpOutcomeUnknownError(message) : new McpRequestCancelledError(message)));
      };
      const timeout = setTimeout(() => cancel(`MCP request '${method}' timed out after ${timeoutMs}ms`), timeoutMs);
      const abort = (): void => cancel(`MCP request '${method}' was cancelled after it was sent`);
      this.pendingRequests.set(id, {
        resolve: (val) => finish(() => resolve(val)),
        reject: (err) => finish(() => reject(err)),
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.child!.stdin!.write(payload + "\n");
      } catch (err: any) {
        this.pendingRequests.delete(id);
        finish(() => reject(method === "tools/call" ? new McpOutcomeUnknownError(`MCP request '${method}' send failed (${err?.message ?? err})`) : err));
      }
    });
  }

  private sendCancellation(requestId: number, reason: string): void {
    const payload = JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason } });
    try {
      if (this.transport === "websocket" && this.ws) this.ws.send(payload);
      else if (this.transport === "stdio" && this.child?.stdin && !this.child.killed) this.child.stdin.write(`${payload}\n`);
      else if ((this.transport === "sse" || this.transport === "http") && this.config.url) {
        const cleanUrl = this.config.url.replace(/\/+$/, "");
        const options = { method: "POST", headers: { "Content-Type": "application/json" }, body: payload, signal: AbortSignal.timeout(500) };
        void fetch(this.httpEndpoint ?? `${cleanUrl}/message`, options).then(async (response) => {
          if (!this.httpEndpoint && MCP_ROUTE_ABSENT.has(response.status)) await fetch(cleanUrl, options).then((fallback) => fallback.body?.cancel()).catch(() => {});
          else await response.body?.cancel();
        }).catch(() => {});
      }
    } catch {
      // Cancellation is advisory; the call result remains unknown after it was sent.
    }
  }

  public sendNotification(method: string, params?: any): void {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      params: params || {},
    });

    if (this.transport === "websocket" && this.ws) {
      try {
        this.ws.send(payload);
      } catch {}
      return;
    }

    if ((this.transport === "sse" || this.transport === "http") && this.config.url) {
      const cleanUrl = this.config.url.replace(/\/+$/, "");
      fetch(this.httpEndpoint ?? `${cleanUrl}/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
      }).then(response => response.body?.cancel()).catch(() => {});
      return;
    }

    if (!this.child || !this.child.stdin || this.child.killed) return;
    this.child.stdin.write(payload + "\n");
  }

  public getTools(): McpToolSchema[] {
    return this.tools;
  }

  public getResources(): McpResourceSchema[] {
    return this.resources;
  }

  public getPrompts(): McpPromptSchema[] {
    return this.prompts;
  }

  public async readResource(uri: string): Promise<string> {
    const res = await this.sendRequest("resources/read", { uri });
    if (res && Array.isArray(res.contents) && res.contents.length > 0) {
      if (res.contents.length > 1) return JSON.stringify(res.contents);
      const item = res.contents[0];
      return item?.text ?? item?.blob ?? JSON.stringify(item);
    }
    return typeof res === "string" ? res : JSON.stringify(res, null, 2);
  }

  public async getPrompt(name: string, args: Record<string, string> = {}): Promise<{ description?: string; messages: any[] }> {
    const res = await this.sendRequest("prompts/get", { name, arguments: args });
    return {
      description: res.description,
      messages: res.messages || [],
    };
  }

  public async callTool(toolName: string, args: Record<string, any>, timeoutMs?: number, signal?: AbortSignal): Promise<ExecutionResult> {
    if (signal?.aborted) return { success: false, output: "", cancelled: true, error: "MCP call cancelled before it was sent." };
    try {
      const res = await this.sendRequest("tools/call", {
        name: toolName,
        arguments: args,
      }, timeoutMs, signal);

      // Legacy servers can return plain text. Standard results must carry
      // an explicit content array, which may legitimately be empty.
      if (typeof res === "string") return { success: true, output: res };
      if (!rpcObject(res) || !Array.isArray(res.content) ||
          !res.content.every(validToolContent) || ("isError" in res && typeof res.isError !== "boolean")) {
        throw new McpOutcomeUnknownError("the server returned an invalid tool result");
      }

      let textOutput = "";
      for (const item of res.content) {
        if (item.type === "text") {
          textOutput += (textOutput ? "\n" : "") + item.text;
        } else if (item.type === "image") {
          textOutput += (textOutput ? "\n" : "") + `[MCP Image Content (${item.mimeType || "image"})]`;
        } else {
          textOutput += (textOutput ? "\n" : "") + JSON.stringify(item);
        }
      }

      const isError = res.isError === true;
      return {
        success: !isError,
        output: textOutput,
        ...(isError ? { error: textOutput } : {}),
      };
    } catch (err: any) {
      if (err instanceof McpRequestCancelledError) {
        return { success: false, output: "", cancelled: true, error: err.message };
      }
      if (err instanceof McpOutcomeUnknownError) {
        return {
          success: false,
          output: "",
          outcomeUnknown: true,
          error: `MCP call outcome unknown: ${err.message}. The tool may have run; check its effect before retrying, do not assume it failed.`,
        };
      }
      return {
        success: false,
        output: "",
        error: `MCP call failed: ${err.message}`,
      };
    }
  }

  public disconnect(): void {
    this.generation++;
    this.connected = false;
    this.stdoutBuffer = "";
    this.openingSocket?.();
    this.openingSocket = undefined;
    for (const controller of this.httpRequests) controller.abort();
    this.httpRequests.clear();
    for (const pending of this.pendingRequests.values()) {
      pending.reject(new McpOutcomeUnknownError("MCP transport closed before the reply arrived"));
    }
    this.pendingRequests.clear();
    if (this.child) {
      try {
        this.child.stdin?.end();
        this.child.stdout?.destroy();
        this.child.stderr?.destroy();
        this.child.kill("SIGTERM");
      } catch {}
      this.child = null;
    }
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close();
      } catch {}
    }
  }
}

/** MCP configuration files Nexus reads, in precedence order (the first definition of a server name wins). */
export function mcpConfigFiles(workspace: string, trusted: boolean = false, readOnly: boolean = false): string[] {
  const configs: string[] = [];
  if (trusted && !readOnly) configs.push(...WORKSPACE_MCP_FILES.map((file) => path.join(workspace, file)));
  configs.push(
    path.join(os.homedir(), ".config", "nexus", "mcp.json"),
    path.join(os.homedir(), ".nexus", "mcp.json"),
    path.join(os.homedir(), ".config", "opencode", "mcp.json"),
  );
  return configs;
}

export class McpClientManager {
  private static activeManagers: Set<McpClientManager> = new Set();
  private workspace: string;
  private readOnly: boolean;
  private trusted: boolean;
  private connections: Map<string, McpConnection> = new Map();
  private readonly ambiguousTools = new Set<string>();
  private toolToServerMap: Map<string, { server: McpConnection; originalName: string; serverName: string }> = new Map();
  private sanitizedToolSchemas: Map<string, Record<string, any>> = new Map();
  private rejectedToolSchemas: Map<string, string> = new Map();
  private readonly policy: () => EffectivePolicy;
  private readonly notify: (notice: string) => void;
  private policyRefusals: string[] = [];
  private readonly connecting = new Set<McpConnection>();
  private lifecycle = 0;
  private connectingServer: string | undefined;
  private configProblems: string[] = [];
  private failedConnects: Array<{ name: string; error: string }> = [];
  private joinNotified = new Set<string>();

  private async startConnection(conn: McpConnection): Promise<boolean> {
    McpClientManager.activeManagers.add(this);
    this.connecting.add(conn);
    try {
      return await conn.connect() && this.connecting.has(conn);
    } finally {
      this.connecting.delete(conn);
    }
  }

  constructor(workspace: string, options: { readOnly?: boolean; trusted?: boolean; policy?: () => EffectivePolicy; notify?: (notice: string) => void } = {}) {
    this.workspace = path.resolve(workspace);
    this.readOnly = options.readOnly ?? false;
    this.trusted = options.trusted ?? isWorkspaceTrusted(this.workspace, this.readOnly);
    this.policy = options.policy ?? managedPolicy;
    this.notify = options.notify ?? emitPolicyNotice;
    McpClientManager.activeManagers.add(this);
  }

  /**
   * GV-5: the managed policy's refusal of a server, decided before it is started; undefined when it may start. The
   * refusal names the policy source and is told to the operator. A policy that cannot be read admits no server.
   */
  private refusedByPolicy(conn: McpConnection, fromWorkspace: boolean): string | undefined {
    let message: string | undefined;
    try {
      const decision = permitsMcpServer(this.policy(), conn.policyDescriptor(fromWorkspace));
      if (!decision.allowed) message = decision.message;
    } catch (error) {
      if (!(error instanceof ManagedPolicyError)) throw error;
      message = `MCP server '${conn.serverName}' is not started: the managed policy cannot be read (${error.tier} tier, ${error.file}).`;
    }
    if (message === undefined) return undefined;
    message = printableRefusal(message);
    this.policyRefusals.push(message);
    this.notify(`nexus: ${message}`);
    return message;
  }

  /** The servers managed policy refused since the last load, each with the policy source. */
  public getPolicyRefusals(): string[] {
    return [...this.policyRefusals];
  }

  public static shutdownAllGlobal(): void {
    for (const m of McpClientManager.activeManagers) {
      m.shutdownAll();
    }
    McpClientManager.activeManagers.clear();
  }

  public async loadAndConnect(): Promise<void> {
    this.shutdownAll();
    const lifecycle = this.lifecycle;
    McpClientManager.activeManagers.add(this);
    this.policyRefusals = [];
    this.configProblems = [];
    this.failedConnects = [];
    this.joinNotified.clear();

    for (const file of mcpConfigFiles(this.workspace, this.trusted, this.readOnly)) {
      if (fs.existsSync(file)) {
        try {
          const content = fs.readFileSync(file, "utf-8");
          const config = JSON.parse(content) as McpConfigFile;
          const fromWorkspace = isWorkspaceFile(this.workspace, file);
          if (config.mcpServers && typeof config.mcpServers === "object") {
            for (const [name, serverCfg] of Object.entries(config.mcpServers)) {
              if ((serverCfg.command || serverCfg.url) && !this.connections.has(name)) {
                const conn = new McpConnection(name, serverCfg);
                if (this.refusedByPolicy(conn, fromWorkspace)) continue;
                this.connectingServer = name;
                let ok = false;
                try {
                  ok = await this.startConnection(conn);
                } finally {
                  if (this.connectingServer === name) this.connectingServer = undefined;
                }
                if (lifecycle !== this.lifecycle) return;
                if (ok) {
                  this.installConnection(name, conn);
                } else this.failedConnects.push({ name, error: conn.lastConnectError || "connection failed" });
              }
            }
          }
        } catch (err) {
          this.configProblems.push(`${file}: not valid JSON (Nexus ignores the whole file): ${(err instanceof Error ? err.message : String(err)).replace(/[\r\n]/g, " ").slice(0, 200)}`);
        }
      }
    }

    this.rebuildToolMap();
  }

  /** The MCP server currently inside connect(), if the startup join budget expires first. */
  public connectingServerName(): string | undefined {
    return this.connectingServer;
  }

  public markJoinTimeout(name: string): void {
    this.joinNotified.add(name);
  }

  public drainStartupProblems(): { config: string[]; connects: Array<{ name: string; error: string }> } {
    const config = this.configProblems;
    const connects = this.failedConnects.filter((item) => !this.joinNotified.has(item.name));
    this.configProblems = [];
    this.failedConnects = [];
    return { config, connects };
  }

  public connectedServerNames(): string[] {
    return [...this.connections.values()].filter((conn) => conn.connected).map((conn) => conn.serverName);
  }

  private installConnection(name: string, connection: McpConnection): void {
    McpClientManager.activeManagers.add(this);
    const old = this.connections.get(name);
    this.connections.set(name, connection);
    if (old && old !== connection) old.disconnect();
  }

  public addConnection(name: string, connection: McpConnection): void {
    if (this.refusedByPolicy(connection, false)) return;
    this.installConnection(name, connection);
    this.rebuildToolMap();
  }

  /**
   * Add and persist an MCP server configuration (Candidate #42)
   */
  public async addServer(
    name: string,
    config: McpServerConfig,
    saveToConfig: boolean = true
  ): Promise<{
    success: boolean;
    error?: string;
    toolCount: number;
    resourceCount: number;
    promptCount: number;
    /** Whether the configuration reached disk; undefined when saveToConfig is false. */
    persisted?: boolean;
    persistError?: string;
  }> {
    const conn = new McpConnection(name, config);
    const refusal = this.refusedByPolicy(conn, false);
    if (refusal) return { success: false, error: refusal, toolCount: 0, resourceCount: 0, promptCount: 0 };
    const lifecycle = this.lifecycle;
    const connected = await this.startConnection(conn);
    if (!connected || lifecycle !== this.lifecycle) {
      return {
        success: false,
        error: `Failed to connect to MCP server '${name}'`,
        toolCount: 0,
        resourceCount: 0,
        promptCount: 0,
      };
    }

    this.installConnection(name, conn);
    this.rebuildToolMap();

    let persisted: boolean | undefined;
    let persistError: string | undefined;
    if (saveToConfig) {
      const configDir = path.join(os.homedir(), ".config", "nexus");
      const configFile = path.join(configDir, "mcp.json");
      const temp = `${configFile}.${process.pid}.tmp`;
      try {
        fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
        // A server's env may hold its token; never leave the file or its directory group/world readable.
        fs.chmodSync(configDir, 0o700);
        let existing: McpConfigFile = {};
        if (fs.existsSync(configFile)) {
          // Never replace a config we cannot parse: that would silently drop every other server definition.
          const raw = fs.readFileSync(configFile, "utf-8");
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            // Do not echo the parser message: it quotes the malformed input, which may contain a server token.
            throw new Error(`${configFile} is not valid JSON; left untouched`);
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`${configFile} is not a JSON object; left untouched`);
          }
          existing = parsed as McpConfigFile;
        }
        if (existing.mcpServers === undefined) {
          existing.mcpServers = {};
        } else if (
          !existing.mcpServers ||
          typeof existing.mcpServers !== "object" ||
          Array.isArray(existing.mcpServers)
        ) {
          throw new Error(`${configFile}: mcpServers is not an object; left untouched`);
        }
        existing.mcpServers[name] = config;
        // Write a private temporary file, then replace the target atomically (following an existing symlink target).
        fs.writeFileSync(temp, JSON.stringify(existing, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
        fs.chmodSync(temp, 0o600);
        fs.renameSync(temp, fs.existsSync(configFile) ? fs.realpathSync(configFile) : configFile);
        persisted = true;
      } catch (err: any) {
        try {
          fs.unlinkSync(temp);
        } catch {}
        persisted = false;
        persistError = err?.message ?? String(err);
        console.error(pc.yellow(`Warning: Connected to MCP server, but failed to persist config: ${persistError}`));
      }
    }

    return {
      success: true,
      toolCount: conn.getTools().length,
      resourceCount: conn.getResources().length,
      promptCount: conn.getPrompts().length,
      ...(persisted === undefined ? {} : { persisted, persistError }),
    };
  }

  private rebuildToolMap(): void {
    this.toolToServerMap.clear();
    this.sanitizedToolSchemas.clear();
    this.rejectedToolSchemas.clear();
    this.ambiguousTools.clear();
    const seen = new Set<string>();

    for (const [serverName, conn] of this.connections.entries()) {
      if (!conn.connected) continue;

      for (const t of conn.getTools()) {
        const qualifiedName = `mcp__${serverName}__${t.name}`;
        // Identity must be unique even if one definition fails schema validation.
        if (seen.has(qualifiedName)) {
          this.ambiguousTools.add(qualifiedName);
          this.toolToServerMap.delete(qualifiedName);
          this.sanitizedToolSchemas.delete(qualifiedName);
          this.rejectedToolSchemas.delete(qualifiedName);
          this.notify(`Ambiguous MCP tool '${qualifiedName}' excluded`);
          continue;
        }
        seen.add(qualifiedName);
        // F-07: Preserve supported JSON Schema semantics losslessly; reject unsupported/invalid schemas
        // with an explicit diagnostic rather than silently stripping items/enum/nested constraints.
        const sanitized = sanitizeToolParametersSchema(t.inputSchema, qualifiedName);
        if (!sanitized.ok) {
          this.rejectedToolSchemas.set(qualifiedName, sanitized.error);
          this.notify(`MCP tool '${qualifiedName}' excluded: ${sanitized.error}`);
          continue;
        }
        this.toolToServerMap.set(qualifiedName, {
          server: conn,
          originalName: t.name,
          serverName,
        });
        this.sanitizedToolSchemas.set(qualifiedName, sanitized.schema);
      }
    }
  }

  public getRejectedToolSchemas(): Array<{ toolName: string; error: string }> {
    return [...this.rejectedToolSchemas.entries()].map(([toolName, error]) => ({ toolName, error }));
  }

  public getToolDefinitions(): ToolDefinition[] {
    const definitions: ToolDefinition[] = [];

    for (const [qualifiedName, { server, originalName }] of this.toolToServerMap.entries()) {
      const tool = server.getTools().find((t) => t.name === originalName);
      if (!tool) continue;
      const schema = this.sanitizedToolSchemas.get(qualifiedName);
      if (!schema) continue;

      definitions.push({
        type: "function",
        function: {
          name: qualifiedName,
          description: `[MCP: ${server.serverName}] ${tool.description || originalName}`,
          parameters: structuredClone(schema) as ToolDefinition["function"]["parameters"],
        },
      });
    }

    return definitions;
  }

  public isMcpTool(toolName: string): boolean {
    return this.toolToServerMap.has(toolName);
  }

  public getToolServer(toolName: string): { serverName: string; url?: string; command?: string } | undefined {
    const entry = this.toolToServerMap.get(toolName);
    if (!entry) return undefined;
    return {
      serverName: entry.serverName,
      url: entry.server.config.url,
      command: entry.server.config.command,
    };
  }

  public async executeMcpTool(toolName: string, args: Record<string, any>, signal?: AbortSignal): Promise<ExecutionResult> {
    if (this.ambiguousTools.has(toolName)) {
      return { success: false, output: "", error: `Ambiguous MCP tool: ${toolName}` };
    }
    const rejected = this.rejectedToolSchemas.get(toolName);
    if (rejected) {
      return { success: false, output: "", error: `MCP tool '${toolName}' unavailable due to unsupported/invalid schema: ${rejected}` };
    }
    const entry = this.toolToServerMap.get(toolName);
    if (!entry) {
      return { success: false, output: "", error: `Unknown MCP tool: ${toolName}` };
    }

    return entry.server.callTool(entry.originalName, args, undefined, signal);
  }

  public listServers(): Array<{
    name: string;
    connected: boolean;
    transport: string;
    command: string;
    toolCount: number;
    resourceCount: number;
    promptCount: number;
    discoveryIncomplete?: readonly InventoryKind[];
  }> {
    const list: Array<{
      name: string;
      connected: boolean;
      transport: string;
      command: string;
      toolCount: number;
      resourceCount: number;
      promptCount: number;
      discoveryIncomplete?: readonly InventoryKind[];
    }> = [];

    for (const [name, conn] of this.connections.entries()) {
      const desc = conn.config.url || `${conn.config.command || ""} ${(conn.config.args || []).join(" ")}`.trim();
      const incomplete = conn.discoveryIncomplete;
      list.push({
        ...(incomplete ? { discoveryIncomplete: incomplete } : {}),
        name,
        connected: conn.connected,
        transport: conn.transport,
        command: desc,
        toolCount: conn.getTools().length,
        resourceCount: conn.getResources().length,
        promptCount: conn.getPrompts().length,
      });
    }
    return list;
  }

  /**
   * List all exposed resources across all connected MCP servers (Candidate #37)
   */
  public listResources(): Array<{ server: string; uri: string; name: string; description?: string; mimeType?: string }> {
    const result: Array<{ server: string; uri: string; name: string; description?: string; mimeType?: string }> = [];
    for (const [serverName, conn] of this.connections.entries()) {
      if (!conn.connected) continue;
      for (const r of conn.getResources()) {
        result.push({
          server: serverName,
          uri: r.uri,
          name: r.name,
          description: r.description,
          mimeType: r.mimeType,
        });
      }
    }
    return result;
  }

  /**
   * Read resource content by URI from the appropriate connected server (Candidate #37)
   */
  public async readResource(uri: string, server?: string): Promise<{ success: boolean; content?: string; error?: string }> {
    const owners = this.listResources().filter(item => item.uri === uri &&
      (server === undefined || item.server === server));
    if (owners.length > 1) return { success: false, error: `Ambiguous resource: ${uri}. Select a server with --server.` };
    const conn = owners.length ? this.connections.get(owners[0].server) : undefined;
    if (!conn) return { success: false, error: `Resource not found: ${uri}` };
    try {
      return { success: true, content: await conn.readResource(uri) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * List all exposed prompt templates across all connected MCP servers (Candidate #37)
   */
  public listPrompts(): Array<{ server: string; name: string; description?: string; arguments?: any[] }> {
    const result: Array<{ server: string; name: string; description?: string; arguments?: any[] }> = [];
    for (const [serverName, conn] of this.connections.entries()) {
      if (!conn.connected) continue;
      for (const p of conn.getPrompts()) {
        result.push({
          server: serverName,
          name: p.name,
          description: p.description,
          arguments: p.arguments,
        });
      }
    }
    return result;
  }

  /**
   * Get prompt template contents by name from the appropriate server (Candidate #37)
   */
  public async getPrompt(name: string, args: Record<string, string> = {}, server?: string): Promise<{ success: boolean; description?: string; messages?: Awaited<ReturnType<McpConnection["getPrompt"]>>["messages"]; error?: string }> {
    const owners = this.listPrompts().filter(item => item.name === name &&
      (server === undefined || item.server === server));
    if (owners.length > 1) return { success: false, error: `Ambiguous prompt: ${name}. Select a server with --server.` };
    const conn = owners.length ? this.connections.get(owners[0].server) : undefined;
    if (!conn) return { success: false, error: `Prompt not found: ${name}` };
    try {
      return { success: true, ...await conn.getPrompt(name, args) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  public shutdownAll(): void {
    this.lifecycle++;
    for (const conn of this.connecting) conn.disconnect();
    this.connecting.clear();
    for (const conn of new Set(this.connections.values())) {
      conn.disconnect();
    }
    this.connections.clear();
    this.rebuildToolMap();
    McpClientManager.activeManagers.delete(this);
  }
}

export const MCP_VERIFY_TOOL = "nexus_verify";

const VERIFY_DEFINITION: ToolDefinition = {
  type: "function",
  function: {
    name: MCP_VERIFY_TOOL,
    description: "Verify the workspace's working tree against the commit pinned when this server started, without a model. "
      + "Takes no arguments. The operator sets the verifier, deliverables, base and sandbox. "
      + "Returns a verdict (VERIFIED, REGRESSION_FREE, UNVERIFIED or BLOCKED), gate_status and a receipt id. "
      + "Read the receipt at nexus://verify-receipt/<id>.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
};

/** What the operator who starts `serve-mcp` decides about `nexus_verify` and server posture; a caller decides nothing. */
export interface McpVerifyOptions {
  /** The operator's verifier (`--authoritative-verifier`). Absent: the tool runs nothing. */
  verifierCommand?: string;
  /** Validated `--deliverable-file` paths. */
  deliverables?: readonly string[];
  readOnly?: boolean;
  sandbox?: string | boolean;
  sandboxProfile?: string;
  dryRun?: boolean;
  approvalMode?: ApprovalMode;
  fullAccess?: boolean;
  deps?: VerifyServiceDeps;
}

export class McpServer {
  private bridge: RustCoreBridge;
  private workspace: string;
  private running: boolean = false;
  private verifyService: VerifyService;
  private readonly readOnly: boolean;
  private readonly dryRun: boolean;
  private readonly sandbox?: string | boolean;
  private readonly sandboxProfile?: string;
  private readonly approvalMode: ApprovalMode;
  private readonly fullAccess: boolean;
  private readonly toolRegistry: ToolRegistry;
  private readonly authorityEngine: AuthorityAdmissionEngine;
  private readonly approvalPolicy: ApprovalPolicy;
  private readonly commandHooks: HookRegistry;
  private readonly commandRules: CommandRuleSet;
  private readonly knowledge: KnowledgeGraph;
  private readonly integrator: IntegratorClient;
  private readonly spine: ExecutionSpine;
  /** Pinned here, before any request: a commit the caller makes later is part of the change, not the base it is judged by. */
  private verifyBase: PinnedBase | { error: string };
  /** The `nexus_verify` call in flight, so `notifications/cancelled` can find it. */
  private verifyCall: { id: unknown; abort: AbortController; cancelled: boolean } | undefined;

  constructor(workspace: string, defaultShell: string = "bash", verify: McpVerifyOptions = {}) {
    this.workspace = path.resolve(workspace);
    this.readOnly = Boolean(verify.readOnly || verify.approvalMode === "read-only");
    this.dryRun = Boolean(verify.dryRun);
    this.sandbox = verify.sandbox;
    this.sandboxProfile = verify.sandboxProfile;
    this.approvalMode = this.readOnly ? "read-only" : (verify.approvalMode ?? "review");
    this.fullAccess = Boolean(verify.fullAccess) && !this.readOnly;
    const requireSandbox = Boolean(this.sandbox && this.sandbox !== "none");
    this.bridge = new RustCoreBridge(
      this.workspace,
      defaultShell,
      undefined,
      this.dryRun,
      this.readOnly,
      this.sandbox as any,
      requireSandbox,
    );
    this.toolRegistry = createToolRegistry();
    // A server-only capability. The model-facing registry must never offer it as a baseline tool.
    this.toolRegistry.capabilities().register({
      id: "mcp.verify", modelToolName: MCP_VERIFY_TOOL, category: "proc", mutating: true, effect: "exec",
      changesWorkspace: false, backend: "ts_native", toolDefinition: VERIFY_DEFINITION,
      sideEffectContract: "Run only the operator-bound verifier in the isolated verification worker.",
    });
    this.knowledge = new KnowledgeGraph(this.workspace, { readOnly: this.readOnly });
    this.authorityEngine = new AuthorityAdmissionEngine({
      readOnly: this.readOnly,
      fullAccess: this.fullAccess,
      workspace: this.workspace,
      registry: this.toolRegistry.capabilities(),
    });
    this.approvalPolicy = new ApprovalPolicy();
    this.commandHooks = new HookRegistry({
      workspace: () => this.workspace,
      readOnly: () => this.readOnly,
      permissionMode: () => this.approvalMode,
      sessionId: () => "serve-mcp",
      notify: (text) => console.error(text),
      redact: (value) => InformationFlowBoundary.getGlobalInstance().redactForTelemetry(value),
      policy: () => this.bridge.getSecurityManager().getEffectivePolicy(),
    });
    try {
      this.commandRules = readCommandRulesFile(path.join(os.homedir(), ".config", "nexus", "command_rules.json"));
    } catch {
      this.commandRules = NO_COMMAND_RULES;
    }
    // F-03 / Decision #3: route ALL serve-mcp tool invocations through ExecutionSpine with
    // full authority, resource confinement, CS-8 egress quarantine, hooks, and audit parity.
    this.integrator = new IntegratorClient({
      kind: "serve_mcp",
      workspace: () => this.workspace,
      mode: () => this.approvalMode,
      notify: text => console.error(text),
    });
    this.spine = new ExecutionSpine({
      tools: this.toolRegistry,
      registry: this.toolRegistry.capabilities(),
      hooks: {
        authorityAdmission: this.authorityEngine.createAdmissionHook(),
        resourceConfinement: this.authorityEngine.createConfinementHook(),
        contextAdmission: createContextAdmission({ hooks: this.commandHooks, integrator: this.integrator }),
        egressQuarantine: async (request, context) => {
          const boundary = InformationFlowBoundary.getGlobalInstance();
          const toolName = request.toolName;
          const args = request.args || {};
          const capability = this.toolRegistry.capabilities().getByToolName(toolName);
          const isEgressCapability = capability?.effect === "egress";

          if (isEgressCapability || sendsExternally(toolName)) {
            const sec = this.bridge.getSecurityManager();
            const destinationUrl = toolName === "fetch_web" && typeof args.url === "string" ? args.url : undefined;
            const verdict = inspectOutbound(toolName, args, {
              workspace: this.workspace,
              policy: sec.getPolicy().egressInspector,
              forceExternal: isEgressCapability,
              destinationUrl,
            });
            if (context.metadata?.verificationAuthority && typeof context.metadata.verificationAuthority === "object") {
              context.metadata.verificationAuthority.egressInspected = true;
            }
            if (verdict.findings.length || !verdict.allowed) {
              sec.recordEgressDecision({
                tool: toolName,
                hosts: verdict.hosts,
                findings: verdict.findings.map((f) => f.name),
                decision: verdict.allowed ? "recorded" : "blocked",
              });
              if (!verdict.allowed) {
                return {
                  allowed: false,
                  reason: verdict.reason || `EGRESS_SECRET_BLOCKED: outbound call '${toolName}' blocked by CS-8 egress inspector.`,
                  denialReason: EGRESS_SECRET_BLOCKED,
                };
              }
            }
          }

          if (isEgressCapability) {
            const destUrl = typeof args.url === "string" ? args.url : "EXTERNAL_PUBLIC";
            const egressResult = boundary.evaluateEgress(args, destUrl, {
              taskId: "serve-mcp",
              sourceBoundary: "HOST_LOCAL",
            });
            if (!egressResult.allowed) {
              return {
                allowed: false,
                reason: egressResult.reason || `Egress via '${toolName}' blocked by InformationFlowBoundary [FAIL-003]`,
              };
            }
            return {
              allowed: true,
              quarantined: egressResult.quarantinedCount > 0,
              sanitizedArgs: egressResult.sanitizedPayload || args,
            };
          }

          return { allowed: true, quarantined: false, sanitizedArgs: args };
        },
        evidenceEmission: createEvidenceEmission({ integrator: this.integrator, emit: async (receipt: ExecutionReceipt) => {
          await this.commandHooks.postToolEmission(receipt);
          logAudit({
            workspace: this.workspace,
            tool: receipt.toolName,
            args: { surface: "serve-mcp", capabilityId: receipt.capabilityId, status: receipt.status, denialReason: receipt.denialReason, readOnly: this.readOnly, sandbox: this.sandbox ?? "off" },
            success: receipt.success,
            durationMs: receipt.durationMs,
            error: receipt.error,
          });
        } }),
      },
    });
    this.spine.registerHandler("manage_knowledge", createManageKnowledgeHandler(this.knowledge));

    this.verifyBase = pinBase(this.workspace);
    this.verifyService = new VerifyService(
      { worktree: this.workspace, verifierCommand: verify.verifierCommand, deliverables: verify.deliverables ?? [], readOnly: this.readOnly, surface: "mcp" },
      verify.deps,
    );
  }

  private getCapabilityPosture(): CapabilityPosture {
    const trusted = isWorkspaceTrusted(this.workspace, this.readOnly);
    const sandboxActive = Boolean(this.sandbox) && this.sandbox !== "none";
    return {
      surface: "serve_mcp",
      readOnly: this.readOnly,
      trusted,
      sandboxActive,
      cdpAvailable: false,
    };
  }

  private exposedBaselineTools(): ToolDefinition[] {
    const posture = this.getCapabilityPosture();
    const caps = this.toolRegistry.capabilities();
    return this.toolRegistry.serveMcpDefinitions().filter((def) => {
      const cap = caps.getByToolName(def.function.name);
      if (!cap) return false;
      return evaluateCapabilityAvailability(cap, posture, READ_ONLY_MUTATING_CAPABILITY_ALLOWLIST).available;
    });
  }

  public async startStdio(): Promise<void> {
    this.running = true;
    const stdin = process.stdin;
    const stdout = process.stdout;
    let buffer = "";

    stdin.setEncoding("utf-8");

    stdin.on("data", async (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const req = JSON.parse(trimmed);
          // A verification runs for minutes in another process. Its reply is not awaited here, so a cancellation or a
          // ping that follows it on this stream is still read.
          if (req?.method === "tools/call" && req.params?.name === MCP_VERIFY_TOOL) {
            void this.handleMessage(req).then((res) => {
              if (res) stdout.write(JSON.stringify(res) + "\n");
            }).catch((err: any) => {
              // Nothing awaits this call, so a throw here would otherwise end the server as an unhandled rejection.
              stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id ?? null, error: { code: -32603, message: `Internal error: ${err?.message ?? err}` } }) + "\n");
            });
            continue;
          }
          const res = await this.handleMessage(req);
          if (res) {
            stdout.write(JSON.stringify(res) + "\n");
          }
        } catch (err: any) {
          stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: `Parse error: ${err.message}` },
          }) + "\n");
        }
      }
    });

    stdin.on("end", () => {
      this.running = false;
      setTimeout(() => {
        this.shutdown();
      }, 200);
    });

    // A signal's default action would end this process at once and leave a running verifier and its scratch trees
    // behind. Stop the verification first, wait until nothing of it is left, then exit as the signal would have.
    let stopping = false;
    const stop = (code: number) => {
      if (stopping) return;
      stopping = true;
      // Not unref'd: it must fire even if nothing else keeps the process alive. Exiting kills what is still running.
      const hardExit = setTimeout(() => process.exit(code), VERIFY_KILL_GRACE_MS + 5_000);
      void this.verifyService.stop().catch(() => {}).then(() => {
        clearTimeout(hardExit);
        this.shutdown();
        process.exit(code);
      });
    };
    process.on("SIGINT", () => stop(130));
    process.on("SIGTERM", () => stop(143));
  }

  public async handleMessage(req: any): Promise<any | null> {
    if (!req || typeof req !== "object") return null;

    const id = req.id;
    const method = req.method;

    if (method === "notifications/initialized") {
      return null;
    }

    if (method === "notifications/cancelled") {
      const call = this.verifyCall;
      if (call && req.params?.requestId === call.id) {
        // MCP: a cancelled request gets no response.
        call.cancelled = true;
        call.abort.abort();
      }
      return null;
    }

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
          },
          serverInfo: {
            name: "nexus-code",
            version: getBuildIdentity().version,
          },
        },
      };
    }

    if (method === "ping") {
      return {
        jsonrpc: "2.0",
        id,
        result: {},
      };
    }

    if (method === "tools/list") {
      const tools = this.exposedBaselineTools()
        .map((t) => ({
          name: t.function.name,
          description: t.function.description,
          inputSchema: t.function.parameters,
        }));
      tools.push({
        name: VERIFY_DEFINITION.function.name,
        description: VERIFY_DEFINITION.function.description,
        inputSchema: VERIFY_DEFINITION.function.parameters,
      });

      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools,
        },
      };
    }

    if (method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: "nexus://workspace-info",
              name: "Nexus Workspace Info",
              description: "Active workspace directory path and engine state",
              mimeType: "application/json",
            },
            {
              uri: "nexus://agents-rules",
              name: "Project Guidelines",
              description: "Content of AGENTS.md project rules and conventions",
              mimeType: "text/markdown",
            },
            ...this.verifyService.list().map((receipt) => ({
              uri: `${VERIFY_RECEIPT_URI_PREFIX}${receipt.receipt_id}`,
              name: `Verify receipt ${receipt.receipt_id}`,
              description: `${receipt.verdict}, issued ${receipt.issued_at}`,
              mimeType: "application/json",
            })),
          ],
        },
      };
    }

    if (method === "resources/read") {
      const uri = req.params?.uri;
      if (typeof uri === "string" && uri.startsWith(VERIFY_RECEIPT_URI_PREFIX)) {
        const receiptId = uri.slice(VERIFY_RECEIPT_URI_PREFIX.length);
        const text = this.verifyService.receiptText(receiptId);
        // The requested id is not repeated: it is the caller's text and may be any length.
        if (text === undefined) return { jsonrpc: "2.0", id, error: { code: -32602, message: "Verify receipt not available" } };
        return { jsonrpc: "2.0", id, result: { contents: [{ uri: `${VERIFY_RECEIPT_URI_PREFIX}${receiptId}`, mimeType: "application/json", text }] } };
      }
      if (uri === "nexus://workspace-info") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify({ workspace: this.workspace, server: "nexus-code" }, null, 2),
              },
            ],
          },
        };
      }
      if (uri === "nexus://agents-rules") {
        const agentsFile = path.join(this.workspace, "AGENTS.md");
        const content = fs.existsSync(agentsFile) ? fs.readFileSync(agentsFile, "utf-8") : "# No AGENTS.md found";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: "text/markdown",
                text: content,
              },
            ],
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Resource not found: ${uri}` },
      };
    }

    if (method === "prompts/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          prompts: [
            {
              name: "code-review",
              description: "Perform comprehensive code review of recent changes",
              arguments: [{ name: "focus", description: "Area to focus review on", required: false }],
            },
            {
              name: "test-coverage",
              description: "Review test suite coverage and generate missing tests",
              arguments: [{ name: "targetFile", description: "Target source file", required: false }],
            },
          ],
        },
      };
    }

    if (method === "prompts/get") {
      const name = req.params?.name;
      if (name === "code-review") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            description: "Perform comprehensive code review",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: "Please inspect the git diff and provide a thorough code review checking correctness, edge cases, and performance.",
                },
              },
            ],
          },
        };
      }
      if (name === "test-coverage") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            description: "Review test coverage",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: "Inspect the project tests, detect untested branches, and write corresponding unit tests.",
                },
              },
            ],
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Prompt template not found: ${name}` },
      };
    }

    if (method === "tools/call") {
      const toolName = req.params?.name;
      const args = req.params?.arguments || {};

      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Missing tool name in tools/call" },
        };
      }

      if (toolName === MCP_VERIFY_TOOL) return this.callVerify(id, req.params);

      const deniedResponse = (message: string, denialReason: string) => {
        logAudit({
          workspace: this.workspace,
          tool: toolName,
          args: { surface: "serve-mcp", status: "DENIED", denialReason, readOnly: this.readOnly, sandbox: this.sandbox ?? "off", ...args },
          success: false,
          durationMs: 0,
          error: message,
        });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: message }],
            isError: true,
          },
        };
      };

      const registered = this.toolRegistry.resolve(toolName);
      if (!registered || !registered.baseline || registered.agentBound) {
        return deniedResponse(
          `TOOL_UNAVAILABLE: Tool '${toolName}' is not exposed by nexus serve-mcp.`,
          "TOOL_UNAVAILABLE",
        );
      }

      const cap = registered.spec;
      const availability = evaluateCapabilityAvailability(cap, this.getCapabilityPosture(), READ_ONLY_MUTATING_CAPABILITY_ALLOWLIST);
      if (!availability.available) {
        return deniedResponse(
          availability.reason || `Tool '${toolName}' is not available under the current serve-mcp posture.`,
          cap.effect === "egress" && this.readOnly ? "READ_ONLY_EGRESS_DENIED" : "TOOL_UNAVAILABLE",
        );
      }

      const sec = this.bridge.getSecurityManager();
      const managed = sec.getEffectivePolicy();
      const managedCommand = toolName === "run_command" && typeof args.command === "string"
        ? decideManagedCommand(managed, splitSubcommands(args.command))
        : undefined;
      if (managedCommand?.decision === "forbidden") {
        return deniedResponse(
          `Error: ${managedCommand.message} It is not run in any mode.`,
          "MANAGED_POLICY_FORBIDDEN",
        );
      }

      if (cap.effect === "egress" && managed.egress.allowed_domains.tiers.some((tier) => tier.source.tier !== "project")) {
        if (typeof args.url === "string") {
          let hostName = "";
          try {
            hostName = new URL(args.url).hostname;
          } catch {}
          if (!hostName) {
            return deniedResponse(
              `Error: '${String(args.url).slice(0, 120)}' is not a URL whose host can be checked against managed allowlist (egress.allowed_domains). ${describeSource(managed.egress.allowed_domains.source)}`,
              "MANAGED_POLICY_EGRESS",
            );
          }
          const reachable = permitsEgressHost(managed, hostName);
          if (!reachable.allowed) return deniedResponse(`Error: ${reachable.message}`, "MANAGED_POLICY_EGRESS");
        } else if (toolName === "search_web") {
          for (const hostName of effectiveSearchBackendHosts()) {
            if (!hostName) {
              return deniedResponse(
                `Error: Configured search backend URL is invalid and cannot be verified against managed allowlist (egress.allowed_domains). ${describeSource(managed.egress.allowed_domains.source)}`,
                "MANAGED_POLICY_EGRESS",
              );
            }
            const reachable = permitsEgressHost(managed, hostName);
            if (!reachable.allowed) return deniedResponse(`Error: ${reachable.message}`, "MANAGED_POLICY_EGRESS");
          }
        }
      }

      const ruleVerdict = toolName === "run_command" && typeof args.command === "string"
        ? decideCommand(this.commandRules, args.command)
        : null;
      if (ruleVerdict?.decision === "forbidden") {
        return deniedResponse(
          `Error: Command blocked by operator rule (${describePrefix(ruleVerdict.rule)}).`,
          "COMMAND_RULE_FORBIDDEN",
        );
      }

      const human = managedCommand?.decision === "prompt"
        ? { message: managedCommand.message, source: managedCommand.source }
        : humanRequirementForEffect(managed, cap.effect);
      const safeRoCmd = toolName === "run_command" && isSafeReadOnlyCommand(args?.command, undefined, this.workspace);
      const askedContext: PolicyContext = {
        mode: this.approvalMode,
        trusted: isWorkspaceTrusted(this.workspace, this.readOnly),
        sandbox: this.sandbox,
        egressOrigin: cap.effect === "egress" ? egressOriginOf(toolName, args) : undefined,
        fullAccess: this.fullAccess,
      };
      const policyContext = clampApprovalSettings(managed, askedContext, human);
      const policyAsk = !(safeRoCmd && !human) && this.approvalPolicy.requiresDecision(cap.effect, policyContext);
      const ruleAsks = ruleVerdict?.decision === "prompt";
      const ruleAllows = ruleVerdict?.decision === "allow" && !human && !managed.approval.disable_auto.value;
      const requiresOperator = (policyAsk || ruleAsks) && !ruleAllows;

      if (requiresOperator) {
        const decidedBy = approvalDecisionSource(managed, askedContext);
        const guidance = human
          ? human.message
          : decidedBy.tier !== "default"
            ? `Managed policy disables automatic approvals here. ${describeSource(decidedBy)}`
            : `Start nexus serve-mcp with --yes or --mode auto (as permitted by policy) to run '${toolName}' headlessly.`;
        return deniedResponse(
          `Error: Tool '${toolName}' requires operator approval (${cap.effect}), but nexus serve-mcp has no interactive operator (DECISION_REQUIRED_NO_OPERATOR). ${guidance}`,
          "DECISION_REQUIRED_NO_OPERATOR",
        );
      }

      const receipt: ExecutionReceipt = await this.spine.execute(
        {
          taskId: "serve-mcp",
          actor: "extension",
          executionDomain: "mcp_server",
          toolName,
          args,
        },
        {
          workspaceRoot: this.workspace,
          dryRun: this.dryRun,
          readOnly: this.readOnly,
          bridge: this.bridge,
          metadata: {
            actor: "extension",
            sandbox: this.sandbox,
            sandboxProfile: this.sandboxProfile,
            // MCP clients have no operator to decide: an edit to verification configuration (tests, CI, build files) is refused.
            verificationAuthority: { operator: false, fullAccess: this.fullAccess },
          },
        },
      );

      if (receipt.success) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: receipt.output,
              },
            ],
            isError: false,
          },
        };
      } else {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: receipt.error || "Tool execution failed",
              },
            ],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  /**
   * `nexus_verify`: the caller is untrusted and supplies nothing. A request with any argument is refused rather than
   * run with the argument ignored, so a caller that sent a verifier, a base or an outcome is told it had no effect.
   */
  private async callVerify(id: unknown, params: Record<string, unknown>): Promise<any | null> {
    const args = params.arguments;
    const extra = Object.keys(params).some((key) => key !== "name" && key !== "arguments" && key !== "_meta");
    const empty = args === undefined || (args !== null && typeof args === "object" && !Array.isArray(args) && Object.keys(args).length === 0);
    if (extra || !empty) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: `${MCP_VERIFY_TOOL} takes no arguments; the verifier, deliverables, base and sandbox are the operator's` } };
    }
    // No verdict: the text is an error document and no receipt exists.
    const failed = (name: "usage" | "interrupted", message: string) => ({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify({ schema_version: VERIFY_RESULT_SCHEMA_VERSION, error: message, exitCode: verifyExitCode(name) } satisfies VerifyJsonError) }],
        isError: true,
      },
    });
    if ("error" in this.verifyBase) return failed("usage", this.verifyBase.error);

    const call = { id, abort: new AbortController(), cancelled: false };
    // Reserve before asynchronous admission so a concurrent request cannot overtake cancellation.
    if (this.verifyCall) return failed("usage", "a verification is already running");
    if (this.dryRun) return failed("usage", "verification is unavailable in dry-run mode");
    this.verifyCall = call;
    const base = this.verifyBase;
    try {
      let failure: "interrupted" | "usage" = "usage";
      const receipt = await this.spine.execute({
        taskId: "serve-mcp", actor: "extension", executionDomain: "mcp_server", toolName: MCP_VERIFY_TOOL, args: {},
      }, {
        workspaceRoot: this.workspace, readOnly: this.readOnly, integratorSignal: call.abort.signal,
        defaultHandler: async () => {
          const outcome = await this.verifyService.verifyWithGate({ base }, call.abort.signal);
          if ("error" in outcome) {
            if (outcome.error.kind === "interrupted" || outcome.error.kind === "timeout") failure = "interrupted";
            return { success: false, output: "", error: outcome.error.message };
          }
          return { success: true, output: JSON.stringify(outcome.summary) };
        },
      });
      if (call.cancelled) return null;
      if (!receipt.success) {
        const message = this.readOnly ? "verification runs repository code, which read-only mode does not allow" : receipt.error;
        return failed(failure, [receipt.denialReason, message].filter(Boolean).join(": "));
      }
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: receipt.output }], isError: false } };
    } finally {
      this.verifyCall = undefined;
    }
  }

  public shutdown(): void {
    this.integrator.close();
    this.running = false;
    this.verifyService.abort();
    this.bridge.shutdown();
  }
}
