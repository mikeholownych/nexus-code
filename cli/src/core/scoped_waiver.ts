import { createHash, randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { appendLinesDurably } from "./durable_file.js";

export interface WaiverScope {
  hostId: string;
  workspaceId: string;
  generation: string;
  turnId: string;
  requestId: string;
  actionDigest: string;
}
export interface WaiverReview { reviewId: string; expiresAt: number }
export interface WaiverDisposition { receiptId: string; decision: "grant" | "deny" }

const fields = ["hostId", "workspaceId", "generation", "turnId", "requestId", "actionDigest"] as const;
export function validWaiverScope(v: unknown): v is WaiverScope {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const s = v as Record<string, unknown>;
  return Object.keys(s).length === fields.length && fields.every(k => typeof s[k] === "string" &&
    (k === "actionDigest" ? /^[a-f0-9]{64}$/.test(s[k] as string) : k === "turnId" ? (s[k] as string).length > 0 && (s[k] as string).length <= 8192 : /^[A-Za-z0-9_-]{1,96}$/.test(s[k] as string)));
}
export function waiverDigest(scope: Omit<WaiverScope, "actionDigest">, tool: string, args: unknown): string {
  return createHash("sha256").update(JSON.stringify([scope, tool, args])).digest("hex");
}
function same(a: WaiverScope, b: WaiverScope): boolean {
  return fields.every(k => a[k] === b[k]);
}

/** One authority per sidecar connection. No grant survives a restart or changes sandbox policy. */
export class ScopedWaivers {
  private pending = new Map<string, { scope: WaiverScope; expiresAt: number }>();
  constructor(private readonly permitted: () => boolean,
    private readonly audit: (record: object) => void = record => {
      const root = process.env.NEXUS_STATE_DIR || path.join(os.homedir(), ".nexus");
      appendLinesDurably(path.join(root, "scoped-waivers", "audit.jsonl"), [JSON.stringify(record)]);
    }, private readonly now: () => number = Date.now) {}

  request(scope: WaiverScope, current: WaiverScope, reason: string, expiresAt: number): WaiverReview {
    if (!this.permitted() || !validWaiverScope(scope) || !same(scope, current) || expiresAt <= this.now() ||
      !reason.trim() || reason.length > 1024) throw new Error("Waiver unavailable or stale");
    if (this.pending.size) throw new Error("Waiver review already pending");
    const reviewId = randomUUID();
    this.audit({ version: 1, event: "requested", reviewId, scope, reasonHash: createHash("sha256").update(reason).digest("hex"),
      expiresAt, at: new Date(this.now()).toISOString() });
    this.pending.set(reviewId, { scope: { ...scope }, expiresAt });
    return { reviewId, expiresAt };
  }
  decide(reviewId: string, scope: WaiverScope, current: WaiverScope, decision: "grant" | "deny"): WaiverDisposition {
    const entry = this.pending.get(reviewId);
    if (!entry || !validWaiverScope(scope) || !same(scope, entry.scope) || !same(scope, current) ||
      entry.expiresAt <= this.now() || !this.permitted() || !["grant", "deny"].includes(decision)) {
      throw new Error("Waiver unavailable or stale");
    }
    this.pending.delete(reviewId);
    const receiptId = randomUUID();
    this.audit({ version: 1, event: "decided", receiptId, reviewId, scope, decision, at: new Date(this.now()).toISOString() });
    if (decision === "grant" && entry.expiresAt <= this.now()) {
      this.audit({ version: 1, event: "expired-after-audit", receiptId, reviewId, scope, decision: "deny", at: new Date(this.now()).toISOString() });
      throw new Error("Waiver expired while recording the decision");
    }
    return { receiptId, decision };
  }
  clear(): void { this.pending.clear(); }
}
