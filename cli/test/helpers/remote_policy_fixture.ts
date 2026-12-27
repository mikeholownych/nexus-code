import type { RemoteExecutionPolicy } from "../../src/core/remote_execution_policy.js";

export function testRemotePolicy(workspaceId: string): RemoteExecutionPolicy {
  return { workspaceId, candidateId: "c".repeat(64), profileDigest: "b".repeat(64), actor: "agent",
    role: "", readOnly: false, sandbox: "d".repeat(64), tool: "run_command",
    resources: { cpu: 1, memoryBytes: 1024, storageBytes: 1024, pids: 2 },
    networkOrigins: [], artifactRead: [], artifactWrite: [], maxOutputBytes: 4096,
    maxArtifactBytes: 4096, deadlineMs: 5000 };
}
