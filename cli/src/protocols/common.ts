import { createHash } from "node:crypto";
import type { ChatMessage, ToolDefinition } from "../types.js";
import type { UsageReport } from "../usage.js";

/** Why a native response ended. "length" is never a complete answer; "incomplete" means no terminal event arrived. */
export type NativeFinish = "stop" | "tool_calls" | "length" | "refusal" | "incomplete";

export interface NativeResult {
  message: ChatMessage;
  finish: NativeFinish;
  usage?: UsageReport;
  providerRequestId?: string;
  effectiveModel?: string;
  /** Visible text received, for failure reporting. */
  text: string;
  /** The provider's own finish_reason, where the protocol has one (openai-chat). */
  finishReason?: string;
}

export interface NativeRequestInput {
  model: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  temperature?: number;
  maxOutputTokens: number;
  stream: boolean;
  /** "<provider>:<model>": only provider_state with this owner is replayed. */
  owner: string;
  reasoningEffort?: string;
  thinkingBudget?: number;
  /** anthropic-messages only: mark the stable prefix (system prompt, pinned ledger) with cache_control breakpoints. */
  cacheHints?: boolean;
  /** openai-chat only. */
  chat?: { toolChoice: "auto" | "required"; capOutput: boolean; usage: "openrouter" | "stream-options" | "native" | "none" };
}

export interface NativeRequest {
  path: string;
  body: Record<string, unknown>;
  /** Assistant turns whose foreign or altered opaque state was not replayed (explicit rebase). */
  droppedState: number;
}

/** A provider-reported error inside a stream (or an unusable stream). The client maps it to an InferenceError. */
export class ProviderStreamError extends Error {
  constructor(
    message: string,
    readonly errorType: string | undefined,
    readonly partialText: string,
    readonly malformed = false,
  ) {
    super(message);
    this.name = "ProviderStreamError";
  }
}

export interface StreamParser {
  /** One SSE event: `event:` name (if any) and the parsed `data:` JSON. */
  event(name: string | undefined, data: any): void;
  /** The assembled result; finish is "incomplete" when the terminal event never arrived. */
  result(): NativeResult;
  text(): string;
}

/**
 * Makes an abort end a pending `reader.read()` and release the connection. Aborting the `fetch` is not enough: on
 * Node 22 a request made with `redirect: "error"` can lose its link to the signal once garbage collection runs, and a
 * read waiting on a quiet stream then never ends. Call the returned function when reading is over.
 */
export function cancelOnAbort(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal | undefined): () => void {
  if (!signal) return () => {};
  const onAbort = () => {
    reader.cancel(signal.reason).catch(() => {});
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/**
 * Reads a whole Fetch response body as text or JSON until `signal` aborts. The body is read here and not through
 * `res.text()` or `res.json()`: those lock the stream, so an abort could not cancel it and the connection stayed open.
 */
export function readResponseBodyWithSignal(res: Response, as: "json", signal: AbortSignal): Promise<unknown>;
export function readResponseBodyWithSignal(res: Response, as: "text", signal: AbortSignal): Promise<string>;
export async function readResponseBodyWithSignal(res: Response, as: "json" | "text", signal: AbortSignal): Promise<unknown> {
  if (!res.body) {
    signal.throwIfAborted();
    return res[as]();
  }
  const reader = res.body.getReader();
  const stopCancelling = cancelOnAbort(reader, signal);
  const decoder = new TextDecoder("utf-8");
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    stopCancelling();
  }
  text += decoder.decode();
  return as === "json" ? JSON.parse(text) : text;
}

/**
 * Finish consuming a stream after a provider-reported error event before surfacing the error. A provider error is
 * terminal for the stream's application data, but the HTTP response may still be sending its final frame; canceling
 * mid-response tears down a keep-alive connection that a recovery replay could otherwise reuse cleanly. Returns true
 * when EOF was reached and false when the drain failed or was aborted (the caller then cancels the reader).
 */
export async function drainStreamAfterProviderError(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  throwIfAborted: () => void,
): Promise<boolean> {
  try {
    for (;;) {
      throwIfAborted();
      const { done } = await reader.read();
      if (done) return true;
    }
  } catch {
    return false;
  }
}

/**
 * Reads an SSE body, handing each complete event to `onEvent`. Handles CRLF, comments/heartbeats, multi-line data and
 * events split at any byte (including inside UTF-8 sequences). `[DONE]` sentinels are ignored.
 */
export async function readSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (name: string | undefined, data: string) => void,
  onChunk?: () => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const stopCancelling = cancelOnAbort(reader, signal);
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let name: string | undefined;
  let data: string[] = [];
  const throwIfAborted = () => {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    }
  };
  const dispatch = () => {
    throwIfAborted();
    if (data.length) {
      const joined = data.join("\n");
      if (joined.trim() !== "[DONE]") onEvent(name, joined);
    }
    name = undefined;
    data = [];
  };
  const line = (raw: string) => {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (l === "") return dispatch();
    if (l.startsWith(":")) return;
    const colon = l.indexOf(":");
    const field = colon < 0 ? l : l.slice(0, colon);
    let value = colon < 0 ? "" : l.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") name = value;
    else if (field === "data") data.push(value);
  };
  try {
    while (true) {
      throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      throwIfAborted();
      onChunk?.();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const l of lines) {
        throwIfAborted();
        line(l);
      }
    }
    throwIfAborted();
    buffer += decoder.decode();
    if (buffer) line(buffer);
    dispatch();
  } catch (err) {
    const drained = err instanceof ProviderStreamError && !err.malformed && await drainStreamAfterProviderError(reader, throwIfAborted);
    if (!drained) {
      try { await reader.cancel(); } catch {}
    }
    throw err;
  } finally {
    stopCancelling();
  }
}

/** Label prepended when a mid-conversation system message is projected as a user-role notice. */
export const SYSTEM_NOTICE_PREFIX = "[System notice]\n";

export function withSystemNotice(text: string): string {
  return text.startsWith(SYSTEM_NOTICE_PREFIX) ? text : `${SYSTEM_NOTICE_PREFIX}${text}`;
}

export function stateDigest(items: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(items)).digest("hex");
}

/** Opaque state replayable to `owner`: same owner and unaltered since capture. */
export function ownedState(m: ChatMessage, owner: string): any[] | undefined {
  const s = m.provider_state;
  if (!s || s.owner !== owner || !Array.isArray(s.items)) return undefined;
  return stateDigest(s.items) === s.digest ? s.items : undefined;
}

/** Tool ids must match ^[A-Za-z0-9_-]+$ for Anthropic; the mapping is deterministic so calls and results still pair. */
export function wireToolId(id: string): string {
  const clean = (id || "call").replace(/[^A-Za-z0-9_-]/g, "_");
  return clean.slice(0, 64) || "call";
}

export function textOf(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p: any) => (typeof p === "string" ? p : p?.type === "text" ? p.text ?? "" : "")).join("");
  }
  return "";
}

/** Tool-call arguments as an object for protocols that take structured input; malformed text is preserved as {raw}. */
export function argumentsObject(args: string | undefined): Record<string, unknown> {
  try {
    const v = JSON.parse(args || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : { value: v };
  } catch {
    return { raw: args };
  }
}

export function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * A stream reader for a protocol that can state a refusal before the stream ends. Once `isRefusal` has matched, a
 * later failure (error frame, dropped connection, timeout, malformed event) ends the stream instead of failing it: the
 * parser's result is then the refusal, which is not retried. An operator abort stays an abort. Only an explicit refusal
 * latches, so a server that omits the field is unaffected.
 */
export function refusalTerminalStream(isRefusal: (name: string | undefined, data: unknown) => boolean, read: typeof readSse = readSse): typeof readSse {
  return async (body, onEvent, onChunk, signal) => {
    let refused = false;
    try {
      await read(body, (name, raw) => {
        try {
          refused ||= isRefusal(name, JSON.parse(raw));
        } catch {} // `onEvent` reports a malformed event
        onEvent(name, raw);
      }, onChunk, signal);
    } catch (err) {
      const operatorAbort = signal?.aborted && signal.reason?.name !== "TimeoutError";
      if (!refused || operatorAbort) throw err;
    }
  };
}
