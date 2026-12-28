import { argsFingerprint } from "./operation_identity.js";
import type { ExecutionResources } from "./remote_execution_discovery.js";

/** Trusted operator policy snapshot. Never construct this from model arguments. */
export interface RemoteExecutionPolicy {
  workspaceId: string;
  candidateId: string;
  profileDigest: string;
  actor: "agent" | "subagent";
  role: string;
  readOnly: boolean;
  sandbox: string;
  tool: "run_command" | "run_tests";
  resources: ExecutionResources;
  networkOrigins: string[];
  artifactRead: string[];
  artifactWrite: string[];
  maxOutputBytes: number;
  maxArtifactBytes: number;
  deadlineMs: number;
}

const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const identifier = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/.test(value);
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;

/** Local binding only. This encoding is not the EC-1 canonical encoding. */
export function remotePolicyDigest(p: RemoteExecutionPolicy): string {
  const keys = ["workspaceId", "candidateId", "profileDigest", "actor", "role", "readOnly", "sandbox", "tool",
    "resources", "networkOrigins", "artifactRead", "artifactWrite", "maxOutputBytes", "maxArtifactBytes", "deadlineMs"];
  if (!p || Object.keys(p).length !== keys.length || !keys.every(k => Object.hasOwn(p, k)) ||
      !identifier(p.workspaceId) || !digest(p.candidateId) || !digest(p.profileDigest) ||
      !["agent", "subagent"].includes(p.actor) || typeof p.role !== "string" || p.role.length > 100 ||
      typeof p.readOnly !== "boolean" || !digest(p.sandbox) ||
      !["run_command", "run_tests"].includes(p.tool) || !p.resources ||
      Object.keys(p.resources).length !== 4 ||
      ![p.resources.cpu, p.resources.memoryBytes, p.resources.storageBytes, p.resources.pids].every(positive) ||
      !positive(p.maxOutputBytes) || !positive(p.maxArtifactBytes) || !positive(p.deadlineMs) ||
      p.maxOutputBytes > 64 * 1024 * 1024 || p.maxArtifactBytes > 64 * 1024 * 1024) throw new Error("Invalid remote policy");
  for (const list of [p.networkOrigins, p.artifactRead, p.artifactWrite]) {
    if (!Array.isArray(list) || list.length > 256 || new Set(list).size !== list.length) throw new Error("Invalid remote policy");
  }
  if (!p.artifactRead.every(identifier) || !p.artifactWrite.every(identifier) ||
      !p.networkOrigins.every(origin => {
        try { const u = new URL(origin); return u.protocol === "https:" && u.origin === origin && !u.username && !u.password; }
        catch { return false; }
      })) throw new Error("Invalid remote policy");
  return argsFingerprint("nexus.remote.effective-policy.v1", {
    ...p, networkOrigins: [...p.networkOrigins].sort(), artifactRead: [...p.artifactRead].sort(),
    artifactWrite: [...p.artifactWrite].sort(),
  });
}
