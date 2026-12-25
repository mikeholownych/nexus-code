import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
export const NEXUS_LIB_API_VERSION = 3;
export class SidecarClient extends EventEmitter {
  constructor(child) {
    super(); this.child = child;
    createInterface({ input: child.stdout }).on("line", line => {
      const e = JSON.parse(line);
      if (e.type === "hello") this.hello = e;
      this.emit("event", e);
      if (e.type === "approval.request" && this.approval) {
        void this.approval(e).then(decision => { if (!this.waived) this.send({ type: "fixture.answer", decision }); });
      }
      if (e.type === "turn.result") { this.finish?.(e); this.finish = undefined; }
    });
    child.once("exit", () => this.emit("exit"));
  }
  send(e) { this.child.stdin.write(JSON.stringify(e) + "\n"); }
  async initialize() { return { capabilities: ["models.list", "model.select", "gate.status", "tool.detail", "child.subscribe", "child.unsubscribe"], experimental: ["session.resume", "receipt.verify", "waiver.scoped"] }; }
  async resumeSession(session) {
    if (session === "invalid") throw new Error("Not found");
    this.emit("event", { type: "history", session, messages: [{ role: "user", text: "restored" }] });
  }
  async prompt(text, options) {
    this.approval = options.onApproval;
    return new Promise((resolve, reject) => {
      this.finish = resolve;
      options.signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
      this.send({ type: "fixture.prompt", text });
    });
  }
  async requestScopedWaiver(scope, reason) {
    if (!scope || !reason.trim()) throw new Error("Invalid request");
    return { reviewId: "review-one", expiresAt: Date.now() + 10000 };
  }
  async decideScopedWaiver(scope, reviewId, decision) {
    if (!scope || reviewId !== "review-one") throw new Error("Invalid review");
    this.waived = true;
    this.send({ type: "fixture.answer", decision });
    return { receiptId: "receipt-waiver", decision };
  }
  async receipt() { return { sections: [{ title: "Verifier", rows: [["command", "test"], ["at", "2026-01-01"]] }] }; }
  async verifyReceiptChain() { return { verdict: { status: "intact" } }; }
  async gateStatus() { return { status: { valid: true, reason: "match", head: "abc", tree: "def", receipt_digest: "digest", checked_at: "today" } }; }
  async shutdown() { this.child.stdin.end(); this.child.kill(); }
}
