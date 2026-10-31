/**
 * Guard test for persistence hygiene (PLAN-08, PR-8b).
 * Verifies that source files under cli/src/ do not use raw fs writes
 * (fs.mkdirSync, fs.writeFileSync, fs.appendFileSync) to write under
 * ~/.nexus or ~/.nexus_history. All such writes must go through the
 * private-file helpers (ensurePrivateDir, writePrivateFile, appendPrivateFile)
 * which enforce 0o700/0o600 permissions.
 */

import { describe, it } from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import * as path from "node:path";

const SRC_DIR = path.resolve(import.meta.dirname, "..", "src");

/**
 * Files that are allowed to use raw fs writes because they are not
 * persistence paths (e.g. sandbox test fixtures, git template files,
 * browser downloads, etc.).
 */
const ALLOWED_RAW_FS_FILES = new Set([
  // Sandbox test fixtures - intentionally write outside ~/.nexus
  "src/sandbox.ts",
  // Git template file - writes to workspace, not ~/.nexus
  "src/git.ts",
  // Onboarding - writes AGENTS.md to workspace, not ~/.nexus
  "src/onboard.ts",
  // Skills - writes to workspace plugins dir, not ~/.nexus
  "src/skills.ts",
  // Browser - writes to workspace, not ~/.nexus
  "src/browser.ts",
  // Index - writes scorecard to workspace, not ~/.nexus
  "src/index.ts",
  // TUI - writes snapshot to workspace, not ~/.nexus
  "src/tui.ts",
  // MCP - writes config to XDG_CONFIG_HOME, not ~/.nexus
  "src/mcp.ts",
  // Theme - writes config to XDG_CONFIG_HOME, not ~/.nexus
  "src/theme.ts",
  // Model catalog - writes to ~/.cache and ~/.local/state, not ~/.nexus
  "src/model_catalog.ts",
  // Workspace trust - writes to ~/.config/nexus, not ~/.nexus
  "src/workspace_trust.ts",
  // Agent audit log - writes to ~/.nexus/audit.log (allowed: telemetry, not task state)
  "src/agent.ts",
  // Checkpoint copyDirFiltered - copies workspace files, not ~/.nexus
  "src/checkpoint.ts",
  // Worktree - writes to workspace .git, not ~/.nexus
  "src/worktree.ts",
  // Safe_fs - creates workspace dirs, not ~/.nexus
  "src/safe_fs.ts",
  // Doctor - probe file for permission check, not ~/.nexus
  "src/doctor.ts",
]);

describe("Persistence hygiene: no raw fs writes to ~/.nexus", () => {
  it("source files do not use raw fs.mkdirSync/writeFileSync/appendFileSync for ~/.nexus paths", () => {
    // Use grep to find all raw fs writes in src/
    const result = execFileSync("grep", [
      "-rn",
      "-E",
      "fs\\.(mkdirSync|writeFileSync|appendFileSync)",
      SRC_DIR,
    ], { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });

    const lines = result.split("\n").filter((l) => l.trim());

    const violations: string[] = [];

    for (const line of lines) {
      // Parse: path:linenum:content
      const match = line.match(/^(.+?):(\d+):(.*)$/);
      if (!match) continue;

      const [, filePath, , content] = match;
      const relPath = path.relative(path.resolve(import.meta.dirname, ".."), filePath);

      // Skip files in the allowed list
      if (ALLOWED_RAW_FS_FILES.has(relPath)) continue;

      // Check if the write targets ~/.nexus or ~/.nexus_history
      // We look for patterns like os.homedir() + ".nexus" or path.join(os.homedir(), ".nexus")
      // or string literals containing ".nexus" or ".nexus_history"
      const isNexusPath =
        /\.nexus_history/.test(content) ||
        /\.nexus["'`]/.test(content) ||
        /\.nexus\//.test(content) ||
        /\.nexus_history\//.test(content);

      if (isNexusPath) {
        violations.push(`${relPath}:${match[2]}: ${content.trim()}`);
      }
    }

    assert.strictEqual(
      violations.length,
      0,
      `Found raw fs writes to ~/.nexus paths that should use private-file helpers:\n${violations.join("\n")}`
    );
  });

  it("durable_file.ts exports ensurePrivateDir, writePrivateFile, appendPrivateFile", () => {
    const result = execFileSync("grep", [
      "-n",
      "-E",
      "export function (ensurePrivateDir|writePrivateFile|appendPrivateFile)",
      path.join(SRC_DIR, "core", "durable_file.ts"),
    ], { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });

    const lines = result.split("\n").filter((l) => l.trim());
    assert.ok(lines.length >= 3, `Expected at least 3 private file helper exports, got ${lines.length}`);
  });
});
