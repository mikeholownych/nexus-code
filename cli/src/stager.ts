import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { trustedGitArgs } from "./git.js";
import { captureGitStateFingerprint, detectGitStateDrift, withGitMutationGuard, type GitStateFingerprint } from "./core/git_coordination.js";
import { randomUUID } from "node:crypto";
import pc from "picocolors";

export interface DiffHunk {
  id: string;
  header: string;
  lines: string[];
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  accepted?: boolean;
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  headers: string[];
  hunks: DiffHunk[];
}

/**
 * Parses raw unified git diff output into structured files and individual hunks.
 */
export function parseDiffHunks(diffText: string): DiffFile[] {
  const lines = diffText.split("\n");
  const files: DiffFile[] = [];
  let currentFile: DiffFile | null = null;
  let currentHunk: DiffHunk | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("diff --git ")) {
      if (currentHunk && currentFile) {
        currentFile.hunks.push(currentHunk);
        currentHunk = null;
      }
      if (currentFile) {
        files.push(currentFile);
      }

      const parts = line.slice("diff --git ".length).split(" ");
      const oldPath = parts[0]?.replace(/^a\//, "") || "";
      const newPath = parts[1]?.replace(/^b\//, "") || oldPath;

      currentFile = {
        oldPath,
        newPath,
        headers: [line],
        hunks: [],
      };
      continue;
    }

    if (currentFile && (line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("new file ") || line.startsWith("deleted file "))) {
      currentFile.headers.push(line);
      // The ---/+++ headers carry the whole path to end of line (spaces included); prefer them over the
      // space-split `diff --git` line. Quoted paths (git core.quotePath) are unquoted; /dev/null keeps the other side.
      const header = /^(---|\+\+\+) (.*?)\t?$/.exec(line);
      if (header) {
        let p = header[2];
        if (p.startsWith("\"") && p.endsWith("\"")) {
          try { p = JSON.parse(p); } catch {}
        }
        if (p !== "/dev/null") {
          if (header[1] === "---") currentFile.oldPath = p.replace(/^a\//, "");
          else currentFile.newPath = p.replace(/^b\//, "");
        }
      }
      continue;
    }

    if (line.startsWith("@@ ")) {
      if (currentHunk && currentFile) {
        currentFile.hunks.push(currentHunk);
      }

      // Parse @@ -oldStart,oldLines +newStart,newLines @@
      const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      const oldStart = match ? parseInt(match[1], 10) : 0;
      const oldLines = match && match[2] !== undefined ? parseInt(match[2], 10) : 1;
      const newStart = match && match[3] !== undefined ? parseInt(match[3], 10) : 0;
      const newLines = match && match[4] !== undefined ? parseInt(match[4], 10) : 1;

      currentHunk = {
        id: `hunk-${randomUUID().slice(0, 8)}`,
        header: line,
        lines: [],
        oldStart,
        oldLines,
        newStart,
        newLines,
      };
      continue;
    }

    if (currentHunk) {
      currentHunk.lines.push(line);
    }
  }

  if (currentHunk && currentFile) {
    currentFile.hunks.push(currentHunk);
  }
  if (currentFile) {
    files.push(currentFile);
  }

  return files;
}

/**
 * Builds a standalone patch string for a single hunk of a file.
 */
export function buildSingleHunkPatch(file: DiffFile, hunk: DiffHunk): string {
  const headers = file.headers.length > 0 ? file.headers : [
    `diff --git a/${file.oldPath} b/${file.newPath}`,
    `--- a/${file.oldPath}`,
    `+++ b/${file.newPath}`,
  ];

  return [...headers, hunk.header, ...hunk.lines].join("\n") + "\n";
}

/**
 * HunkStager provides granular control over git staging at the hunk level.
 * Allows developers to accept, reject, or preview individual diff blocks.
 */
export class HunkStager {
  private workspace: string;

  constructor(workspace: string) {
    this.workspace = path.resolve(workspace);
  }

  public getUnstagedDiff(filePath?: string): string {
    try {
      const args = ["diff"];
      if (filePath) {
        args.push("--", filePath);
      }
      return execFileSync("git", [...trustedGitArgs(this.workspace), ...args], {
        cwd: this.workspace,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return "";
    }
  }

  public getStagedDiff(): string {
    try {
      return execFileSync("git", [...trustedGitArgs(this.workspace), "diff", "--cached"], {
        cwd: this.workspace,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return "";
    }
  }

  public getParsedUnstagedDiff(filePath?: string): DiffFile[] {
    const raw = this.getUnstagedDiff(filePath);
    return parseDiffHunks(raw);
  }

  /** Captures current HEAD, branch, and Git index fingerprint for optimistic staging checks. */
  public captureState(): GitStateFingerprint {
    return captureGitStateFingerprint(this.workspace);
  }

  private checkExpectedState(expected?: GitStateFingerprint): { ok: true } | { ok: false; code: string; error: string } {
    if (!expected) return { ok: true };
    const current = captureGitStateFingerprint(this.workspace);
    const drift = detectGitStateDrift(current, {
      expectedHead: expected.headSha,
      expectedBranch: expected.branch,
      expectedIndexSha256: expected.indexSha256,
    });
    if (drift.drifted) return { ok: false, code: drift.code, error: drift.message };
    return { ok: true };
  }

  /**
   * Applies an individual hunk to the git index (staging it) under a short Git mutation guard,
   * optionally verifying that HEAD/branch/index have not drifted since preview.
   */
  public stageHunk(
    file: DiffFile,
    hunk: DiffHunk,
    options?: { expectedState?: GitStateFingerprint; locksDir?: string },
  ): { success: boolean; code?: string; error?: string } {
    const patch = buildSingleHunkPatch(file, hunk);
    try {
      return withGitMutationGuard(this.workspace, () => {
        const check = this.checkExpectedState(options?.expectedState);
        if (!check.ok) return { success: false, code: check.code, error: check.error };
        try {
          execFileSync("git", [...trustedGitArgs(this.workspace), "apply", "--cached", "--unidiff-zero", "-"], {
            cwd: this.workspace,
            input: patch,
            encoding: "utf-8",
            stdio: ["pipe", "pipe", "pipe"],
          });
          hunk.accepted = true;
          return { success: true };
        } catch {
          try {
            execFileSync("git", [...trustedGitArgs(this.workspace), "apply", "--cached", "-"], {
              cwd: this.workspace,
              input: patch,
              encoding: "utf-8",
              stdio: ["pipe", "pipe", "pipe"],
            });
            hunk.accepted = true;
            return { success: true };
          } catch (fallbackErr: any) {
            return {
              success: false,
              code: "CONFLICT_HUNK_APPLY",
              error: fallbackErr.stderr || fallbackErr.message,
            };
          }
        }
      }, { locksDir: options?.locksDir });
    } catch (err: any) {
      return { success: false, code: err?.code, error: err?.message || String(err) };
    }
  }

  /**
   * Reverts an individual hunk in the working tree (discarding changes in that block).
   * Refuses if `ownedPaths` is given and `file.newPath` is not owned, or if Git state drifted.
   */
  public discardHunk(
    file: DiffFile,
    hunk: DiffHunk,
    options?: { expectedState?: GitStateFingerprint; ownedPaths?: ReadonlySet<string>; locksDir?: string },
  ): { success: boolean; code?: string; error?: string } {
    if (options?.ownedPaths && !options.ownedPaths.has(file.newPath)) {
      return {
        success: false,
        code: "NOT_SESSION_OWNED",
        error: `Refused to discard hunk in '${file.newPath}': file is outside verified session ownership.`,
      };
    }
    const patch = buildSingleHunkPatch(file, hunk);
    try {
      return withGitMutationGuard(this.workspace, () => {
        const check = this.checkExpectedState(options?.expectedState);
        if (!check.ok) return { success: false, code: check.code, error: check.error };
        try {
          execFileSync("git", [...trustedGitArgs(this.workspace), "apply", "--reverse", "--unidiff-zero", "-"], {
            cwd: this.workspace,
            input: patch,
            encoding: "utf-8",
            stdio: ["pipe", "pipe", "pipe"],
          });
          hunk.accepted = false;
          return { success: true };
        } catch {
          try {
            execFileSync("git", [...trustedGitArgs(this.workspace), "apply", "--reverse", "-"], {
              cwd: this.workspace,
              input: patch,
              encoding: "utf-8",
              stdio: ["pipe", "pipe", "pipe"],
            });
            hunk.accepted = false;
            return { success: true };
          } catch (fallbackErr: any) {
            return {
              success: false,
              code: "CONFLICT_HUNK_DISCARD",
              error: fallbackErr.stderr || fallbackErr.message,
            };
          }
        }
      }, { locksDir: options?.locksDir });
    } catch (err: any) {
      return { success: false, code: err?.code, error: err?.message || String(err) };
    }
  }

  /**
   * Stages all pending modifications in a file (serialized via Git mutation guard).
   */
  public stageFile(filePath: string, options?: { expectedState?: GitStateFingerprint; locksDir?: string }): boolean {
    try {
      return withGitMutationGuard(this.workspace, () => {
        const check = this.checkExpectedState(options?.expectedState);
        if (!check.ok) return false;
        execFileSync("git", [...trustedGitArgs(this.workspace), "add", "--", filePath], { cwd: this.workspace });
        return true;
      }, { locksDir: options?.locksDir });
    } catch {
      return false;
    }
  }

  /**
   * Unstages all staged changes for a file or the entire repository.
   */
  public unstage(filePath?: string): boolean {
    try {
      const args = ["reset", "HEAD"];
      if (filePath) {
        args.push("--", filePath);
      }
      execFileSync("git", [...trustedGitArgs(this.workspace), ...args], { cwd: this.workspace, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Formats a summary of all unstaged and staged files.
   */
  public getStatusSummary(): { stagedCount: number; unstagedHunkCount: number; files: DiffFile[] } {
    const files = this.getParsedUnstagedDiff();
    const unstagedHunkCount = files.reduce((acc, f) => acc + f.hunks.length, 0);
    let stagedCount = 0;
    try {
      const stagedOut = execFileSync("git", [...trustedGitArgs(this.workspace), "diff", "--cached", "--name-only"], {
        cwd: this.workspace,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      stagedCount = stagedOut ? stagedOut.split("\n").filter(Boolean).length : 0;
    } catch {}

    return {
      stagedCount,
      unstagedHunkCount,
      files,
    };
  }
}
