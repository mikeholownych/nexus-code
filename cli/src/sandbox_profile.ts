/**
 * SB-1: named permission profiles. A profile is a name for a bundle of confinement settings that already exist
 * (`--sandbox`, `--sandbox-network`, `--read-only`); it selects among them and grants nothing. Nothing here decides an
 * approval, full access, verification-path protection or managed policy, and no code may read a profile to decide one.
 * No imports: config.ts uses this module, and it must stay free of import cycles and side effects.
 */

export const SANDBOX_PROFILE_NAMES = [":workspace", ":read-only", ":network"] as const;
export type SandboxProfileName = (typeof SANDBOX_PROFILE_NAMES)[number];
export type ProfileLabel = SandboxProfileName | "unconfined";
export type SandboxProfileEngine = "auto" | "bwrap" | "docker" | "seatbelt" | "none";

export class SandboxProfileError extends Error {}

const VALID_VALUES = "auto, bwrap, docker, seatbelt, none, or [auto|bwrap|docker|seatbelt]:workspace, [auto|bwrap|seatbelt]:read-only, [auto|bwrap|docker|seatbelt]:network";
const GRAMMAR = /^(auto|bwrap|docker|seatbelt)?(:workspace|:read-only|:network)?$/;

/** Select only the native enforcing backend for a platform; unsupported hosts have no implicit fallback. */
export function defaultSandboxEngineForPlatform(platform: string): "bwrap" | "seatbelt" | undefined {
  if (platform === "linux") return "bwrap";
  if (platform === "darwin") return "seatbelt";
  return undefined;
}

function shown(raw: string): string {
  // The value is echoed in an error: keep it short and printable.
  return JSON.stringify(raw.length > 40 ? `${raw.slice(0, 40)}...` : raw);
}

/**
 * `--sandbox [engine][:profile]`. Case-sensitive and exact: a value that does not match is an error, never a fallback to
 * an unconfined run. A bare `--sandbox` is `auto` with no profile; the legacy engine names set no profile.
 */
export function parseSandboxValue(raw: string | true | undefined): { engine?: SandboxProfileEngine; profile?: SandboxProfileName } {
  if (raw === undefined) return {};
  if (raw === true) return { engine: "auto" };
  if (typeof raw !== "string") throw new SandboxProfileError(`--sandbox takes ${VALID_VALUES}.`);
  if (raw === "none") return { engine: "none" };
  // The anchored grammar bounds the length; the empty string matches it and is refused here.
  const match = raw.length > 0 ? GRAMMAR.exec(raw) : null;
  if (!match) throw new SandboxProfileError(`--sandbox ${shown(raw)} is not a sandbox setting. Valid values: ${VALID_VALUES}.`);
  const engine = match[1] as "auto" | "bwrap" | "docker" | "seatbelt" | undefined;
  const profile = match[2] as SandboxProfileName | undefined;
  if (engine === "docker" && profile === ":read-only") {
    throw new SandboxProfileError("--sandbox docker:read-only is refused: Docker does not provide Nexus read-only command confinement (use :read-only, bwrap:read-only on Linux, or seatbelt:read-only on macOS).");
  }
  return { ...(engine ? { engine } : {}), ...(profile ? { profile } : {}) };
}

const SHARED_RESIDUAL = [
  "Bubblewrap uses namespaces and the Nexus seccomp filter; macOS uses Seatbelt policy, which limits files, network and signals to other processes but gives commands no namespaces of their own",
  "sandboxed commands still run as the operator's user, not a separate account",
  "MCP servers and plugins are not sandboxed",
] as const;

const WRITE_RESIDUAL = [
  "broad host reads: / is bound read-only, so /etc, /usr and every other world-readable file outside HOME can be read",
  "the writable workspace includes .git (hooks, config) and ignored trees such as node_modules, which tools run later on the host may execute",
  "toolchain directories under HOME (PATH entries and the fixed list) are readable",
  "if the default sandbox engine is unavailable, session startup is refused unless the operator explicitly passes --sandbox none",
] as const;

/** What each profile is, in terms of today's settings, and what it does not protect against. */
export const PROFILE_SPECS: Record<SandboxProfileName, { readOnly: boolean; network: boolean; summary: string; residual: readonly string[] }> = {
  ":workspace": {
    readOnly: false,
    network: false,
    summary: "--sandbox with the network off: writes only inside the workspace, HOME masked",
    residual: [...WRITE_RESIDUAL, ...SHARED_RESIDUAL],
  },
  ":read-only": {
    readOnly: true,
    network: false,
    summary: "--read-only: no writes anywhere, no network, only the workspace and the runtime visible to commands",
    residual: ["everything in the workspace is readable, including secrets kept in it", ...SHARED_RESIDUAL],
  },
  ":network": {
    readOnly: false,
    network: true,
    summary: "--sandbox --sandbox-network: as :workspace, with the network on",
    residual: ["Bubblewrap uses a host allowlist proxy; data can still be sent to allowed hosts", ...WRITE_RESIDUAL, ...SHARED_RESIDUAL],
  },
};

const UNCONFINED_RESIDUAL = ["commands run on the host as the operator's user, with the scrubbed command environment as the only limit"] as const;

/** unconfined < :network < :workspace < :read-only. A higher rank is stricter. */
export function profileRank(p: ProfileLabel): 0 | 1 | 2 | 3 {
  if (p === ":read-only") return 3;
  if (p === ":workspace") return 2;
  if (p === ":network") return 1;
  return 0;
}

export interface SandboxPosture {
  profile: ProfileLabel;
  /** True when the operator named this profile with `--sandbox [engine]:profile` and it is what is in force. */
  explicit: boolean;
  engine: SandboxProfileEngine;
  network: boolean;
  readOnly: boolean;
  /** What decided the profile: a flag, the mode, or managed policy. */
  source: string;
  residual: string[];
}

function engineOf(sandbox: boolean | string | undefined): SandboxProfileEngine {
  if (sandbox === "bwrap" || sandbox === "docker" || sandbox === "seatbelt" || sandbox === "none") return sandbox;
  return sandbox ? "auto" : "none";
}

const DERIVED_SOURCE: Record<ProfileLabel, string> = {
  ":read-only": "read-only mode",
  ":network": "--sandbox with --sandbox-network / NEXUS_SANDBOX_NETWORK",
  ":workspace": "--sandbox",
  unconfined: "default (no sandbox requested)",
};

/**
 * The profile in force, from the settings that are in force. The label is always derived from the real settings, so a
 * stricter setting from elsewhere (read-only mode) shows as itself and names what decided it. `source` is what switched
 * the sandbox on when that was not the operator's own flag (managed policy).
 */
export function describeSandboxPosture(i: { sandbox: boolean | string | undefined; readOnly: boolean; network: boolean; profile?: SandboxProfileName; source?: string }): SandboxPosture {
  const engine = engineOf(i.sandbox);
  const on = engine !== "none";
  const profile: ProfileLabel = i.readOnly ? ":read-only" : on ? (i.network ? ":network" : ":workspace") : "unconfined";
  const explicit = i.profile === profile;
  let source = DERIVED_SOURCE[profile];
  if (explicit) source = `--sandbox ${profile}`;
  else if (i.source && on && !i.readOnly) source = i.source;
  if (i.profile && !explicit) source += ` (in place of --sandbox ${i.profile})`;
  return {
    profile,
    explicit,
    // Read-only confinement is Bubblewrap only; a Docker setting is shown as it is (its commands are refused).
    engine: i.readOnly ? (engine === "docker" ? "docker" : process.platform === "darwin" ? "seatbelt" : "bwrap") : engine,
    // An unconfined command has the host's network.
    network: i.readOnly ? false : on ? i.network : true,
    readOnly: i.readOnly,
    source,
    residual: [...(profile === "unconfined" ? UNCONFINED_RESIDUAL : PROFILE_SPECS[profile].residual)],
  };
}

/**
 * The `sandbox` text of the posture line (`/status`, `session.state`, `nexus doctor`). With no explicit profile it is
 * the text those surfaces have always printed.
 */
export function sandboxPostureText(i: Parameters<typeof describeSandboxPosture>[0]): string {
  const posture = describeSandboxPosture(i);
  if (!posture.explicit) return i.sandbox ? (typeof i.sandbox === "string" ? i.sandbox : "on") : "off";
  return `${posture.profile} (${posture.engine}, network ${posture.network ? "on" : "off"}, ${posture.source})`;
}

// Bare engine words keep their old handling (` NONE `, and Seatbelt the same way): no profile expansion.
const LEGACY_ENGINE_WORD = /^\s*(auto|bwrap|docker|seatbelt|none)\s*$/i;

/**
 * Rewrites command-line options that name a profile into the flags the profile stands for, so the existing precedence
 * and managed-policy clamps run unchanged on them. Options with no profile are returned as they are (the same object).
 * `networkEnv`: whether NEXUS_SANDBOX_NETWORK asks for network in the operator environment.
 */
export function expandSandboxProfile<T extends { sandbox?: unknown; readOnly?: unknown; sandboxNetwork?: unknown }>(options: T, networkEnv: boolean): { options: T; profile?: SandboxProfileName; notices: string[] } {
  const raw = options?.sandbox;
  if (raw === undefined || raw === null || raw === false || raw === true) return { options, notices: [] };
  if (typeof raw === "string" && LEGACY_ENGINE_WORD.test(raw)) {
    const engine = raw.trim().toLowerCase() as SandboxProfileEngine;
    return engine === raw ? { options, notices: [] } : { options: { ...options, sandbox: engine }, notices: [] };
  }
  const parsed = parseSandboxValue(raw as string);
  const profile = parsed.profile;
  // Unreachable: a value with no profile is a legacy engine word, returned above. Kept so a grammar change fails closed.
  if (!profile) throw new SandboxProfileError(`--sandbox takes ${VALID_VALUES}.`);
  const spec = PROFILE_SPECS[profile];
  if (options.sandboxNetwork && !spec.network) {
    throw new SandboxProfileError(`--sandbox-network conflicts with --sandbox ${profile}: this profile has no network. Use --sandbox :network.`);
  }
  const notices = networkEnv && !spec.network ? [`NEXUS_SANDBOX_NETWORK is ignored under --sandbox ${profile}: this profile has no network (use --sandbox :network to allow it).`] : [];
  const expanded: T = spec.readOnly
    ? { ...options, sandbox: parsed.engine, readOnly: true }
    : { ...options, sandbox: parsed.engine ?? true };
  return { options: expanded, profile, notices };
}
