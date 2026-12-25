import { z } from "zod";
import { agentOperations } from "./agent.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const scope = { workspaceId: id, generation: id };
const uri = z.string().max(8192).startsWith("nexus-fs://");
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const DOCUMENT_TEXT_LIMIT = 128 * 1024;
const text = z.string().max(512 * 1024);
const documentText = z.string().max(DOCUMENT_TEXT_LIMIT);
const obj = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const input = <T extends z.ZodRawShape>(shape: T) => obj({ ...scope, ...shape });
const file = obj({ uri, revision });
const stream = obj({ stream: id });
const entry = obj({ uri, name: z.string().max(255), directory: z.boolean() });
const hit = obj({ uri, revision, line: z.number().int().nonnegative(), column: z.number().int().nonnegative(), preview: z.string().max(500) });
export const featureOperations = {
  ...agentOperations,
  "fs.document": { input: input({ uri }), output: obj({ uri, revision, text: documentText, encoding: z.enum(["utf8", "utf16le", "utf16be", "latin1"]), bom: z.boolean() }) },
  "fs.write": { input: input({ uri, revision, text, operationId: id }), output: file },
  "fs.list": { input: input({ uri }), output: obj({ entries: z.array(entry).max(2000), partial: z.boolean() }) },
  "fs.create": { input: input({ uri, directory: z.boolean(), operationId: id }), output: obj({ uri }) },
  "fs.move": { input: input({ uri, destination: uri, revision, operationId: id }), output: file },
  "fs.remove": { input: input({ uri, revision, operationId: id }), output: obj({ removed: z.boolean() }) },
  "fs.find": { input: input({ query: z.string().max(1024) }), output: obj({ entries: z.array(entry).max(200), partial: z.boolean() }) },
  "fs.observe": { input: input({}), output: stream },
  "search.preview": { input: input({ root: uri, query: z.string().min(1).max(1024), replacement: z.string().max(1024), includeIgnored: z.boolean().optional(), operationId: id }), output: obj({ hits: z.array(hit).max(500), partial: z.boolean() }) },
  "search.cancel": { input: input({ operationId: id }), output: obj({ cancelled: z.boolean() }) },
  "search.apply": { input: input({ uri, revision, query: z.string().min(1).max(1024), replacement: z.string().max(1024), operationId: id }), output: file },
  "git.inspect": { input: input({}), output: obj({ head: z.string().max(64), index: revision, worktrees: z.array(z.string().max(8192)).max(200), history: z.array(obj({ hash: z.string().max(64), subject: z.string().max(500) })).max(50), changes: z.array(obj({ path: z.string().max(8192), status: z.string().max(4) })).max(2000), partial: z.boolean() }) },
  "git.patch": { input: input({ path: z.string().min(1).max(8192), staged: z.boolean() }), output: obj({ patch: z.string().max(500000), patchDigest: revision, head: z.string().max(64), index: revision, partial: z.boolean() }) },
  "git.stage": { input: input({ path: z.string().min(1).max(8192), hunk: z.number().int().nonnegative(), lines: z.array(z.number().int().nonnegative()).min(1).max(10000), head: z.string().max(64), index: revision, patchDigest: revision, reverse: z.boolean() }), output: obj({ done: z.boolean() }) },
  "git.stageFile": { input: input({ uri, revision, head: z.string().max(64), index: revision }), output: obj({ done: z.boolean() }) },
  "git.commit": { input: input({ message: z.string().min(1).max(4096), head: z.string().max(64), index: revision }), output: obj({ head: z.string().max(64) }) },
  "git.resolve": { input: input({ uri, revision, text, operationId: id }), output: file },
  "pty.start": { input: input({ rows: z.number().int().min(1).max(1000), cols: z.number().int().min(1).max(1000), task: z.enum(["typescript-test", "rust-test", "typescript-build", "rust-check"]).optional() }), output: stream },
  "pty.input": { input: input({ stream: id, data: z.string().max(65536) }), output: obj({ done: z.boolean() }) },
  "pty.resize": { input: input({ stream: id, rows: z.number().int().min(1).max(1000), cols: z.number().int().min(1).max(1000) }), output: obj({ done: z.boolean() }) },
  "language.start": { input: input({ language: z.enum(["typescript", "rust"]) }), output: stream },
  "language.call": { input: input({ stream: id, method: z.enum(["textDocument/didOpen", "textDocument/didChange", "textDocument/definition", "textDocument/hover", "textDocument/rename"]), params: z.unknown() }), output: obj({ result: z.unknown() }) },
  "debug.start": { input: input({ language: z.enum(["typescript", "rust"]), program: uri, line: z.number().int().positive() }), output: stream },
  "debug.call": { input: input({ stream: id, command: z.enum(["continue", "next", "stackTrace", "scopes", "variables", "disconnect"]), args: z.record(z.string(), z.unknown()) }), output: obj({ result: z.unknown() }) },
  "tests.run": { input: input({ targetId: id }), output: stream },
  "tests.discover": { input: input({ language: z.enum(["typescript", "rust"]) }), output: obj({ targets: z.array(obj({ id, label: z.string().max(500) })).max(1000), partial: z.boolean() }) },
} as const;
