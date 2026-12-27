import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { withStoreLock } from "./core/content_trust.js";
import { writePrivateFile } from "./core/durable_file.js";
import { clampEnvTrust, type EffectivePolicy } from "./core/managed_policy.js";
import { ManagedPolicyError } from "./core/managed_policy_load.js";
import { emitPolicyNotice, managedPolicy, processPolicyHost } from "./core/policy_runtime.js";
import { isPathStrictlyWithin } from "./path_within.js";

/** Workspace files that configure MCP servers, and directories plugins are loaded from: used only when trusted. */
export const WORKSPACE_MCP_FILES = [".mcp.json", "mcp.json"];
export const WORKSPACE_PLUGIN_DIRS = [path.join(".nexus", "plugins"), "plugins"];

/**
 * The workspace's own MCP configuration files and plugin modules that exist but are not loaded because the workspace
 * is not trusted (or the session is read-only). Empty when there are none or the workspace is trusted.
 */
export function untrustedWorkspaceExtensions(workspace: string, readOnly = false): string[] {
  if (isWorkspaceTrusted(workspace, readOnly)) return [];
  const root = path.resolve(workspace);
  const found = WORKSPACE_MCP_FILES.map((f) => path.join(root, f)).filter((f) => fs.existsSync(f));
  for (const dir of WORKSPACE_PLUGIN_DIRS) {
    try {
      for (const name of fs.readdirSync(path.join(root, dir))) {
        if (name.endsWith(".js") || name.endsWith(".mjs")) found.push(path.join(root, dir, name));
      }
    } catch {}
  }
  return found;
}

/**
 * GV-5: whether `file` is the workspace's own: it lies under the workspace, or it resolves to something that does (a
 * link from the operator's configuration directory to a file the repository controls). Used where managed policy
 * switches the workspace's MCP servers or plugins off, so a link cannot relabel them.
 */
export function isWorkspaceFile(workspace: string, file: string): boolean {
  const inside = (root: string, candidate: string): boolean => isPathStrictlyWithin(candidate, root);
  if (inside(path.resolve(workspace), path.resolve(file))) return true;
  try {
    return inside(realWorkspace(workspace), fs.realpathSync(file));
  } catch {
    return false;
  }
}

export function getTrustStorePath(): string {
  return path.join(os.homedir(), ".config", "nexus", "trusted_workspaces.json");
}

/**
 * Check if the given workspace is explicitly trusted by the operator.
 * In --read-only mode, workspace trust never authorizes executing project plugins/MCP.
 * `NEXUS_TRUST_WORKSPACE=1` counts unless managed policy sets `workspace.disable_env_trust`; `policy` is the effective
 * policy to decide under (the process's managed policy when omitted).
 */
export function isWorkspaceTrusted(workspace: string, readOnly = false, policy?: EffectivePolicy): boolean {
  if (readOnly) return false;
  if (envTrustRequested() && envTrustCounts(policy)) return true;
  return isWorkspaceListed(workspace);
}

/** `NEXUS_TRUST_WORKSPACE=1` is set. Whether it counts is the policy's decision. */
export function envTrustRequested(): boolean {
  return process.env.NEXUS_TRUST_WORKSPACE === "1";
}

function envTrustCounts(policy: EffectivePolicy | undefined): boolean {
  let decision: ReturnType<typeof clampEnvTrust>;
  try {
    decision = clampEnvTrust(policy ?? managedPolicy(), true);
  } catch (error) {
    // A managed policy that cannot be read cannot be shown to permit the variable: it does not count.
    if (error instanceof ManagedPolicyError) return false;
    throw error;
  }
  if (decision.notice) emitPolicyNotice(`nexus: ${decision.notice}`);
  return decision.trusted;
}

/**
 * The operator's trust store lists the workspace (by its real path). The environment is not consulted. A store that
 * cannot be used lists nothing.
 */
export function isWorkspaceListed(workspace: string): boolean {
  try {
    return listTrustedWorkspaces().includes(realWorkspace(workspace));
  } catch {
    return false;
  }
}

/** The path a workspace is recorded under: its real path, or the resolved path when it does not exist. */
export function realWorkspace(workspace: string): string {
  const resolved = path.resolve(workspace);
  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
}

/**
 * The trusted workspaces (real paths), as recorded in the trust store; none when there is no store yet. Throws when the
 * store exists and cannot be used: it may still hold the operator's decisions, so it is neither shown nor replaced as
 * if it were empty.
 */
export function listTrustedWorkspaces(): string[] {
  const storePath = getTrustStorePath();
  const unusable = (why: string) => new Error(`the trusted-workspaces list ${storePath} cannot be used (${why}), so no folder in it is trusted. Fix or remove the file, then try again.`);
  let raw: unknown;
  let fd: number | undefined;
  try {
    // Opened without blocking, and only a regular file is read: a pipe here would hold up every start of Nexus.
    fd = fs.openSync(storePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    if (!fs.fstatSync(fd).isFile()) throw new Error("it is not a regular file");
    raw = JSON.parse(fs.readFileSync(fd, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw unusable(error instanceof SyntaxError ? "it is not valid JSON" : (error as Error).message);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const list = Array.isArray(raw) ? raw : (raw as { trustedPaths?: unknown } | null)?.trustedPaths;
  if (!Array.isArray(list)) throw unusable("it holds no list of trusted folders");
  return list.filter((p: unknown): p is string => typeof p === "string");
}

/**
 * Records (or removes) the operator's trust in a workspace. Returns its real path; throws when the store cannot be read
 * or written. The change is made under the store's lock, so that of several Nexus processes none undoes another's: a
 * lost withdrawal would leave a folder trusted. The project policy approval below is a read and a write of its own
 * store, made nowhere else, and is covered by the same lock.
 */
export function setWorkspaceTrusted(workspace: string, trusted: boolean): string {
  const realWs = realWorkspace(workspace);
  const storePath = getTrustStorePath();
  return withStoreLock(storePath, () => {
    const list = listTrustedWorkspaces().filter((p) => p !== realWs);
    if (trusted) list.push(realWs);
    writePrivateFile(storePath, JSON.stringify({ trustedPaths: list }, null, 2), { durable: true });
    // GV-1: trusting a workspace is the operator's decision about its project policy file as it is now. The file's
    // hash is recorded, so its relaxations apply until the file changes; a changed file needs this decision again.
    if (trusted) {
      try {
        processPolicyHost().approveProjectPolicy(realWs, new Date().toISOString());
      } catch (error) {
        emitPolicyNotice(`nexus: ${realWs} is trusted, but its project policy was not recorded as approved (${error instanceof ManagedPolicyError ? "managed policy error" : (error as Error).message}); its relaxations stay off. Fix the cause, then run \`nexus trust\` for the folder again.`);
      }
    }
    return realWs;
  }, "the trusted-workspaces list");
}
