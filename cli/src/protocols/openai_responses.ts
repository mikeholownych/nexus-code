/**
 * OpenAI Responses API: request projection from Nexus history and assembly of streamed/non-streamed responses.
 *
 * Requests are stateless (`store: false`); history is replayed in full. Function calls are taken only from completed
 * output items of a response that reached response.completed; only a "completed" status (or that event) completes one. With a reasoning effort configured, encrypted
 * reasoning items are requested and kept as provider_state owned by "openai:<model>", replayed only to that owner.
 */
import type { ChatMessage, ToolCall } from "../types.js";
import type { UsageReport } from "../usage.js";
import {
  num,
  ownedState,
  ProviderStreamError,
  stateDigest,
  textOf,
  type NativeFinish,
  type NativeRequest,
  type NativeRequestInput,
  type NativeResult,
  type StreamParser,
} from "./common.js";

/**
 * Reasoning models reject sampling temperature: the o-series, gpt-5 and every later generation (gpt-5.6, gpt-6, ...),
 * and Codex models. A model this misses is still handled: the client drops a parameter the provider reports as
 * unsupported and retries once.
 */
export function acceptsTemperature(model: string, reasoningEffort?: string): boolean {
  return !reasoningEffort && !/^(o\d|gpt-(?:[5-9]|\d{2,})|.*codex)/i.test(model.replace(/^.*\//, ""));
}

function userContent(content: ChatMessage["content"]): string | any[] {
  if (!Array.isArray(content)) return textOf(content);
  return (content as any[]).flatMap((p): any[] => {
    if (typeof p === "string") return [{ type: "input_text", text: p }];
    if (p?.type === "text") return [{ type: "input_text", text: p.text ?? "" }];
    if (p?.type === "image_url" && typeof p.image_url?.url === "string") return [{ type: "input_image", image_url: p.image_url.url }];
    return [];
  });
}

export function buildResponsesRequest(input: NativeRequestInput): NativeRequest {
  const items: any[] = [];
  let droppedState = 0;
  for (const m of input.messages) {
    if (m.role === "system") items.push({ role: "system", content: textOf(m.content) });
    else if (m.role === "user") items.push({ role: "user", content: userContent(m.content) });
    else if (m.role === "tool") {
      items.push({ type: "function_call_output", call_id: m.tool_call_id ?? "", output: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "") });
    } else {
      const owned = ownedState(m, input.owner);
      if (m.provider_state && !owned) droppedState++;
      if (owned && input.reasoningEffort) items.push(...owned);
      const t = textOf(m.content);
      if (t.trim()) items.push({ role: "assistant", content: t });
      for (const tc of m.tool_calls ?? []) {
        items.push({ type: "function_call", call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments || "{}" });
      }
    }
  }
  const body: Record<string, unknown> = {
    model: input.model,
    input: items,
    store: false,
    stream: input.stream,
    max_output_tokens: input.maxOutputTokens,
  };
  if (input.tools.length) {
    body.tools = input.tools.map((t) => ({ type: "function", name: t.function.name, description: t.function.description, parameters: t.function.parameters, strict: false }));
  }
  if (input.reasoningEffort) {
    body.reasoning = { effort: input.reasoningEffort };
    body.include = ["reasoning.encrypted_content"];
  }
  if (input.temperature !== undefined && acceptsTemperature(input.model, input.reasoningEffort)) body.temperature = input.temperature;
  return { path: "/responses", body, droppedState };
}

function usageOf(u: any): UsageReport | undefined {
  if (!u || typeof u !== "object") return undefined;
  return {
    ...(num(u.input_tokens) !== undefined ? { inputTokens: u.input_tokens } : {}),
    ...(num(u.output_tokens) !== undefined ? { outputTokens: u.output_tokens } : {}),
    ...(num(u.input_tokens_details?.cached_tokens) !== undefined ? { cachedInputTokens: u.input_tokens_details.cached_tokens } : {}),
    ...(num(u.output_tokens_details?.reasoning_tokens) !== undefined ? { reasoningTokens: u.output_tokens_details.reasoning_tokens } : {}),
  };
}

function assemble(output: any[], status: string | undefined, incompleteReason: string | undefined, owner: string, keepReasoning: boolean, usage?: UsageReport, id?: string, model?: string): NativeResult {
  let text = "";
  let refused = false;
  const toolCalls: ToolCall[] = [];
  const opaque: any[] = [];
  for (const item of output) {
    if (item?.type === "message") {
      for (const part of item.content ?? []) {
        if (part?.type === "output_text") text += part.text ?? "";
        else if (part?.type === "refusal") { text += part.refusal ?? ""; refused = true; }
      }
    } else if (item?.type === "function_call") {
      if (item.status && item.status !== "completed") continue; // an unfinished call never runs
      toolCalls.push({ id: item.call_id ?? item.id, type: "function", function: { name: item.name, arguments: item.arguments ?? "{}" } });
    } else if (item?.type === "reasoning" && keepReasoning && item.encrypted_content) {
      opaque.push({ type: "reasoning", id: item.id, encrypted_content: item.encrypted_content, summary: item.summary ?? [] });
    }
  }
  // Queued, in progress, cancelled, unknown and absent statuses are no evidence that the answer is complete.
  let finish: NativeFinish = "incomplete";
  // A refusal part decides the outcome for a completed or incomplete response: it beats tool calls, stop and length.
  if (refused && (status === "completed" || status === "incomplete")) finish = "refusal";
  else if (status === "completed") finish = toolCalls.length ? "tool_calls" : "stop";
  // A content filter stopping the response is a refusal, not an interrupted stream to retry (PRV-16).
  else if (status === "incomplete" && incompleteReason === "content_filter") finish = "refusal";
  else if (status === "incomplete" && incompleteReason === "max_output_tokens") finish = "length";
  const message: ChatMessage = {
    role: "assistant",
    content: text || null,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    ...(opaque.length ? { provider_state: { owner, items: opaque, digest: stateDigest(opaque) } } : {}),
  };
  return { message, finish, usage, providerRequestId: id, effectiveModel: model, text };
}

/** A failure report wins over any status; "completed" with incomplete details contradicts itself. */
function checkTerminal(response: { status?: string; error?: { message?: string; code?: string } | null; incomplete_details?: unknown }, completed: boolean, text: string): void {
  if (response.status === "failed" || response.error) {
    throw new ProviderStreamError(`Response failed: ${response.error?.message ?? "unknown error"}`, response.error?.code, text);
  }
  if (completed && ((response.status ?? "completed") !== "completed" || response.incomplete_details)) {
    throw new ProviderStreamError("Responses terminal data is inconsistent: completion reported with an unfinished status or incomplete details", undefined, text, true);
  }
}

export function parseResponsesResponse(data: any, owner: string, keepReasoning: boolean): NativeResult {
  if (!data || !Array.isArray(data.output)) throw new ProviderStreamError("Responses payload has no output array", undefined, "", true);
  checkTerminal(data, data.status === "completed", "");
  return assemble(data.output, data.status, data.incomplete_details?.reason, owner, keepReasoning, usageOf(data.usage), data.id, data.model);
}

interface RefusalPart { type?: string; refusal?: unknown }

/** The fields of a Responses stream event that can state a refusal. */
interface RefusalEvent {
  type?: string;
  delta?: unknown;
  refusal?: unknown;
  part?: RefusalPart;
  item?: { type?: string; content?: RefusalPart[] };
  response?: { incomplete_details?: { reason?: string }; output?: Array<RefusalEvent["item"]> };
}

/** The text of the refusal a stream event carries ("" when it names none), or undefined when it carries no refusal. */
function refusalOf(ev: RefusalEvent | null | undefined): string | undefined {
  const inParts = (parts: unknown): string | undefined => {
    const part = Array.isArray(parts) ? (parts as Array<RefusalPart | null>).find((p) => p?.type === "refusal") : undefined;
    return part ? String(part.refusal ?? "") : undefined;
  };
  switch (ev?.type) {
    case "response.refusal.delta": return String(ev.delta ?? "");
    case "response.refusal.done": return String(ev.refusal ?? "");
    case "response.content_part.done": return inParts([ev.part]);
    case "response.output_item.done": return ev.item?.type === "message" ? inParts(ev.item.content) : undefined;
    default: return undefined;
  }
}

/** A refusal said by any event of a stream, including a terminal payload that states one. */
export function responsesRefusal(_name: string | undefined, data: unknown): boolean {
  const ev = data as RefusalEvent | null;
  if (refusalOf(ev) !== undefined) return true;
  if (ev?.type !== "response.completed" && ev?.type !== "response.incomplete") return false;
  if (ev.response?.incomplete_details?.reason === "content_filter") return true;
  return Array.isArray(ev.response?.output) && ev.response.output.some((item) => refusalOf({ type: "response.output_item.done", item }) !== undefined);
}

export function responsesStreamParser(owner: string, keepReasoning: boolean, onToken?: (t: string) => void): StreamParser {
  const done: any[] = [];
  let final: any;
  let text = "";
  // Refusal text is evidence, never user-facing output: it is buffered apart from `text`, so no token callback,
  // abort/partial-text path or progress observer ever sees it unredacted. Only the sanitized terminal error carries it.
  let refused = false;
  let refusal = "";
  return {
    text: () => text,
    event(_name, ev) {
      if (final) throw new ProviderStreamError("Received stream event after the response terminal event", undefined, text, true);
      // Deltas accumulate; every other refusal event repeats the whole text, so the longest wins.
      const said = refusalOf(ev);
      if (said !== undefined) {
        refused = true;
        if (ev.type === "response.refusal.delta") refusal += said;
        else if (said.length >= refusal.length) refusal = said;
      }
      switch (ev?.type) {
        case "response.output_text.delta":
          text += ev.delta ?? "";
          if (ev.delta) onToken?.(ev.delta);
          return;
        case "response.output_item.done":
          if (ev.item) done[ev.output_index ?? done.length] = ev.item;
          return;
        case "response.completed":
        case "response.incomplete": {
          const completed = ev.type === "response.completed";
          checkTerminal(ev.response ?? {}, completed, text);
          // The event is the terminal evidence: a missing or conflicting nested status never upgrades an incomplete one.
          final = { ...ev.response, status: completed ? "completed" : "incomplete" };
          return;
        }
        case "response.failed":
          throw new ProviderStreamError(`Response failed: ${ev.response?.error?.message ?? "unknown error"}`, ev.response?.error?.code, text);
        case "error":
          throw new ProviderStreamError(`Provider error frame mid-stream: ${ev.message ?? ev.error?.message ?? JSON.stringify(ev)}`, ev.code ?? ev.error?.code, text);
        default:
          return;
      }
    },
    result() {
      const base: NativeResult = final
        ? assemble(Array.isArray(final.output) && final.output.length ? final.output : done.filter(Boolean), final.status, final.incomplete_details?.reason, owner, keepReasoning, usageOf(final.usage), final.id, final.model)
        : { message: { role: "assistant", content: text || null }, finish: "incomplete", text };
      // Refusal seen while streaming wins over whatever the terminal payload says (tool calls, length, stop): no tool
      // call, retry or completed receipt may come from a refused response.
      if (!refused) return base;
      const said = refusal || (base.finish === "refusal" ? base.text : "");
      return { ...base, message: { role: "assistant", content: said || null, refusal: said || undefined }, finish: "refusal", text: said };
    },
  };
}
