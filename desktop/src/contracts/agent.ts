import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const scope = { workspaceId: id, generation: id };
const input = <T extends z.ZodRawShape>(shape: T) => z.object({ ...scope, ...shape }).strict();
const out = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const label = z.string().max(500);
const model = out({ provider: label, model: label });
export const roles = ["planning", "coding", "search", "memory", "shell_summary", "goal_review"] as const;
const roleRoute = out({ role: z.enum(roles), provider: label.nullable(), model: label.nullable(), revision: label.nullable() });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const attachment = out({ uri: z.string().startsWith("nexus-fs://").max(8192), revision: digest,
  unsaved: z.boolean(), selection: z.string().max(16000).optional() });
export const decisionScope = out({ turnId: id, requestId: id, actionDigest: digest });
export const agentOperations = {
  "agent.info": { input: input({}), output: out({ sessions: z.array(id).max(100), session: id.nullable(),
    model: label.nullable(), routes: z.array(roleRoute).max(6), route: model.nullable(), contextTokens: z.number().nonnegative().nullable(),
    contextLimit: z.number().positive().nullable(), steps: z.number().int().positive(), minutes: z.number().positive(),
    capabilities: z.array(label).max(100), scope: out(scope), execution: z.boolean(), history: z.array(out({ role: label, text: z.string().max(4000) })).max(100) }) },
  "agent.models": { input: input({}), output: out({ models: z.array(model).max(1000), current: model.nullable(), stale: z.boolean() }) },
  "agent.route": { input: input({ provider: label, model: label }), output: out({ selected: z.boolean() }) },
  "agent.resetRoute": { input: input({}), output: out({ selected: z.boolean() }) },
  "agent.restore": { input: input({ session: id }), output: out({ restored: z.boolean() }) },
  "agent.submit": { input: input({ intent: z.enum(["plan", "execute", "verify"]), prompt: z.string().min(1).max(65536),
    files: z.array(attachment).max(32), operationId: id }), output: out({ turnId: id, stream: id }) },
  "agent.answer": { input: input({ ...decisionScope.shape, decision: z.enum(["approve", "deny"]) }), output: out({ accepted: z.boolean() }) },
  "agent.stop": { input: input({ turnId: id }), output: out({ stopped: z.boolean() }) },
  "agent.waiver": { input: input({ ...decisionScope.shape, reason: z.string().min(1).max(1024) }), output: out({ reviewId: id, expiresAt: z.number().int().positive() }) },
  "agent.waiverDecide": { input: input({ ...decisionScope.shape, reviewId: id, decision: z.enum(["grant", "deny"]) }),
    output: out({ receiptId: id, decision: z.enum(["grant", "deny"]) }) },
  "agent.gate": { input: input({}), output: out({ valid: z.boolean(), reason: label, head: label.nullable(), tree: label.nullable(),
    branch: label.nullable(), checkedAt: label, receiptDigest: label.nullable() }) },
  "agent.childOpen": { input: input({ turnId: id, callId: id }), output: out({ stream: id }) },
  "agent.child": { input: input({ turnId: id, callId: id }), output: out({ profile: label, status: label,
    inputs: z.string().max(4000), output: z.string().max(4000), effectsUnknown: z.boolean() }) },
  "agent.hunk": { input: input({ turnId: id, hunkId: id }), output: out({ path: label, revision: digest.nullable(),
    digest, preview: z.string().max(12000), truncated: z.boolean(), current: z.boolean() }) },
  "agent.inspectReceipt": { input: input({ turnId: id }), output: out({ turnId: id, receiptId: label.nullable(),
    execution: label, outcome: label, verifier: label.nullable(), timestamp: label.nullable(),
    scope: out(scope), head: label.nullable(), tree: label.nullable(), gateDigest: label.nullable(), gateValid: z.boolean().nullable(),
    chain: label, sections: z.array(out({ title: label, rows: z.array(z.tuple([label, z.string().max(2000)])).max(100) })).max(30) }) },
  "agent.export": { input: input({ turnId: id }), output: out({ preview: z.string().max(200000) }) },
} as const;
export type Attachment = z.infer<typeof attachment>;
export type DecisionScope = z.infer<typeof decisionScope>;
