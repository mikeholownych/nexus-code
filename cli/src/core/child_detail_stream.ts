import { formatSafeSidecarText } from "../safe_text.js";
import type { ChildKey, ChildKind, ChildEvent, ChildSnapshot } from "../protocol.js";
export type { ChildKey, ChildKind, ChildEvent, ChildSnapshot } from "../protocol.js";

export const CHILD_DETAIL_MAX_EVENTS = 128;
export const CHILD_DETAIL_MAX_BYTES = 64 * 1024;
const MAX_CHILDREN = 256;
const MAX_TEXT_BYTES = 2048;

export function childKey(key: ChildKey): string {
  return JSON.stringify([key.session, key.parent, key.child]);
}

function validKey(key: ChildKey): boolean {
  return [key.session, key.parent, key.child].every(v => typeof v === "string" && v.length > 0 && Buffer.byteLength(v) <= 160);
}

function safeText(text: string): string {
  const safe = formatSafeSidecarText(text);
  const bytes = Buffer.from(safe);
  return bytes.length <= MAX_TEXT_BYTES ? safe : bytes.subarray(0, MAX_TEXT_BYTES - 16).toString("utf8").replace(/\uFFFD$/, "") + " [truncated]";
}

/** A bounded, session scoped display journal. It grants no authority to its consumers. */
export class ChildDetailStream {
  private readonly children = new Map<string, ChildSnapshot>();
  private readonly finished = new Set<string>();

  append(key: ChildKey, kind: ChildKind, text: string): ChildEvent | undefined {
    if (!validKey(key)) throw new Error("Invalid child detail identity");
    const id = childKey(key);
    let state = this.children.get(id);
    if (!state) {
      if (this.children.size >= MAX_CHILDREN) {
        const oldest = this.finished.values().next().value;
        if (oldest === undefined) return undefined;
        this.children.delete(oldest);
        this.finished.delete(oldest);
      }
      state = { ...key, seq: 0, lost: false, events: [], decisions: {} };
      this.children.set(id, state);
    }
    const event = { ...key, seq: ++state.seq, kind, text: safeText(text) };
    if (kind !== "progress" && kind !== "tool") state.decisions[kind] = event.text;
    // Progress is replaceable; retain its sequence so a subscriber can detect the gap.
    if (kind === "progress" && state.events.at(-1)?.kind === "progress") {
      state.events.pop();
      state.lost = true;
    }
    state.events.push(event);
    while (state.events.length > CHILD_DETAIL_MAX_EVENTS || Buffer.byteLength(JSON.stringify(state)) > CHILD_DETAIL_MAX_BYTES) {
      state.events.shift();
      state.lost = true;
    }
    return event;
  }

  snapshot(key: ChildKey): ChildSnapshot | undefined {
    const state = this.children.get(childKey(key));
    return state && { ...state, events: state.events.map(e => ({ ...e })), decisions: { ...state.decisions } };
  }

  has(key: ChildKey): boolean { return this.children.has(childKey(key)); }
  finish(key: ChildKey): void { if (this.has(key)) this.finished.add(childKey(key)); }
  clear(): void { this.children.clear(); this.finished.clear(); }
}
