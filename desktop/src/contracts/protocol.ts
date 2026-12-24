import { z } from "zod";
import { featureOperations } from "./features.js";

export const LIMITS = Object.freeze({ frame: 1024 * 1024, chunk: 48 * 1024, stream: 256 * 1024, session: 8 * 1024 * 1024, heartbeatMs: 5000, leaseMs: 30000, graceMs: 5000 });
export const VERSION = Object.freeze({ major: 1, minor: 0 });
export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
export const scopeSchema = z.object({ workspaceId: id, generation: id }).strict();
export type Scope = z.infer<typeof scopeSchema>;
export const reasonSchema = z.enum(["invalid", "denied", "unavailable", "cancelled", "timeout", "disconnected", "unknown", "incompatible", "conflict", "overflow"]);
export type Reason = z.infer<typeof reasonSchema>;
export class DesktopError extends Error {
  constructor(public readonly reason: Reason, message: string) { super(message); }
}
export const postureSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("blocked"), reason: z.string().max(240) }).strict(),
  z.object({ state: z.literal("sandboxed"), engine: z.string().max(64), policyDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
]);
export const helloSchema = z.object({
  major: z.number().int(), minor: z.number().int().nonnegative(), build: z.string().max(128),
  platform: z.enum(["linux", "darwin", "win32"]), arch: z.enum(["x64", "arm64"]),
  capabilities: z.array(z.string().max(80)).max(100), frame: z.number().int().positive().max(LIMITS.frame),
  credit: z.number().int().positive().max(LIMITS.stream), heartbeatMs: z.number().int().positive(),
  leaseMs: z.number().int().positive(), posture: postureSchema,
}).strict();
export type Hello = z.infer<typeof helloSchema>;
const uri = z.string().max(8192).startsWith("nexus-fs://");
const scoped = { ...scopeSchema.shape };
const empty = z.object({}).strict();
const file = z.object({ uri, revision: z.string().min(1).max(128) }).strict();
const stream = z.object({ stream: id }).strict();
const turn = z.object({ ...scoped, turnId: id, requestId: id, actionDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const scopedInput = <T extends z.ZodRawShape>(shape: T) => z.object({ ...scoped, ...shape }).strict();
export const operations = {
  ...featureOperations,
  "host.hello": { input: empty, output: helloSchema },
  "workspace.open": { input: z.object({ root: z.string().min(1).max(8192), trusted: z.boolean() }).strict(), output: z.object({ ...scoped, root: uri, displayPath: z.string().max(8192), posture: postureSchema }).strict() },
  "runtime.check": { input: scopeSchema, output: z.object({ sdk: z.literal(3), sidecar: z.literal(1) }).strict() },
  "health.heartbeat": { input: scopeSchema, output: z.object({ alive: z.literal(true) }).strict() },
  "workspace.close": { input: scopeSchema, output: z.object({ closed: z.literal(true) }).strict() },
  "fs.read": { input: z.object({ ...scoped, uri }).strict(), output: z.object({ uri, revision: z.string().max(128), text: z.string().max(512 * 1024) }).strict() },
  "fs.save": { input: scopedInput({ uri, revision: z.string().min(1).max(128), text: z.string().max(512 * 1024), operationId: id }), output: file },
  "fs.watch": { input: scopedInput({ root: uri }), output: stream },
  "git.diff": { input: scopedInput({ before: file, after: file }), output: stream },
  "git.status": { input: scopeSchema, output: z.object({ changed: z.array(file).max(10000) }).strict() },
  "pty.open": { input: scopedInput({ cwd: uri, rows: z.number().int().min(1).max(1000), cols: z.number().int().min(1).max(1000) }), output: stream },
  "search.start": { input: scopedInput({ root: uri, query: z.string().min(1).max(4096) }), output: stream },
  "lsp.open": { input: scopedInput({ root: uri, language: z.string().min(1).max(80) }), output: stream },
  "debug.open": { input: scopedInput({ trustedConfigId: id }), output: stream },
  "test.run": { input: scopedInput({ targetId: id }), output: stream },
  "agent.start": { input: scopedInput({ intent: z.enum(["plan", "execute", "verify"]), prompt: z.string().max(65536), files: z.array(file).max(1000) }), output: z.object({ turnId: id, stream: id }).strict() },
  "agent.decide": { input: turn.extend({ decision: z.enum(["approve", "deny"]) }).strict(), output: z.object({ accepted: z.boolean() }).strict() },
  "policy.requestWaiver": { input: turn.extend({ reason: z.string().min(1).max(1024) }).strict(), output: z.object({ reviewId: id }).strict() },
  "agent.cancel": { input: scopedInput({ turnId: id }), output: z.object({ acknowledged: z.boolean() }).strict() },
  "agent.receipt": { input: scopedInput({ turnId: id }), output: z.object({ receiptId: id.nullable() }).strict() },
} as const;
export type Method = keyof typeof operations;
export type Input<M extends Method> = z.infer<(typeof operations)[M]["input"]>;
export type Output<M extends Method> = z.infer<(typeof operations)[M]["output"]>;
export const requestSchema = z.object({ jsonrpc: z.literal("2.0"), id, method: z.string().max(80), params: z.unknown() }).strict();
export const responseSchema = z.union([
  z.object({ jsonrpc: z.literal("2.0"), id, result: z.unknown() }).strict(),
  z.object({ jsonrpc: z.literal("2.0"), id, error: z.object({ reason: reasonSchema, message: z.string().max(240) }).strict() }).strict(),
]);
export const eventSchema = z.object({
  jsonrpc: z.literal("2.0"), method: z.literal("stream.event"),
  params: z.object({ ...scoped, stream: id, seq: z.number().int().nonnegative(), data: z.string().max(Math.ceil(LIMITS.chunk / 3) * 4).optional(), terminal: z.enum(["complete", "cancelled", "failed"]).optional() }).strict()
}).strict().refine(v => (v.params.data !== undefined) !== (v.params.terminal !== undefined));
export function sameScope(a: Scope, b: Scope): boolean { return a.workspaceId === b.workspaceId && a.generation === b.generation; }
export function validateInput(method: Method, value: unknown): void {
  if (!operations[method].input.safeParse(value).success) throw new DesktopError("invalid", "Invalid request");
}
export function negotiate(value: unknown): Hello {
  const h = helloSchema.parse(value);
  if (h.major !== VERSION.major || !["workspace", "fs.read", "health.heartbeat", "workspace.close"].every(c => h.capabilities.includes(c))) throw new DesktopError("incompatible", "Incompatible host");
  return h;
}
