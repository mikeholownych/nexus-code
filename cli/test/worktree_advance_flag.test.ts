/**
 * The operator's explicit decision to merge a task onto a moved (or unrecorded) destination is typed as
 * `/worktree merge --advance`. Only the slash and REPL commands set it; no tool the model can call does.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isLegacyWorktreeArgs } from "../src/worktrunk/command.js";
import { routeSlash } from "../src/slash/router.js";
import type { SlashHost, SlashReply } from "../src/slash/catalog.js";

function hostWith(calls: unknown[]): SlashHost {
  const agent = {
    getActiveWorktree: () => ({ taskId: "t", worktreePath: "/w", branch: "nexus/t", kind: "task" }),
    mergeActiveWorktree: (...args: unknown[]) => { calls.push(args); return { success: true, branch: "nexus/t", commitsMerged: 1 }; },
  };
  return { app: { getAgent: () => agent } } as unknown as SlashHost;
}

describe("/worktree merge --advance", () => {
  test("is a speculative-worktree form, and a plain merge never carries the decision", async () => {
    assert.equal(isLegacyWorktreeArgs("merge --advance"), true);
    assert.equal(isLegacyWorktreeArgs("merge --advance extra"), false);
    const calls: unknown[] = [];
    const host = hostWith(calls);
    const signal = new AbortController().signal;
    assert.equal(((await routeSlash(host, "worktree", "merge", signal)) as SlashReply).success, true);
    assert.equal(((await routeSlash(host, "worktree", "merge --advance", signal)) as SlashReply).success, true);
    assert.deepEqual(calls, [[], [undefined, undefined, { allowDestinationAdvance: true }]]);
  });

  test("tool input cannot set it: no tool definition or tool handler names the decision", () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
    const holders = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name) && /allowDestinationAdvance|--advance/.test(fs.readFileSync(full, "utf8"))) holders.add(path.relative(src, full));
      }
    };
    walk(src);
    // The agent method, the manager, the two operator commands and the worktree command parser; nothing under tools.
    assert.deepEqual([...holders].sort(), ["agent.ts", "repl.ts", "slash/workspace_commands.ts", "worktree.ts", "worktrunk/command.ts"]);
  });
});

describe("merge reports", () => {
  test("a retry that only finished cleanup does not claim it merged 0 commits", async () => {
    const agent = {
      getActiveWorktree: () => ({ taskId: "t", worktreePath: "/w", branch: "nexus/t", kind: "task" }),
      mergeActiveWorktree: () => ({ success: true, branch: "nexus/t", commitsMerged: 0 }),
    };
    const host = { app: { getAgent: () => agent } } as unknown as SlashHost;
    const out = (await routeSlash(host, "worktree", "merge", new AbortController().signal)) as SlashReply;
    assert.equal(out.success, true);
    assert.doesNotMatch(out.output, /Merged 0/);
    assert.match(out.output, /already merged/i);
  });

  test("a completed merge with cleanup pending says so", async () => {
    const agent = {
      getActiveWorktree: () => ({ taskId: "t", worktreePath: "/w", branch: "nexus/t", kind: "task" }),
      mergeActiveWorktree: () => ({ success: true, branch: "nexus/t", commitsMerged: 1, cleanup: { complete: false, error: "locked" }, error: "Changes were merged; removing the task checkout failed: locked." }),
    };
    const host = { app: { getAgent: () => agent } } as unknown as SlashHost;
    const out = (await routeSlash(host, "worktree", "merge", new AbortController().signal)) as SlashReply;
    assert.match(out.output, /Merged 1/);
    assert.match(out.output, /removing the task checkout failed: locked/);
  });
});
