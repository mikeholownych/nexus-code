import { createHash } from "node:crypto";
import type { ChatMessage, ToolDefinition } from "../types.js";
import type { UsageReport } from "../usage.js";
import { stableToolDefinitions } from "./tool_grammar_provider.js";
import { textOf } from "../protocols/common.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
// Route identities are compared by equality and never passed to a hash function.
// Only the process-local tag is exposed in measurements.
const routeTags = new Map<string, number>();
let nextRouteTag = 1;
function routeTag(route: PrefixRouteIdentity): number {
  const key = JSON.stringify([route.host, route.workspace, route.principal, route.endpoint,
    route.adapter, route.model, route.trusted, route.routeRevision ?? "", route.sourceRevision ?? ""]);
  let tag = routeTags.get(key);
  if (tag === undefined) {
    if (routeTags.size >= 64) routeTags.clear();
    tag = nextRouteTag++;
    routeTags.set(key, tag);
  }
  return tag;
}

/** Identity contains no credentials. Account is an opaque process-local principal marker. */
export interface PrefixRouteIdentity {
  host: string;
  workspace: string;
  principal: string;
  endpoint: string;
  adapter: string;
  model: string;
  trusted: boolean;
  sourceRevision?: string;
  routeRevision?: string;
}

export interface PrefixEvidence {
  fingerprint: string;
  prefixDigest: string;
  prefixBytes: number;
  epoch: number;
  rebuilt: boolean;
}

export interface PrefixMeasurement extends PrefixEvidence {
  firstTokenMs?: number;
  latencyMs?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
}

/** Content-free measurements from the actual serialized provider request. Missing counters are unsupported. */
export function promptPrefixTraceAttributes(measurement?: PrefixMeasurement): Record<string, string | number | boolean> {
  if (!measurement) return {};
  return {
    "nexus.prompt.fingerprint": measurement.fingerprint,
    "nexus.prompt.prefix_digest": measurement.prefixDigest,
    "nexus.prompt.prefix_bytes": measurement.prefixBytes,
    "nexus.prompt.epoch": measurement.epoch,
    "nexus.prompt.rebuilt": measurement.rebuilt,
    ...(measurement.latencyMs === undefined ? {} : { "nexus.prompt.latency_ms": measurement.latencyMs }),
    ...(measurement.firstTokenMs === undefined ? {} : { "nexus.prompt.first_token_ms": measurement.firstTokenMs }),
    ...(measurement.cachedInputTokens === undefined ? {} : { "nexus.prompt.cached_input_tokens": measurement.cachedInputTokens }),
    ...(measurement.cacheWriteTokens === undefined ? {} : { "nexus.prompt.cache_write_tokens": measurement.cacheWriteTokens }),
  };
}

/**
 * Put the conversation after the fixed wire fields. The prefix ends at the first system instruction
 * when present; later system notices and task state remain outside the reusable prefix. The returned
 * payload is the exact string sent to the adapter, so evidence measures wire bytes, not an estimate.
 */
export function serializePromptPrefix(
  body: Record<string, unknown>, messages: readonly ChatMessage[], route: PrefixRouteIdentity, tools: readonly ToolDefinition[] = [],
): { payload: string; fingerprint: string; prefixDigest: string; prefixBytes: number } {
  const conversation = ["messages", "input", "contents"].find((key) => Array.isArray(body[key]));
  const fields = Object.keys(body).filter((key) => key !== conversation);
  // Keep adapter values intact. Tools precede system instructions and conversation on every wire format.
  const priority = (key: string) => key === "model" ? 0 : key === "tools" || key === "toolConfig" ? 1
    : key === "system" || key === "systemInstruction" ? 3 : 2;
  fields.sort((a, b) => priority(a) - priority(b) || (a < b ? -1 : a > b ? 1 : 0));
  if (conversation) fields.push(conversation);
  const ordered = Object.fromEntries(fields.map((key) => [key, body[key]]));
  const payload = JSON.stringify(ordered);
  // The first system message owns the fixed policy, rules and admitted facts. Other system
  // messages include changing ledgers and compaction summaries, even when adjacent to it.
  const eligible: unknown[] = messages[0]?.role === "system" && messages[0].content ? [messages[0].content] : [];
  let prefixEnd = payload.length;
  let offset = 1;
  for (const key of fields) {
    const head = JSON.stringify(key) + ":";
    const value = JSON.stringify(body[key]);
    if (value === undefined) continue;
    const valueStart = offset + head.length;
    if (key === conversation || key === "system" || key === "systemInstruction") {
      // Search only the first system item. Later conversation text may contain the same words.
      let searchable = value;
      let itemEnd = -1;
      let itemStart = 0;
      if (key === conversation) {
        const firstItem = (body[key] as Array<{ role?: string }>)[0];
        if (firstItem?.role === "system") {
          searchable = JSON.stringify(firstItem);
          itemStart = value.indexOf(searchable);
          // Relative to the item, like the offsets found inside it; itemStart is added once below.
          if (itemStart >= 0) itemEnd = searchable.length;
        } else {
          searchable = "";
        }
      }
      let end = -1;
      for (const content of eligible) {
        const text = textOf(content as ChatMessage["content"]);
        if (!text) continue;
        const encoded = JSON.stringify(text).slice(1, -1);
        const at = searchable.indexOf(encoded, end < 0 ? 0 : end);
        if (at < 0) break;
        end = at + encoded.length;
      }
      // Egress filtering may change the system text. Measure the actual wire value in that case.
      if (end < 0 && eligible.length) {
        if (key !== conversation) end = value.length;
        else if (itemEnd >= 0) end = itemEnd;
      }
      if (end >= 0) prefixEnd = valueStart + itemStart + end;
      else if (key === conversation) prefixEnd = valueStart + 1; // opening array
      else prefixEnd = valueStart; // no reusable system text can be proven
      break;
    }
    offset = valueStart + value.length + 1;
  }
  const prefix = payload.slice(0, prefixEnd);
  const prefixDigest = digest(prefix);
  // The wire prefix covers active system/rules/facts and adapted tools. Trust and route changes
  // invalidate even when their current rendered text happens to be identical.
  const contentFingerprint = digest(JSON.stringify([prefixDigest, digest(JSON.stringify(eligible)),
    digest(JSON.stringify(stableToolDefinitions(tools)))]));
  const fingerprint = `${routeTag(route)}:${contentFingerprint}`;
  return { payload, fingerprint, prefixDigest, prefixBytes: Buffer.byteLength(prefix, "utf8") };
}

/** Holds only hashes and measurements; never retains prompt content or backend cache state. */
export class PromptPrefixTracker {
  private previous?: string;
  private epoch = 0;
  private latest?: PrefixMeasurement;
  prepare(body: Record<string, unknown>, messages: readonly ChatMessage[], route: PrefixRouteIdentity, tools: readonly ToolDefinition[] = []) {
    const { payload, ...identity } = serializePromptPrefix(body, messages, route, tools);
    const rebuilt = this.previous !== identity.fingerprint;
    if (rebuilt) { this.previous = identity.fingerprint; this.epoch++; }
    const evidence = { ...identity, epoch: this.epoch, rebuilt };
    this.latest = evidence;
    return { payload, evidence };
  }
  complete(evidence: PrefixEvidence, latencyMs: number, firstTokenMs: number | undefined, usage?: UsageReport): PrefixMeasurement {
    const result: PrefixMeasurement = { ...evidence, latencyMs,
      ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
      ...(usage?.cachedInputTokens === undefined ? {} : { cachedInputTokens: usage.cachedInputTokens }),
      ...(usage?.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
    };
    this.latest = result;
    return result;
  }
  snapshot(): PrefixMeasurement | undefined { return this.latest && { ...this.latest }; }
}
