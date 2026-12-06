/**
 * Canonical capability availability and posture policy model (F-02 / F-08).
 *
 * Single source of truth used by `AutonomousAgent.effectiveTools()`, `enable_tools`,
 * `AuthorityAdmissionEngine`, and `McpServer` (`nexus serve-mcp`) so advertised
 * tools never drift from executable, policy-authorized capabilities.
 */
import type { CanonicalCapability } from "./capabilities.js";

export type ExecutionSurface = "agent" | "serve_mcp";

export interface CapabilityPosture {
  surface: ExecutionSurface;
  readOnly: boolean;
  trusted: boolean;
  sandboxActive: boolean;
  /** True only when a live CDP browser runtime is actively configured/connected. */
  cdpAvailable: boolean;
  /** Optional role / delegated allow/deny predicates (agent surface). */
  roleAllows?: (toolName: string) => boolean;
}

export interface CapabilityAvailability {
  toolName: string;
  available: boolean;
  reason?: string;
}

/** Browser tools that require a live interactive CDP browser runtime (no simulation allowed). */
export const INTERACTIVE_BROWSER_TOOLS: ReadonlySet<string> = new Set([
  "browser_click",
  "browser_type",
  "browser_screenshot",
  "browser_console_logs",
]);

/** Language-server tools that spawn repository-controlled language servers. */
export const LSP_TOOLS: ReadonlySet<string> = new Set([
  "lsp_hover",
  "lsp_definition",
  "lsp_diagnostics",
]);

/**
 * Centralized read-only capability check (Decision #1 / F-02).
 *
 * Read-only mode denies ALL external egress, ALL workspace writes, ALL mutating capabilities
 * (except explicitly allowlisted internal bookkeeping), and ALL `exec` capabilities other than
 * `run_command` (which is further restricted to `isSafeReadOnlyCommand` at invocation time).
 */
export function isCapabilityPermittedInReadOnly(
  capability: Pick<CanonicalCapability, "id" | "modelToolName" | "effect" | "mutating">,
  readOnlyMutatingAllowlist?: ReadonlySet<string>,
): { permitted: boolean; reason?: string } {
  if (capability.effect === "egress") {
    return {
      permitted: false,
      reason: `AUTH-013: Read-only mode violation: Egress capability '${capability.id}' ('${capability.modelToolName}') is denied in read-only mode. External network access is disabled by default in read-only mode.`,
    };
  }
  if (capability.effect === "write_workspace") {
    return {
      permitted: false,
      reason: `AUTH-009: Read-only mode violation: Capability '${capability.id}' mutates candidate state and is denied in read-only mode.`,
    };
  }
  if (capability.effect === "exec") {
    if (capability.id === "proc_exec" || capability.id === "command_execution" || capability.modelToolName === "run_command") {
      return { permitted: true };
    }
    return {
      permitted: false,
      reason: `AUTH-009: Read-only mode violation: Execution capability '${capability.id}' ('${capability.modelToolName}') is denied in read-only mode.`,
    };
  }
  if (capability.mutating && !readOnlyMutatingAllowlist?.has(capability.id)) {
    return {
      permitted: false,
      reason: `AUTH-009: Read-only mode violation: Capability '${capability.id}' mutates candidate state and is denied in read-only mode.`,
    };
  }
  return { permitted: true };
}

/**
 * Evaluates whether a canonical capability is actually executable and policy-authorized
 * under the current session posture.
 */
export function evaluateCapabilityAvailability(
  capability: Pick<CanonicalCapability, "id" | "modelToolName" | "effect" | "mutating" | "category">,
  posture: CapabilityPosture,
  readOnlyMutatingAllowlist?: ReadonlySet<string>,
): CapabilityAvailability {
  const toolName = capability.modelToolName;

  if (posture.roleAllows && !posture.roleAllows(toolName)) {
    return { toolName, available: false, reason: `Tool '${toolName}' is not admitted by the active role or delegated allow-list.` };
  }

  if (posture.readOnly) {
    const ro = isCapabilityPermittedInReadOnly(capability, readOnlyMutatingAllowlist);
    if (!ro.permitted) {
      return { toolName, available: false, reason: ro.reason };
    }
  }

  if (LSP_TOOLS.has(toolName)) {
    if (posture.readOnly) {
      return { toolName, available: false, reason: `LSP tool '${toolName}' is disabled in read-only mode.` };
    }
    if (!posture.trusted) {
      return { toolName, available: false, reason: `LSP tool '${toolName}' requires a trusted workspace (run 'nexus trust .').` };
    }
    if (posture.sandboxActive) {
      return { toolName, available: false, reason: `LSP tool '${toolName}' is disabled while --sandbox is active because language servers run unsandboxed.` };
    }
  }

  if (INTERACTIVE_BROWSER_TOOLS.has(toolName) && !posture.cdpAvailable) {
    return {
      toolName,
      available: false,
      reason: `BROWSER_UNAVAILABLE: '${toolName}' requires an active Chrome DevTools Protocol (CDP) browser session; simulated browser actions are disabled.`,
    };
  }

  if (posture.surface === "serve_mcp" && capability.category === "browser") {
    return {
      toolName,
      available: false,
      reason: `Tool '${toolName}' is not exposed over nexus serve-mcp.`,
    };
  }

  return { toolName, available: true };
}
