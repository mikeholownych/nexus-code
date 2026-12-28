/**
 * Tools offered to the model only when a task needs them. Every request carries every offered tool's schema (36 built-in
 * tools were ~5.2K tokens, 88 % of a first prompt); these groups are rarely used in coding tasks. A group is offered once
 * the operator's request mentions it, the model asks for it with enable_tools, or the model calls one of its tools
 * (hidden tools still execute: dispatch resolves tools from the registry, not from the offered list). Once offered, a
 * group stays for the conversation, so the provider's prompt cache is broken at most once per group.
 *
 * Connected MCP servers become groups too, one per server, but only when their definitions together would take more than
 * MCP_DEFER_SHARE of the context window. Below that they are all offered.
 */

import type { ToolDefinition } from "../types.js";
import type { CanonicalCapability } from "./capabilities.js";

export interface ToolGroup {
  tools: readonly string[];
  /** One line for enable_tools' description. */
  summary: string;
  /** Operator text that turns the group on from the start (null: only on request). */
  trigger: RegExp | null;
}

export const TOOL_GROUPS: Readonly<Record<string, ToolGroup>> = {
  browser: {
    tools: ["browser_navigate", "browser_click", "browser_type", "browser_screenshot", "browser_console_logs"],
    summary: "drive a headless browser: open a page, click, type, screenshot, read console logs",
    trigger: /\b(browser|web ?page|screenshots?|localhost|front-?end|playwright)\b/i,
  },
  lsp: {
    tools: ["lsp_definition", "lsp_hover", "lsp_diagnostics"],
    summary: "language-server lookups: go to definition, hover types, diagnostics",
    trigger: /\b(lsp|language server|go to definition|hover|diagnostics)\b/i,
  },
  web: {
    tools: ["search_web", "fetch_web"],
    summary: "search the web and fetch a URL",
    trigger: /(https?:\/\/|\b(search the web|web search|online docs?|on the internet|look (it )?up online)\b)/i,
  },
  search: {
    tools: ["hybrid_search", "trigram_search", "cst_symbols"],
    summary: "extra code search: ranked hybrid search, trigram substring index, syntax-tree symbols (search_code and search_symbols are always available)",
    trigger: null,
  },
  knowledge: {
    tools: ["manage_knowledge"],
    summary: "the persistent project knowledge store (save and recall facts across sessions)",
    trigger: /\b(knowledge (base|store|graph)|remember (this|that)|across sessions)\b/i,
  },
};

const GROUP_OF = new Map(Object.entries(TOOL_GROUPS).flatMap(([group, g]) => g.tools.map((tool) => [tool, group] as const)));

/** The group a tool belongs to, or undefined for tools that are always offered. */
export function toolGroupOf(tool: string): string | undefined {
  return GROUP_OF.get(tool);
}

/** Groups the operator's request mentions. */
export function groupsTriggeredBy(text: string): string[] {
  return Object.entries(TOOL_GROUPS)
    .filter(([, g]) => g.trigger?.test(text))
    .map(([name]) => name);
}

/** Share of the context window all MCP tool definitions may take before servers are offered on demand. */
export const MCP_DEFER_SHARE = 0.1;

/** The group of an MCP server's tools. A colon keeps it apart from the built-in group names. */
export const mcpGroupName = (server: string): string => `mcp:${server}`;

/** Whether these MCP definitions are too large to send with every request (about four characters to a token). */
export function mcpToolsNeedGroups(definitions: readonly ToolDefinition[], contextLimit: number): boolean {
  if (!definitions.length) return false;
  return JSON.stringify(definitions).length / 4 > contextLimit * MCP_DEFER_SHARE;
}

/** MCP servers the operator's request names, as groups. */
export function mcpGroupsTriggeredBy(text: string, servers: Iterable<string>): string[] {
  const lower = text.toLowerCase();
  return [...servers].filter((server) => {
    const name = server.toLowerCase();
    for (let at = lower.indexOf(name); name && at >= 0; at = lower.indexOf(name, at + 1)) {
      const inWord = (index: number): boolean => /[\p{L}\p{N}_]/u.test(lower[index] ?? "");
      if (!inWord(at - 1) && !inWord(at + name.length)) return true;
    }
    return false;
  }).map(mcpGroupName);
}

/**
 * The enable_tools definition offered to the model. `mcp`: each MCP group not offered yet, with its tools' own names; the
 * names are what lets the model see that a hidden tool fits the task.
 */
export function enableToolsDefinition(mcp: ReadonlyMap<string, readonly string[]> = new Map()): ToolDefinition {
  const groups = [
    ...Object.entries(TOOL_GROUPS).map(([name, g]) => `${name} — ${g.summary}`),
    ...[...mcp].map(([name, tools]) => `${name} — MCP server tools: ${tools.join(", ")}`),
  ];
  return {
    type: "function",
    function: {
      name: "enable_tools",
      description: `Make more tools available from your next step. Groups: ${groups.join("; ")}.`,
      parameters: {
        type: "object",
        properties: {
          groups: { type: "array", items: { type: "string", enum: [...Object.keys(TOOL_GROUPS), ...mcp.keys()] }, description: "Groups to enable" },
        },
        required: ["groups"],
      },
    },
  };
}

export const ENABLE_TOOLS_CAPABILITY: CanonicalCapability = {
  id: "orchestrate_enable_tools",
  modelToolName: "enable_tools",
  category: "orchestration",
  mutating: false,
  effect: "internal",
  sideEffectContract: "Offer more tools to the model for the rest of the conversation (no workspace change)",
  backend: "ts_native",
  // What a call is validated against. It lists no group names: MCP groups come and go with their servers, and the
  // handler refuses an unknown name with the ones that exist.
  toolDefinition: {
    type: "function",
    function: {
      name: "enable_tools",
      description: "Make more tools available from your next step.",
      parameters: {
        type: "object",
        properties: { groups: { type: "array", items: { type: "string" }, description: "Groups to enable" } },
        required: ["groups"],
      },
    },
  },
} as CanonicalCapability;
