import fs from "node:fs";
import path from "node:path";
import { git } from "../worktrunk/git.js";

export interface ExitWorktreeBinding {
  taskId: string;
  worktreePath: string;
  branch: string;
  repository: string;
}

export interface ExitWorktreeActivity {
  binding: ExitWorktreeBinding;
  activeTurn: boolean;
  queuedFollowUp: boolean;
  operationId?: string;
  /** Publishes the session's cleared binding just before removal; the returned function puts it back if the checkout stays. */
  release?: () => () => void;
}

/** Tracks only checkouts created in this process. The caller supplies current session bindings at exit. */
export class OwnedWorktreeExitSweep {
  private readonly created = new Map<string, ExitWorktreeBinding>();

  recordCreated(binding: ExitWorktreeBinding): void {
    this.created.set(binding.taskId, { ...binding });
  }

  sweep(sessions: readonly ExitWorktreeActivity[]): string[] {
    const notices: string[] = [];
    for (const session of sessions) {
      const binding = session.binding;
      const owned = this.created.get(binding.taskId);
      const matches = owned && owned.worktreePath === binding.worktreePath &&
        owned.branch === binding.branch && owned.repository === binding.repository;
      let reason: string | undefined;
      if (!matches) reason = "unowned worktree";
      else if (session.activeTurn) reason = "active turn";
      else if (session.queuedFollowUp) reason = "queued follow-up";
      else if (session.operationId) reason = `operation ${session.operationId}`;
      else {
        try {
          const checkout = fs.realpathSync(binding.worktreePath);
          const root = fs.realpathSync(git(checkout, ["rev-parse", "--show-toplevel"]).stdout.trimEnd());
          const common = (dir: string) => fs.realpathSync(git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trimEnd());
          const branch = git(checkout, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout.trimEnd();
          if (checkout !== root || common(checkout) !== common(binding.repository) || branch !== binding.branch) {
            reason = "unowned worktree";
          } else if (git(checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]).stdout) {
            reason = "uncommitted changes";
          } else {
            // Git's non-forced removal also checks for changes made since status ran.
            const restore = session.release?.();
            try {
              git(binding.repository, ["worktree", "remove", "--", checkout]);
            } catch (error) {
              restore?.();
              throw error;
            }
            this.created.delete(binding.taskId);
          }
        } catch {
          reason = "worktree could not be safely removed";
        }
      }
      if (reason) notices.push(`Left worktree ${binding.taskId}: ${reason}.`);
    }
    return notices;
  }
}
