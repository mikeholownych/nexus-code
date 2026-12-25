import type { Input, Output, Scope } from "../contracts/protocol.js";
import type { featureOperations } from "../contracts/features.js";
export type Feature = keyof typeof featureOperations;
type Reply<T> = { ok: true; value: T } | { ok: false; error: string };
export async function feature<K extends Feature>(method: K, input: Omit<Input<K>, keyof Scope>): Promise<Output<K>> {
  const result = await window.nexusDesktop.features[method](input) as Reply<Output<K>>;
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
export function pathOf(uri: string) { return uri.split("/").slice(3).map(decodeURIComponent).join("/"); }
export function newId() { return crypto.randomUUID(); }
export function cancel(stream: string) { void window.nexusDesktop.cancelStream(stream); }
type Event = { data: Uint8Array | null; terminal?: string };
const listeners = new Map<string, (event: Event) => void>();
const pending = new Map<string, Event[]>();
window.nexusDesktop.onStream(event => {
  const data = event.data === null ? null : Uint8Array.from(atob(event.data), c => c.charCodeAt(0));
  const value = { data, terminal: event.terminal };
  const fn = listeners.get(event.stream);
  if (fn) fn(value);
  else {
    const q = pending.get(event.stream) ?? [];
    if (pending.size < 32 && q.length < 1024) { q.push(value); pending.set(event.stream, q); }
    else { pending.delete(event.stream); cancel(event.stream); }
  }
});
export function listen(stream: string, fn: (event: Event) => void) {
  listeners.set(stream, fn);
  const q = pending.get(stream); pending.delete(stream);
  q?.forEach(fn);
  return () => { listeners.delete(stream); pending.delete(stream); };
}
export function ack(stream: string, data: Uint8Array) {
  if (data.length) void window.nexusDesktop.acknowledge(stream, data.length);
}
