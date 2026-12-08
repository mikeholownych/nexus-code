import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { InformationFlowBoundary } from "./core/egress.js";
import { ensurePrivateDir, writePrivateFile } from "./core/durable_file.js";
import { pathEscapesRoot } from "./path_within.js";
import { permitsEgressHost, type EffectivePolicy } from "./core/managed_policy.js";
import { isSafeOutboundUrl, safeFetch, type SafeFetchOptions, type SafeFetchResponse } from "./tools.js";

export interface ConsoleLogMessage {
  type: "log" | "warn" | "error" | "info";
  text: string;
  timestamp: string;
}

export type BrowserOutcomeState =
  | "completed"
  | "denied"
  | "timeout"
  | "partial"
  | "http_error"
  | "malformed_selector"
  | "unsupported"
  | "failed";

export interface BrowserNavigateResult {
  success: boolean;
  outcomeState: BrowserOutcomeState;
  url: string;
  finalUrl?: string;
  title: string;
  status: number;
  contentSnippet: string;
  truncated?: boolean;
  timedOut?: boolean;
  denialReason?: string;
  error?: string;
}

export interface BrowserActionResult {
  success: boolean;
  outcomeState: BrowserOutcomeState;
  message: string;
  error?: string;
}

export interface ScreenshotResult {
  success: boolean;
  outcomeState: BrowserOutcomeState;
  path?: string;
  width?: number;
  height?: number;
  bytes?: number;
  provenance?: "cdp";
  denialReason?: string;
  error?: string;
}

export interface BrowserConsoleLogsResult {
  success: boolean;
  outcomeState: BrowserOutcomeState;
  logs: ConsoleLogMessage[];
  error?: string;
}

export interface BrowserNavigateOptions {
  allowedDomains?: readonly string[];
  managedPolicy?: EffectivePolicy;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: (url: string, options?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  dnsLookup?: SafeFetchOptions["dnsLookup"];
}

export interface BrowserCdpBackend {
  click(selector: string): Promise<{ found: boolean; message: string }>;
  type(selector: string, text: string): Promise<{ found: boolean; message: string }>;
  captureScreenshot(): Promise<{ png: Buffer }>;
  getConsoleLogs(limit: number): ConsoleLogMessage[];
}

export const MAX_CSS_SELECTOR_LENGTH = 256;
export const DEFAULT_BROWSER_MAX_BYTES = 1 * 1024 * 1024; // 1 MiB
export const DEFAULT_BROWSER_TIMEOUT_MS = 8_000;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Bounded, linear-time CSS selector validator (F-01 — zero backtracking regex).
 * Rejects empty, control-char, unbalanced, or overlong selectors.
 */
export function validateCssSelector(selector: unknown): { valid: boolean; normalized?: string; error?: string } {
  if (typeof selector !== "string") {
    return { valid: false, error: "MALFORMED_SELECTOR: selector must be a string." };
  }
  const trimmed = selector.trim();
  if (!trimmed) {
    return { valid: false, error: "MALFORMED_SELECTOR: selector cannot be empty." };
  }
  if (trimmed.length > MAX_CSS_SELECTOR_LENGTH) {
    return {
      valid: false,
      error: `MALFORMED_SELECTOR: selector length (${trimmed.length}) exceeds limit (${MAX_CSS_SELECTOR_LENGTH}).`,
    };
  }
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      return { valid: false, error: "MALFORMED_SELECTOR: selector contains control characters." };
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      if (bracketDepth > 2) return { valid: false, error: "MALFORMED_SELECTOR: nested attribute brackets are not permitted." };
      continue;
    }
    if (ch === "]") {
      bracketDepth--;
      if (bracketDepth < 0) return { valid: false, error: "MALFORMED_SELECTOR: unmatched ']'." };
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      if (parenDepth > 2) return { valid: false, error: "MALFORMED_SELECTOR: excessive parenthesis nesting." };
      continue;
    }
    if (ch === ")") {
      parenDepth--;
      if (parenDepth < 0) return { valid: false, error: "MALFORMED_SELECTOR: unmatched ')'." };
      continue;
    }
    // Reject obvious script/delimiter injection outside quotes
    if (ch === ";" || ch === "{" || ch === "}" || ch === "`") {
      return { valid: false, error: `MALFORMED_SELECTOR: disallowed character '${ch}' in selector.` };
    }
  }
  if (quote !== null || bracketDepth !== 0 || parenDepth !== 0) {
    return { valid: false, error: "MALFORMED_SELECTOR: unbalanced quotes, brackets, or parentheses." };
  }
  return { valid: true, normalized: trimmed };
}

/** Parses truthful PNG dimensions directly from IHDR chunk bytes (returns null if not a valid PNG). */
export function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) return null;
  if (buf.subarray(12, 16).toString("ascii") !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

function extractHtmlTitle(html: string): string {
  const lower = html.toLowerCase();
  const start = lower.indexOf("<title>");
  if (start === -1) return "";
  const end = lower.indexOf("</title>", start + 7);
  if (end === -1) return "";
  return html.slice(start + 7, end).trim().slice(0, 200);
}

/**
 * Browser Driver (F-01 / Decision #2).
 *
 * - `navigate()` performs genuine SSRF-hardened HTTP/HTTPS retrieval through `safeFetch`
 *   with redirect revalidation, DNS IP pinning, body size caps, and explicit failure/partial states.
 *   `file://` and local/private network targets are rejected.
 * - Interactive actions (`click`, `type`, `screenshot`, `console_logs`) require an attached
 *   live CDP backend; when absent they report `unsupported` (`success: false`) and NEVER fabricate
 *   clicks, typing, console logs, or 1x1 screenshots.
 */
export class BrowserDriver {
  private workspace: string;
  private cdpPort: number;
  private currentUrl: string = "about:blank";
  private currentTitle: string = "";
  private isCdpConnected: boolean = false;
  private cdpBackend?: BrowserCdpBackend;
  private domContent: string = "";

  constructor(workspace: string = process.cwd(), cdpPort: number = 9222, cdpBackend?: BrowserCdpBackend) {
    this.workspace = path.resolve(workspace);
    this.cdpPort = cdpPort;
    if (cdpBackend) {
      this.cdpBackend = cdpBackend;
      this.isCdpConnected = true;
    }
  }

  /** True only when a genuine live CDP backend is attached and ready. */
  public isCdpActive(): boolean {
    return this.isCdpConnected && Boolean(this.cdpBackend);
  }

  public attachCdpBackend(backend: BrowserCdpBackend): void {
    this.cdpBackend = backend;
    this.isCdpConnected = true;
  }

  public detachCdpBackend(): void {
    this.cdpBackend = undefined;
    this.isCdpConnected = false;
  }

  /**
   * Checks if Chrome DevTools Protocol is reachable on cdpPort.
   */
  public async checkCdpAvailable(): Promise<boolean> {
    return new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${this.cdpPort}/json/version`, { timeout: 800 }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  /**
   * Verifies browser runtime connectivity honestly (never claims simulated interactive readiness).
   */
  public async init(): Promise<{ cdpActive: boolean; status: string }> {
    if (this.cdpBackend) {
      this.isCdpConnected = true;
      return { cdpActive: true, status: `Connected to active CDP browser backend (port ${this.cdpPort}).` };
    }
    const reachable = await this.checkCdpAvailable();
    this.isCdpConnected = false;
    if (reachable) {
      return {
        cdpActive: false,
        status: `CDP endpoint detected on port ${this.cdpPort}, but no interactive CDP backend client is attached; browser_click/type/screenshot/console_logs remain unavailable.`,
      };
    }
    return {
      cdpActive: false,
      status: `No live CDP browser detected on port ${this.cdpPort}. Only SSRF-guarded HTTP/HTTPS browser_navigate is available; interactive browser actions report unavailable.`,
    };
  }

  /**
   * Navigates to a target HTTP/HTTPS URL via `safeFetch` with full SSRF, DNS-pinning,
   * redirect revalidation, domain-policy, body-limit, and timeout enforcement (F-01).
   * Rejects `file://`, local paths, private/loopback networks, and non-HTTP(S) schemes.
   */
  public async navigate(
    targetUrl: string,
    options: BrowserNavigateOptions = {},
  ): Promise<BrowserNavigateResult> {
    const raw = typeof targetUrl === "string" ? targetUrl.trim() : "";
    if (!raw) {
      return {
        success: false,
        outcomeState: "denied",
        url: raw,
        title: "Invalid URL",
        status: 400,
        contentSnippet: "",
        denialReason: "INVALID_URL",
        error: "INVALID_URL: browser_navigate requires a non-empty http:// or https:// URL.",
      };
    }

    let parsedInitial: URL;
    try {
      parsedInitial = new URL(raw);
    } catch {
      return {
        success: false,
        outcomeState: "denied",
        url: raw,
        title: "Blocked URL",
        status: 403,
        contentSnippet: "",
        denialReason: "BLOCKED_PROTOCOL",
        error: `BLOCKED_PROTOCOL: '${raw.slice(0, 120)}' is not a valid http:// or https:// URL; local paths and file:// are prohibited.`,
      };
    }

    if (parsedInitial.protocol !== "http:" && parsedInitial.protocol !== "https:") {
      return {
        success: false,
        outcomeState: "denied",
        url: raw,
        title: "Blocked Protocol",
        status: 403,
        contentSnippet: "",
        denialReason: "BLOCKED_PROTOCOL",
        error: `BLOCKED_PROTOCOL: Protocol '${parsedInitial.protocol}' is prohibited by browser_navigate. Only http:// and https:// are permitted.`,
      };
    }

    const initialSafety = isSafeOutboundUrl(raw);
    if (!initialSafety.safe) {
      return {
        success: false,
        outcomeState: "denied",
        url: raw,
        title: "Blocked Destination",
        status: 403,
        contentSnippet: "",
        denialReason: "SSRF_BLOCKED",
        error: initialSafety.reason || "SSRF Guard: Destination blocked.",
      };
    }

    const validateHop = (hopUrl: URL) => {
      const hopStr = hopUrl.toString();
      const hopSafety = isSafeOutboundUrl(hopStr);
      if (!hopSafety.safe) {
        throw new Error(hopSafety.reason || "SSRF Guard: Redirect destination blocked.");
      }
      const boundary = InformationFlowBoundary.getGlobalInstance();
      const egressCheck = boundary.evaluateEgress(hopStr, hopStr, {
        sourceBoundary: "HOST_LOCAL",
      });
      if (!egressCheck.allowed) {
        throw new Error(egressCheck.reason || "Egress Denied: Blocked by InformationFlowBoundary [FAIL-003].");
      }
      const domain = hopUrl.hostname.toLowerCase();
      if (options.allowedDomains && options.allowedDomains.length > 0) {
        const isAllowed = options.allowedDomains.some(
          (d) => domain === d.toLowerCase() || domain.endsWith("." + d.toLowerCase()),
        );
        if (!isAllowed) {
          throw new Error(`Security Policy Violation: Domain '${domain}' is not in allowedDomains list.`);
        }
      }
      if (options.managedPolicy && options.managedPolicy.egress.allowed_domains.tiers.some((tier) => tier.source.tier !== "project")) {
        const reachable = permitsEgressHost(options.managedPolicy, domain);
        if (!reachable.allowed) {
          throw new Error(reachable.message);
        }
      }
    };

    const fetcher = options.fetchFn ?? safeFetch;
    const maxBytes = options.maxBytes ?? DEFAULT_BROWSER_MAX_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_BROWSER_TIMEOUT_MS;

    try {
      const res = await fetcher(raw, {
        maxBytes,
        maxRedirects: 5,
        timeoutMs,
        validateUrl: validateHop,
        signal: options.signal,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; NexusCode/1.0)" },
        ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      });

      this.currentUrl = res.finalUrl || raw;
      this.domContent = res.text;
      this.currentTitle = extractHtmlTitle(res.text) || this.currentUrl;

      if (!res.ok) {
        return {
          success: false,
          outcomeState: "http_error",
          url: raw,
          finalUrl: res.finalUrl,
          title: this.currentTitle,
          status: res.status,
          contentSnippet: res.text.slice(0, 1000),
          truncated: res.truncated,
          error: `HTTP ${res.status}${res.statusText ? `: ${res.statusText}` : ""}`,
        };
      }

      if (res.truncated) {
        return {
          success: false,
          outcomeState: "partial",
          url: raw,
          finalUrl: res.finalUrl,
          title: this.currentTitle,
          status: res.status,
          contentSnippet: res.text.slice(0, 1000),
          truncated: true,
          error: `PARTIAL_RESPONSE: Response from '${res.finalUrl}' exceeded the ${maxBytes}-byte limit and was truncated.`,
        };
      }

      return {
        success: true,
        outcomeState: "completed",
        url: raw,
        finalUrl: res.finalUrl,
        title: this.currentTitle,
        status: res.status,
        contentSnippet: res.text.slice(0, 1000),
        truncated: false,
      };
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      const isTimeout = /timed out|timeout/i.test(msg);
      const isDenied = /SSRF Guard|Blocked protocol|Security Policy Violation|Egress|allowed_domains/i.test(msg);
      return {
        success: false,
        outcomeState: isTimeout ? "timeout" : isDenied ? "denied" : "failed",
        url: raw,
        title: isTimeout ? "Navigation Timeout" : isDenied ? "Navigation Denied" : "Navigation Failed",
        status: isDenied ? 403 : 0,
        contentSnippet: "",
        ...(isTimeout ? { timedOut: true } : {}),
        ...(isDenied ? { denialReason: "BROWSER_EGRESS_DENIED" } : {}),
        error: msg,
      };
    }
  }

  /**
   * Clicks an element by CSS selector. Uses bounded linear-time selector validation (zero regex)
   * and requires an attached live CDP backend; never simulates clicks.
   */
  public async click(selector: string): Promise<BrowserActionResult> {
    const check = validateCssSelector(selector);
    if (!check.valid) {
      return {
        success: false,
        outcomeState: "malformed_selector",
        message: check.error!,
        error: check.error!,
      };
    }

    if (!this.isCdpActive() || !this.cdpBackend) {
      const msg = "BROWSER_UNAVAILABLE: browser_click requires an active Chrome DevTools Protocol (CDP) browser session; simulated clicks are disabled.";
      return {
        success: false,
        outcomeState: "unsupported",
        message: msg,
        error: msg,
      };
    }

    try {
      const res = await this.cdpBackend.click(check.normalized!);
      if (!res.found) {
        return {
          success: false,
          outcomeState: "failed",
          message: res.message,
          error: res.message,
        };
      }
      return {
        success: true,
        outcomeState: "completed",
        message: res.message,
      };
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      return {
        success: false,
        outcomeState: "failed",
        message: msg,
        error: msg,
      };
    }
  }

  /**
   * Types text into an input field matching selector. Requires an attached live CDP backend;
   * never returns a no-op success.
   */
  public async type(selector: string, text: string): Promise<BrowserActionResult> {
    const check = validateCssSelector(selector);
    if (!check.valid) {
      return {
        success: false,
        outcomeState: "malformed_selector",
        message: check.error!,
        error: check.error!,
      };
    }

    if (typeof text !== "string") {
      const msg = "MALFORMED_INPUT: text must be a string.";
      return { success: false, outcomeState: "failed", message: msg, error: msg };
    }

    if (!this.isCdpActive() || !this.cdpBackend) {
      const msg = "BROWSER_UNAVAILABLE: browser_type requires an active Chrome DevTools Protocol (CDP) browser session; simulated typing is disabled.";
      return {
        success: false,
        outcomeState: "unsupported",
        message: msg,
        error: msg,
      };
    }

    try {
      const res = await this.cdpBackend.type(check.normalized!, text);
      if (!res.found) {
        return {
          success: false,
          outcomeState: "failed",
          message: res.message,
          error: res.message,
        };
      }
      return {
        success: true,
        outcomeState: "completed",
        message: res.message,
      };
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      return {
        success: false,
        outcomeState: "failed",
        message: msg,
        error: msg,
      };
    }
  }

  /**
   * Captures a genuine viewport screenshot from an attached CDP backend, verifying real PNG IHDR
   * dimensions and workspace/protected-path confinement. Never writes a dummy 1x1 PNG.
   */
  public async screenshot(
    outputPath?: string,
    options?: { isPathProtected?: (targetPath: string) => { protected: boolean; reason?: string } },
  ): Promise<ScreenshotResult> {
    const outDir = path.join(this.workspace, ".nexus", "screenshots");
    const filename = outputPath || path.join(outDir, `screenshot-${Date.now()}.png`);
    const resolvedPath = path.isAbsolute(filename) ? path.normalize(filename) : path.resolve(this.workspace, filename);

    // Verify workspace confinement (RES-001, RES-002), including symlinked ancestors.
    if (pathEscapesRoot(resolvedPath, this.workspace)) {
      return {
        success: false,
        outcomeState: "denied",
        denialReason: "WORKSPACE_CONFINEMENT",
        error: `Security Violation: Screenshot output path escapes workspace jail: ${outputPath}`,
      };
    }
    try {
      const realWs = fs.realpathSync(this.workspace);
      let ancestor = resolvedPath;
      while (!fs.existsSync(ancestor)) {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
      if (fs.existsSync(ancestor)) {
        const realAncestor = fs.realpathSync(ancestor);
        if (pathEscapesRoot(realAncestor, realWs)) {
          return {
            success: false,
            outcomeState: "denied",
            denialReason: "WORKSPACE_CONFINEMENT",
            error: `Security Violation: Screenshot output path traverses a symlink outside workspace jail: ${outputPath}`,
          };
        }
      }
    } catch {
      return {
        success: false,
        outcomeState: "denied",
        denialReason: "WORKSPACE_CONFINEMENT",
        error: `Security Violation: Could not verify realpath confinement for screenshot path: ${outputPath}`,
      };
    }

    if (options?.isPathProtected) {
      const prot = options.isPathProtected(resolvedPath);
      if (prot.protected) {
        return {
          success: false,
          outcomeState: "denied",
          denialReason: "PROTECTED_PATH",
          error: prot.reason || `Security Violation: Screenshot output path '${outputPath}' targets a protected path.`,
        };
      }
    }

    if (!this.isCdpActive() || !this.cdpBackend) {
      return {
        success: false,
        outcomeState: "unsupported",
        error: "BROWSER_UNAVAILABLE: browser_screenshot requires an active Chrome DevTools Protocol (CDP) browser session; fabricated screenshots are disabled.",
      };
    }

    try {
      const captured = await this.cdpBackend.captureScreenshot();
      const dims = parsePngDimensions(captured.png);
      if (!dims) {
        return {
          success: false,
          outcomeState: "failed",
          error: "CDP screenshot capture returned invalid PNG bytes (missing PNG header or IHDR dimensions).",
        };
      }
      ensurePrivateDir(path.dirname(resolvedPath));
      writePrivateFile(resolvedPath, captured.png);
      return {
        success: true,
        outcomeState: "completed",
        path: resolvedPath,
        width: dims.width,
        height: dims.height,
        bytes: captured.png.length,
        provenance: "cdp",
      };
    } catch (err: any) {
      return {
        success: false,
        outcomeState: "failed",
        error: err?.message ?? String(err),
      };
    }
  }

  /**
   * Retrieves genuine browser console logs from an attached CDP backend.
   * Never returns synthetic placeholder logs when CDP is absent.
   */
  public getConsoleLogs(limit: number = 50): BrowserConsoleLogsResult {
    if (!this.isCdpActive() || !this.cdpBackend) {
      return {
        success: false,
        outcomeState: "unsupported",
        logs: [],
        error: "BROWSER_UNAVAILABLE: browser_console_logs requires an active Chrome DevTools Protocol (CDP) browser session; synthetic console logs are disabled.",
      };
    }
    const boundedLimit = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 50;
    const logs = this.cdpBackend.getConsoleLogs(boundedLimit).slice(-boundedLimit);
    return {
      success: true,
      outcomeState: "completed",
      logs,
    };
  }

  public getDomSnapshot(maxLength: number = 4000): string {
    if (!this.domContent) return "(empty page)";
    if (this.domContent.length <= maxLength) return this.domContent;
    return this.domContent.slice(0, maxLength) + "\n... [DOM TRUNCATED]";
  }

  public getCurrentUrl(): string {
    return this.currentUrl;
  }

  public getCurrentTitle(): string {
    return this.currentTitle;
  }

  public async close(): Promise<void> {
    this.isCdpConnected = false;
    this.cdpBackend = undefined;
  }
}
