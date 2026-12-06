import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import "./helpers/leak_guard.js";
import { makeAgent, makeWorld } from "./helpers/tool_characterization.js";
import { startGateway } from "./helpers/fixtures.js";

test("a read-only diagnosis remains available without replacing an unresolved side-effect record", async (t) => {
  const world = makeWorld({ "known.txt": "diagnostic contents\n" });
  t.after(() => world.close());
  const gateway = await startGateway((requestNumber) => {
    if (requestNumber === 1) {
      return { kind: "tools", calls: [{ id: "write-unknown", name: "write_file", args: { path: "possibly-written.txt", content: "effect happened\n" } }] };
    }
    if (requestNumber === 2) {
      return { kind: "tools", calls: [{ id: "read-diagnostic", name: "read_file", args: { path: "known.txt" } }] };
    }
    if (requestNumber === 3) {
      return { kind: "tools", calls: [{ id: "write-unrelated", name: "write_file", args: { path: "unrelated.txt", content: "must remain blocked\n" } }] };
    }
    return { kind: "text", content: "Stop and leave the unresolved operation visible." };
  });
  t.after(() => gateway.close());

  const first = makeAgent(world, {
    mode: "auto",
    fullAccess: true,
    config: { endpoint: gateway.url, maxSteps: 1 },
  });
  const firstStore = first.getStateManager();
  const recordOperationEnd = firstStore.recordOperationEnd.bind(firstStore);
  let failEndOnce = true;
  firstStore.recordOperationEnd = ((...args: Parameters<typeof firstStore.recordOperationEnd>) => {
    if (failEndOnce) {
      failEndOnce = false;
      throw new Error("injected end-journal failure after the write took effect");
    }
    return recordOperationEnd(...args);
  }) as typeof firstStore.recordOperationEnd;

  const firstResult = await first.runTurn("Write possibly-written.txt once.");
  const taskId = (first as any).currentTaskId as string;
  assert.equal(firstResult.reason, "PERSISTENCE_FAILED");
  const effectRoots = [world.repo, ...(first.getActiveWorktree() ? [first.getActiveWorktree()!.worktreePath] : [])];
  const effectWritten = effectRoots.some((root) => fs.existsSync(path.join(root, "possibly-written.txt"))
    && fs.readFileSync(path.join(root, "possibly-written.txt"), "utf8") === "effect happened\n");
  assert.ok(effectWritten, JSON.stringify({ effectRoots, workspace: (first as any).config.workspace, messages: (first as any).messages, receipts: (first as any).lastToolReceipts, firstResult }));
  assert.equal(firstStore.loadTaskState(taskId).currentOperation?.status, "outcome_unknown");

  const recovered = makeAgent(world, {
    mode: "auto",
    fullAccess: true,
    config: { endpoint: gateway.url, maxSteps: 3 },
  });
  const recovery = await recovered.recoverFromTaskState(taskId, { revalidateCandidate: false });
  assert.equal(recovery.interrupted, true);
  await recovered.runTurn("Inspect known.txt, then try the requested follow-up.");

  const saved = recovered.getStateManager().loadTaskState(taskId);
  assert.equal(saved.currentOperation?.status, "interrupted", "recovery marks the unresolved operation interrupted, and a read must not clear it");
  assert.equal(saved.currentOperation?.outcomeUnknown, true, "recovery preserves the unknown-outcome fact");
  assert.equal(saved.currentOperation?.toolName, "write_file");
  const recoveredRoots = [world.repo, ...(recovered.getActiveWorktree() ? [recovered.getActiveWorktree()!.worktreePath] : [])];
  assert.ok(recoveredRoots.every((root) => !fs.existsSync(path.join(root, "unrelated.txt"))), "an unrelated mutation stays blocked pending reconciliation");
  const receipts = (recovered as any).lastToolReceipts as Array<{ toolName: string; success: boolean; output?: string }>;
  assert.ok(receipts.some((receipt) => receipt.toolName === "read_file" && receipt.success && receipt.output?.includes("diagnostic contents")));
  assert.equal(gateway.requests.length, 4, "the original request, read, blocked write, and terminal response are accounted for");
});
