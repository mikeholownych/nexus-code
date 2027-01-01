import { MAX_POINTER_BYTES, parseGitfilePointer, readSmallFile } from "./core/checkout_trust.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { buildCommandEnvironment } from "./command_env.js";
import { operatorSetting } from "./client.js";
import { sandboxNetworkFlagSet, sandboxNetworkProfileValue, setSandboxNetworkFlag } from "./sandbox_network.js";
import type { HarnessConfig } from "./types.js";
import type { SandboxProfileName } from "./sandbox_profile.js";
import { recordBubblewrapProbeError, sandboxHelp, sandboxRefusalText } from "./sandbox_guidance.js";
import { gitSettingsIdentity, gitSettingsLock, type GitSettingsLockOptions } from "./core/git_settings_lock.js";
import { createSeccompFilterFd, type SeccompArchitecture } from "./seccomp.js";
import { fileURLToPath } from "node:url";

export type SandboxMode = "auto" | "bwrap" | "docker" | "seatbelt" | "none";

export interface SandboxOptions {
  mode?: SandboxMode;
  readOnlyHost?: boolean;
  /** Open workspace directory inherited by Bubblewrap as child fd 3. */
  workspaceFd?: number;
  network?: boolean;
  shell?: string;
  customBwrapArgs?: string[];
  /** Directories to hide from the command in addition to those registered with `hideDirectoryFromSandbox`. */
  hideDirectories?: readonly string[];
  /** Exact executable or data files a sandboxed command must read outside its workspace. */
  readOnlyPaths?: readonly string[];
  /** Exact directory trees a sandboxed verifier must read without writing, such as linked dependencies. */
  readOnlyDirectories?: readonly string[];
  /** Hold the whole Git directory read-only, not only its settings: for a read-only session, which must not add files to it. */
  readOnlyGitDirectory?: boolean;
}

/** Internal command-construction seams for tests; production callers use the trusted host resolver. */
export interface SandboxCommandDependencies {
  resolveTrustedSystemTool?: (name: string) => string | undefined;
  dockerAvailable?: () => boolean;
  bwrapSandboxAvailable?: () => boolean;
  dockerSandboxAvailable?: () => boolean;
  seatbeltAvailable?: () => boolean;
  createSeatbeltTempDirectory?: () => string;
  createSeccompFilter?: (architecture: SeccompArchitecture) => { fd: number; size: number; close(): void };
}

const hiddenDirectories = new Set<string>();

/**
 * Hides `dir` (resolved through symlinks) from every Bubblewrap command and worker this process builds from now on.
 * The sidecar's control socket directory is registered here: its descriptor holds the attach token, so no sandboxed
 * command may read it, wherever `XDG_RUNTIME_DIR` points. Docker masks it too when it lies inside the workspace mount.
 */
export function hideDirectoryFromSandbox(dir: string): void {
  hiddenDirectories.add(fs.realpathSync(dir));
}

/** What the sandbox does about the state root for one workspace: refuse, or mask `root` and pin the `pins` above it. */
interface StateRootPlan {
  /** Why no sandboxed command may be built; the command is refused rather than run with the root exposed. */
  refusal?: string;
  /** The real state root, created 0700 when absent, to be masked with a tmpfs. */
  root?: string;
  /** Directories between the workspace and the root, to bind onto themselves: a mount point cannot be renamed or removed. */
  pins: string[];
}

/**
 * The state root (`NEXUS_STATE_DIR`, else `~/.nexus`) is masked whole, not just `tasks/`, and created owner-only when
 * absent, so a sandboxed command can neither read it, nor be the one to create it on the host. A tmpfs mount point
 * cannot be renamed, but a directory above it inside the writable workspace could, so those ancestors are pinned too.
 * Refused outright: a state path that reaches the root through a symlink inside the workspace (the link itself could be
 * renamed or replaced), and a workspace that is the root or inside its tasks directory.
 */
function stateRootPlan(absWorkspace: string): StateRootPlan {
  const configured = path.resolve(process.env.NEXUS_STATE_DIR || path.join(os.homedir(), ".nexus"));
  let workspaceReal = absWorkspace;
  try { workspaceReal = fs.realpathSync(absWorkspace); } catch { /* absent: lexical */ }
  const parts = configured.split(path.sep).filter(Boolean);
  for (let i = 1; i <= parts.length; i++) {
    const prefix = path.sep + parts.slice(0, i).join(path.sep);
    if (prefix === absWorkspace || !isPathWithin(prefix, absWorkspace)) continue;
    try {
      if (fs.lstatSync(prefix).isSymbolicLink()) {
        return { pins: [], refusal: `The state directory is reached through a symlink inside the workspace (${prefix}); a sandboxed command could rename or replace it. Set NEXUS_STATE_DIR to its real path.` };
      }
    } catch { /* absent: created below */ }
  }
  let root: string;
  try {
    fs.mkdirSync(configured, { recursive: true, mode: 0o700 });
    root = fs.realpathSync(configured);
  } catch (error: any) {
    const reason = String(error?.message ?? error).replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 240);
    return { pins: [], refusal: `The Nexus state directory (${configured}) could not be created or resolved for sandbox protection: ${reason}. Fix the path or permissions before running a sandboxed command.` };
  }
  const inside = (dir: string) => isPathWithin(workspaceReal, dir) || isPathWithin(absWorkspace, dir);
  if (inside(root) && (workspaceReal === root || inside(path.join(root, "tasks")))) {
    return { pins: [], refusal: `The workspace (${absWorkspace}) is the Nexus state directory (${root}) or inside its tasks directory, which hold goal state and which the sandbox must hide. Start Nexus outside the state directory, or point NEXUS_STATE_DIR elsewhere.` };
  }
  // A workspace elsewhere below the root (a worktree under <repo>/.nexus/worktrees, or any workspace inside an external
  // NEXUS_STATE_DIR) cannot have the root masked, because the mask would hide the workspace. Mask what holds goal
  // state, `<root>/tasks`, instead: a tmpfs mount point cannot be read through, written or renamed. The root's other
  // contents that lie outside the workspace are read-only to the sandbox (write profile) or absent (read-only profile).
  if (inside(root)) {
    try {
      const tasks = path.join(root, "tasks");
      fs.mkdirSync(tasks, { recursive: true, mode: 0o700 });
      return { pins: [], root: fs.realpathSync(tasks) };
    } catch (error: any) {
      const reason = String(error?.message ?? error).replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 240);
      return { pins: [], refusal: `The Nexus tasks directory under ${root} could not be created for sandbox protection: ${reason}.` };
    }
  }
  const pins: string[] = [];
  if (isPathWithin(root, workspaceReal)) {
    for (let dir = path.dirname(root); dir !== workspaceReal && isPathWithin(dir, workspaceReal); dir = path.dirname(dir)) pins.unshift(dir);
  }
  return { root, pins };
}

const refuseStateRoot = (cmd: string, reason: string): SandboxedCommandResult => ({
  command: cmd,
  sandboxed: false,
  engine: "none",
  warning: reason,
  denial: { kind: "denied", category: "policy", reason },
});

/** The masks for one bwrap command: those registered and those passed, each resolved. One that no longer exists hides nothing, and bwrap cannot mount over it. */
function directoriesToHide(root: string | undefined, extra: readonly string[] = []): string[] {
  const resolved = new Set<string>();
  for (const dir of [...hiddenDirectories, root, ...extra]) {
    if (dir === undefined) continue;
    try { resolved.add(fs.realpathSync(dir)); } catch { /* gone */ }
  }
  return [...resolved];
}

/** Structured reason a sandbox refused to confine a command. Evidence only; never an approval or verdict. */
export interface SandboxDenialReason {
  kind: "denied" | "unavailable" | "violation";
  category: "filesystem" | "network" | "engine" | "policy";
  reason: string;
}

export interface SandboxedCommandResult {
  command: string;
  argv?: string[];
  sandboxed: boolean;
  engine: "bwrap" | "docker" | "seatbelt" | "none";
  warning?: string;
  /** Set when sandboxed is false because confinement was refused or unavailable. */
  denial?: SandboxDenialReason;
  /** Host-side cleanup for resources that cannot rely on a shell trap after SIGKILL. */
  cleanup?: () => void;
  /** Private host directory backing a Seatbelt launch; supervisors that outlive their caller must remove it on exit. */
  cleanupPath?: string;
  /** Open filter descriptor to map to the descriptor named by Bubblewrap's --seccomp argument. */
  seccompFd?: number;
  /** Closes only the seccomp descriptor once a child has inherited it; `cleanup` also removes `networkProxyDirectory`. */
  releaseSeccompFd?: () => void;
  /** Host directory holding the Bubblewrap proxy socket; a launcher that outlives its caller must remove it after the command exits. */
  networkProxyDirectory?: string;
  /** Operator proxy settings needed only by the host-side bridge; never inherited by sandboxed commands. */
  hostProxyEnvironment?: Record<string, string>;
}

/**
 * Write-mode `--sandbox` masks $HOME with an empty tmpfs and binds back, read-only, only the toolchain directories a
 * build needs. Credential locations are never bound, whatever the PATH or the operator's list says.
 */
const HOME_TOOLCHAIN_DEFAULTS = [
  ".cargo", ".rustup", ".nvm", ".local/bin", ".npm", ".cache/pip", "go/pkg",
];
/** Under HOME. A candidate that is one of these, inside one, or the parent of one is refused. */
const HOME_DENIED = [
  ".ssh", ".gnupg", ".aws", ".config/nexus", ".config/gh", ".netrc", ".docker", ".kube", ".azure", ".npmrc",
  ".pypirc", ".gitconfig", ".git-credentials", ".config/gcloud", ".config/google-chrome", ".config/chromium",
  ".config/BraveSoftware", ".config/microsoft-edge", ".mozilla", ".config/mozilla",
  ".config", ".local/share", ".local", ".cache",
];
const HOME_DENIED_FILES = new Set([".netrc", ".npmrc", ".pypirc", ".gitconfig", ".git-credentials"]);
/** Allowed roots may contain these files (cargo keeps its registry token in ~/.cargo); they are masked. */
const HOME_MASKED_FILES = [".cargo/credentials", ".cargo/credentials.toml"];
/** Broad directories: refused as a whole (or as a parent), while a specific safe child such as ~/.cache/pip is allowed. */
const BROAD_DENIED = new Set([".config", ".local/share", ".local", ".cache"]);
export const SANDBOX_HOME_READONLY_SETTING = "NEXUS_SANDBOX_HOME_READONLY";
export const SANDBOX_NETWORK_SETTING = "NEXUS_SANDBOX_NETWORK";

/**
 * The Docker sandbox image. The pin lives here and nowhere else: a floating tag (`alpine:latest`) lets whoever controls
 * the registry change what runs the agent's commands. This is the multi-arch index digest of alpine 3.23, resolved
 * from the registry (`docker buildx imagetools inspect alpine:3.23`) on 2026-11-15. Refresh it deliberately, never to
 * a tag. The operator may substitute their own image with NEXUS_SANDBOX_DOCKER_IMAGE (operator environment or
 * config.env, never a project .env); it must also be pinned by digest or no container is started.
 */
export const DOCKER_SANDBOX_IMAGE = "alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2";
export const DOCKER_SANDBOX_IMAGE_SETTING = "NEXUS_SANDBOX_DOCKER_IMAGE";
const PINNED_IMAGE = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
const DOCKER_PIDS_LIMIT = "512";

/** The image to run, or undefined when the operator's override is not digest-pinned (fail closed). */
export function dockerSandboxImage(): string | undefined {
  const configured = operatorSetting(DOCKER_SANDBOX_IMAGE_SETTING)?.trim();
  if (!configured) return DOCKER_SANDBOX_IMAGE;
  return PINNED_IMAGE.test(configured) ? configured : undefined;
}

export interface SandboxHomeMount {
  path: string;
  source: "default" | "PATH" | "operator";
}
export interface SandboxHomeMounts {
  home: string;
  mounts: SandboxHomeMount[];
  masked: string[];
  refused: Array<{ path: string; reason: string }>;
}

function deniedReason(candidate: string, home: string, stateRoots: readonly string[] = []): string | undefined {
  if (stateRoots.some((root) => isPathWithin(candidate, root) || isPathWithin(root, candidate))) return "overlaps the Nexus state directory";
  for (const entry of HOME_DENIED) {
    const denied = path.join(home, entry);
    if (BROAD_DENIED.has(entry)) {
      // A broad directory is refused only as a whole (or a parent); its safe children are allowed.
      if (candidate === denied || isPathWithin(denied, candidate)) return `covers ${entry}`;
      continue;
    }
    if (isPathWithin(candidate, denied)) return `inside ${entry}`;
    if (isPathWithin(denied, candidate)) return `contains ${entry}`;
  }
  return undefined;
}

/** The directories under HOME a write-mode sandbox binds back read-only. Pure function of HOME, PATH and the operator setting. */
export function sandboxHomeMounts(env: NodeJS.ProcessEnv = process.env): SandboxHomeMounts {
  const home = path.resolve(env.HOME || os.homedir());
  const stateRoots = new Set([path.resolve(env.NEXUS_STATE_DIR || path.join(home, ".nexus"))]);
  for (const configured of [...stateRoots]) {
    try { stateRoots.add(fs.realpathSync(configured)); } catch { /* absent: retain lexical path */ }
  }
  const result: SandboxHomeMounts = { home, mounts: [], masked: [], refused: [] };
  if (home === "/") return result;
  const seen = new Set<string>();
  const consider = (raw: string, source: SandboxHomeMount["source"]): void => {
    const candidate = path.resolve(raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw);
    if (!isPathWithin(candidate, home) || candidate === home || seen.has(candidate)) return;
    seen.add(candidate);
    const refusal = deniedReason(candidate, home, [...stateRoots]);
    if (refusal) {
      if (source !== "default") result.refused.push({ path: candidate, reason: refusal });
      return;
    }
    let real: string;
    try {
      real = fs.realpathSync(candidate);
      if (!fs.statSync(real).isDirectory()) return;
    } catch {
      return;
    }
    // A symlink must not lead into a credential directory.
    const realHome = (() => { try { return fs.realpathSync(home); } catch { return home; } })();
    if (isPathWithin(real, realHome)) {
      const viaLink = deniedReason(real, realHome, [...stateRoots]);
      if (viaLink) {
        result.refused.push({ path: candidate, reason: `resolves to a path ${viaLink}` });
        return;
      }
    }
    result.mounts.push({ path: candidate, source });
  };
  for (const entry of HOME_TOOLCHAIN_DEFAULTS) consider(path.join(home, entry), "default");
  for (const dir of (env.PATH || "").split(path.delimiter).filter(Boolean)) {
    const resolved = path.resolve(dir);
    if (!isPathWithin(resolved, home)) continue;
    // `<prefix>/bin` needs its prefix for lib/ (npm, node_modules); prefix must itself be a safe directory.
    const prefix = path.basename(resolved) === "bin" ? path.dirname(resolved) : resolved;
    if (prefix !== resolved && prefix !== home && !deniedReason(prefix, home, [...stateRoots])) consider(prefix, "PATH");
    else consider(resolved, "PATH");
  }
  for (const raw of (operatorSetting(SANDBOX_HOME_READONLY_SETTING) ?? "").split(",").map((v) => v.trim()).filter(Boolean)) {
    consider(raw, "operator");
  }
  // Drop mounts nested inside another mount (the outer one already provides them).
  result.mounts = result.mounts.filter((m) => !result.mounts.some((o) => o !== m && o.path !== m.path && isPathWithin(m.path, o.path)));
  for (const rel of HOME_MASKED_FILES) {
    const file = path.join(home, rel);
    if (result.mounts.some((m) => isPathWithin(file, m.path)) && fs.existsSync(file)) result.masked.push(file);
  }
  return result;
}

export interface SandboxWorkspaceOverlays {
  dirs: string[];
  files: string[];
}

function sandboxHomePaths(env: NodeJS.ProcessEnv): string[] {
  const home = path.resolve(env.HOME || os.homedir());
  const paths = new Set([home]);
  try { paths.add(fs.realpathSync(home)); } catch { /* the lexical home still protects paths planned before creation */ }
  return [...paths];
}

/**
 * The writable workspace bind is applied on top of the masked HOME, so when the workspace is HOME, sits above it, or
 * contains a credential directory, it would bring that directory back. These are the existing credential paths
 * (the specific HOME_DENIED entries and the masked files) that lie inside the workspace: a directory gets an empty
 * tmpfs and a file /dev/null mounted over it, after the workspace bind. Pure function of HOME, the workspace and the
 * file system.
 */
export function sandboxWorkspaceOverlays(workspace: string, env: NodeJS.ProcessEnv = process.env): SandboxWorkspaceOverlays {
  const homes = sandboxHomePaths(env);
  const root = path.resolve(workspace);
  let physicalRoot = root;
  try { physicalRoot = fs.realpathSync(root); } catch { /* workspaces can be created after the sandbox plan */ }
  const out: SandboxWorkspaceOverlays = { dirs: [], files: [] };
  const directories = [...HOME_DENIED.filter((entry) => !HOME_DENIED_FILES.has(entry) && !BROAD_DENIED.has(entry)), ".config"];
  const files = [...HOME_DENIED_FILES, ...HOME_MASKED_FILES];
  for (const [entries, defaultKind] of [[directories, "dirs"], [files, "files"]] as const) for (const entry of entries) for (const home of homes) {
    const candidate = path.join(home, entry);
    if (!isPathWithin(candidate, physicalRoot)) continue;
    // A symlink is overlaid at its target when that lies inside the workspace; the link then reads the overlay.
    let target = candidate;
    let exists = true;
    try {
      if (fs.lstatSync(candidate).isSymbolicLink()) target = fs.realpathSync(candidate);
    } catch (error: unknown) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") continue;
      // Missing files have no host credential to expose and a placeholder bind can break tools that inspect HOME.
      // Missing protected directories must still be masked so the sandbox cannot create a host-side key or profile.
      if (defaultKind === "files") continue;
      exists = false;
    }
    if (!isPathWithin(target, physicalRoot)) continue;
    // Mount destinations are names in the sandbox namespace. A symlinked workspace
    // is bound at its lexical alias, so project physical HOME paths back onto it.
    const visibleTarget = path.resolve(root, path.relative(physicalRoot, target));
    let list: string[] | undefined = defaultKind === "dirs" ? out.dirs : out.files;
    try {
      if (exists) {
        const stat = fs.statSync(target);
        list = stat.isDirectory() ? out.dirs : stat.isFile() ? out.files : undefined;
      }
      if (list && !list.includes(visibleTarget)) list.push(visibleTarget);
    } catch (error: unknown) {
      // If a protected path vanished, still overlay its lexical mount point: the workspace bind could otherwise let
      // the sandbox create a receipt key or credential there after this check. Dangling symlinks remain refused.
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") continue;
      const missing = defaultKind === "dirs" ? out.dirs : out.files;
      if (!missing.includes(visibleTarget)) missing.push(visibleTarget);
    }
  }
  return out;
}

export { setSandboxNetworkFlag };
/** Whether write-mode sandboxed commands may use the network: only on an explicit operator opt-in. */
export function sandboxNetworkEnabled(): boolean {
  const profile = sandboxNetworkProfileValue();
  if (profile !== undefined) return profile;
  if (sandboxNetworkFlagSet()) return true;
  return /^(1|true|yes|on)$/i.test((operatorSetting(SANDBOX_NETWORK_SETTING) ?? "").trim());
}

/** Project the resolved config into the shared posture input used by status and doctor surfaces. */
export function sandboxPostureInputFromConfig(
  config?: Pick<HarnessConfig, "sandbox" | "approvalMode" | "sandboxProfile">,
  options: { sandboxFallback?: boolean | string; readOnly?: boolean; source?: string } = {},
): { sandbox: boolean | string | undefined; readOnly: boolean; network: boolean; profile?: SandboxProfileName; source?: string } {
  return {
    sandbox: config ? config.sandbox : options.sandboxFallback,
    readOnly: Boolean(config?.approvalMode === "read-only" || options.readOnly),
    network: sandboxNetworkEnabled(),
    ...(config?.sandboxProfile ? { profile: config.sandboxProfile } : {}),
    ...(options.source ? { source: options.source } : {}),
  };
}

const NETWORK_COMMAND = /(^|[\s;&|(`])(curl|wget|nc|ncat|ssh|scp|sftp|rsync|ftp|telnet|ping|dig|nslookup|git\s+(clone|fetch|pull|push|ls-remote|submodule)|npm\s+(install|i|ci|publish|view|update)|npx|pnpm\s+(install|add|i)|yarn(\s+(install|add))?|pip3?\s+(install|download)|uv\s+(pip|sync|add)|cargo\s+(install|fetch|publish|update)|go\s+(get|mod\s+download)|apt(-get)?\s+(install|update)|docker\s+(pull|push))(\s|$)/;

/** Approval-prompt text about the network for a sandboxed run_command, or undefined when there is nothing to say. */
export function sandboxNetworkNotice(command: string, sandboxed: boolean): string | undefined {
  if (!sandboxed) return undefined;
  if (sandboxNetworkEnabled()) return "this command runs in the sandbox WITH network access (--sandbox-network / NEXUS_SANDBOX_NETWORK).";
  if (NETWORK_COMMAND.test(command)) {
    return "this command looks like it needs the network, but the sandbox has no network by default; it will fail unless the operator restarts with --sandbox-network.";
  }
  return undefined;
}

export function quoteForShell(arg: string): string {
  if (/^[a-zA-Z0-9_\.\-\/=]+$/.test(arg)) {
    return arg;
  }
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

/**
 * Check if bubblewrap (bwrap) sandbox utility is installed
 */
export function isBwrapAvailable(): boolean {
  const bwrap = trustedSystemTool("bwrap");
  if (!bwrap) return false;
  try {
    execFileSync(bwrap, ["--version"], { stdio: ["ignore", "ignore", "ignore"], timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if docker daemon is available
 */
export function isDockerAvailable(): boolean {
  const docker = trustedSystemTool("docker");
  if (!docker) return false;
  try {
    execFileSync(docker, ["--version"], { stdio: ["ignore", "ignore", "ignore"], timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

const SEATBELT_EXECUTABLE = "/usr/bin/sandbox-exec";

/** The Git directory of a linked worktree and of its repository, found without running Git or trusting its configuration. */
export function linkedWorktreeMetadata(workspace: string): { common: string; gitDir: string } | undefined {
  try {
    const root = fs.realpathSync(workspace);
    const marker = path.join(root, ".git");
    const contents = readSmallFile(marker, MAX_POINTER_BYTES);
    const target = contents === undefined ? undefined : parseGitfilePointer(contents);
    if (target === undefined) return undefined;
    const gitDir = fs.realpathSync(path.resolve(root, target));
    const common = fs.realpathSync(path.resolve(gitDir, "../.."));
    if (path.basename(common) !== ".git" || path.dirname(gitDir) !== path.join(common, "worktrees")) return undefined;
    if (readSmallFile(path.join(gitDir, "commondir"), MAX_POINTER_BYTES)?.trim() !== "../..") return undefined;
    const backlink = readSmallFile(path.join(gitDir, "gitdir"), MAX_POINTER_BYTES)?.trim();
    if (!backlink || fs.realpathSync(path.resolve(gitDir, backlink)) !== marker) return undefined;
    return { common, gitDir };
  } catch { return undefined; } // not a linked worktree Git could use either
}

const MAX_LINKED_CONFIG_BYTES = 64 * 1024;

/** The value for the configuration that a command sees, or undefined when Git does not give the extension such a value. */
type ExtensionValue = (value: string) => string | undefined;
const gitBoolean: ExtensionValue = (value) => {
  if (/^(?:true|yes|on)$/i.test(value)) return "true";
  if (/^(?:false|no|off|)$/i.test(value)) return "false";
  // Git reads a C integer: hexadecimal after 0x, octal after 0, in 32 bits with its unit.
  const [, sign, digits, unit] = /^\s*([+-]?)(0x[\da-f]+|0[0-7]*|[1-9]\d*)([kmg]?)$/i.exec(value) ?? [];
  if (digits === undefined) return undefined;
  const number = /^0[0-7]/.test(digits) ? parseInt(digits, 8) : Number(digits);
  const limit = sign === "-" ? 2 ** 31 : 2 ** 31 - 1;
  return number * 1024 ** " kmg".indexOf(unit.toLowerCase() || " ") <= limit ? String(number !== 0) : undefined;
};
const oneOf = (allowed: RegExp): ExtensionValue => (value) => (allowed.test(value) ? value : undefined);
const gitObjectFormat = oneOf(/^sha(?:1|256)$/);
/**
 * The repository extensions Git defines, with the values each can have. Another name or value could hold anything, so it
 * is not shown to a command. `partialclone` names a remote; Git needs to know that there is one, and not its name.
 */
const GIT_EXTENSIONS: ReadonlyMap<string, ExtensionValue> = new Map([
  ["noop", gitBoolean], ["noop-v1", gitBoolean], ["partialclone", () => "hidden-by-nexus"], ["preciousobjects", gitBoolean],
  ["worktreeconfig", gitBoolean], ["objectformat", gitObjectFormat], ["compatobjectformat", gitObjectFormat],
  ["refstorage", oneOf(/^(?:files|reftable)$/)], ["relativeworktrees", gitBoolean], ["submodulepathconfig", gitBoolean],
]);

/**
 * What Git itself keeps in a Git directory and does not count as settings: its state, which changes all the time, and the
 * history. Anything else there can be a file that the configuration includes, or another tool's, and is hidden.
 */
const GIT_STATE = /^(?:[A-Z]+(?:_[A-Z]+)*|(?:index|HEAD|packed-refs|shallow)(?:\.lock)?|sharedindex\..+|gc\.(?:pid|log)(?:\.lock)?|commondir|gitdir|locked|description|objects|refs|reftable|logs|info|worktrees|rebase-merge|rebase-apply|sequencer)$/;
const GIT_INFO = /^(?:exclude|attributes|sparse-checkout|grafts|refs)(?:\.lock)?$/;
const MAX_HIDDEN_GIT_ENTRIES = 500;
const MAX_INCLUDED_CONFIGS = 50;

/** The entries of a linked worktree's Git directory that a command must not see, or undefined when they cannot be told. */
function hiddenLinkedGitEntries({ common, gitDir }: { common: string; gitDir: string }): { files: string[]; directories: string[] } | undefined {
  const files: string[] = [];
  const directories: string[] = [];
  const config = path.join(common, "config");
  const registered = fs.readdirSync(path.join(common, "worktrees")).map((name) => path.join(common, "worktrees", name));
  for (const dir of [common, ...registered]) {
    for (const [place, known] of [[dir, GIT_STATE], [path.join(dir, "info"), GIT_INFO]] as const) {
      if (place !== dir && !fs.lstatSync(place, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const entry of fs.readdirSync(place, { withFileTypes: true })) {
        const file = path.join(place, entry.name);
        // This worktree's own submodules are part of the workspace.
        if (known.test(entry.name) || file === config || file === path.join(gitDir, "modules")) continue;
        if (entry.isDirectory()) directories.push(file);
        else if (!entry.isSymbolicLink()) files.push(file);
        // What another link leads to is hidden or shown where it lies.
        else if (entry.name === "config.worktree" || entry.name === "modules") return undefined;
      }
    }
  }
  return files.length + directories.length > MAX_HIDDEN_GIT_ENTRIES ? undefined : { files, directories };
}

/**
 * Names what a sandbox for `workspace` was built from (gitSettingsIdentity). Under Bubblewrap a linked worktree's
 * repository belongs to it: when Git on the host replaces a hidden file, a running sandbox no longer hides it.
 */
export function sandboxGitIdentity(workspace: string, options: GitSettingsLockOptions = {}): string {
  const own = gitSettingsIdentity(workspace, options);
  const linked = process.platform === "linux" ? linkedWorktreeMetadata(workspace) : undefined;
  if (!linked) return own;
  try {
    const hidden = hiddenLinkedGitEntries(linked);
    const git = trustedSystemTool("git");
    const config = path.join(linked.common, "config");
    const settings = readSmallFile(config, MAX_LINKED_CONFIG_BYTES);
    const shown = settings !== undefined && hidden !== undefined && git !== undefined && !includesGitState(git, linked.common, config);
    // The sandbox holds what these settings said when it started, so a change in place counts too.
    const said = settings === undefined ? undefined : createHash("sha256").update(settings).digest("hex");
    const covered = [config, ...(hidden ? [...hidden.files, ...hidden.directories] : [])];
    return JSON.stringify([own, shown, said, covered.map((file) => {
      const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      return [file, stat ? `${stat.dev}:${stat.ino}` : "missing"];
    })]);
  } catch (error) {
    return JSON.stringify([own, (error as NodeJS.ErrnoException).code ?? "unreadable"]); // the sandbox then hides the whole directory
  }
}

/**
 * Bubblewrap mounts that let Git read a linked worktree: its repository's Git directory, read-only. Nothing in there may
 * be writable, a worktree's own part included: host Git trusts what lies outside the worktree, so a command could leave
 * a repository there whose settings name a program. Settings can hold credentials, so in place of the configuration Git
 * gets one with the repository's format only; what is not Git's own state, and other checkouts' submodules, are hidden.
 * When that cannot be done, the whole Git directory is hidden. Undefined when the workspace is not a linked worktree.
 */
function linkedGitMounts(workspace: string): { common: string; mounts: string[]; directory?: string } | undefined {
  const linked = linkedWorktreeMetadata(workspace);
  if (!linked) return undefined;
  return readableLinkedGitMounts(linked) ?? { common: linked.common, mounts: ["--tmpfs", linked.common] };
}

/** Whether a file that `config` includes, at any depth and whatever the condition, lies among the state in `common`. */
function includesGitState(git: string, common: string, config: string): boolean {
  const seen = new Set([config]);
  for (const file of seen) {
    if (seen.size > MAX_INCLUDED_CONFIGS) return true;
    let listed = "";
    try {
      listed = execFileSync(git, ["config", "--no-includes", "--file", file, "--type=path", "--null", "--get-regexp", "^include(if\\..*)?\\.path$"], {
        cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME || os.homedir() }, timeout: 2_000, maxBuffer: 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      if ((error as { status?: number }).status !== 1) return true; // 1: it includes nothing
    }
    for (const entry of listed.split("\0").filter(Boolean)) {
      const value = entry.slice(entry.indexOf("\n") + 1);
      // Not normalized: `link/..` is the parent of where the link leads. Only the native call keeps it so.
      const named = path.isAbsolute(value) ? value : `${path.dirname(file)}${path.sep}${value}`;
      const exists = fs.existsSync(named);
      const target = exists ? path.join(fs.realpathSync.native(path.dirname(named)), path.basename(named)) : path.resolve(named);
      for (const place of exists ? [target, fs.realpathSync.native(named)] : [target]) {
        const [top, inner = ""] = path.relative(common, place).split(path.sep);
        if (top === "info" ? GIT_INFO.test(inner) : GIT_STATE.test(top)) return true;
      }
      if (exists) seen.add(target);
    }
  }
  return false;
}

function readableLinkedGitMounts({ common, gitDir }: { common: string; gitDir: string }): { common: string; mounts: string[]; directory: string } | undefined {
  const git = trustedSystemTool("git");
  if (!git) return undefined;
  let directory: string | undefined;
  try {
    const config = path.join(common, "config");
    if (readSmallFile(config, MAX_LINKED_CONFIG_BYTES) === undefined) return undefined;
    const listed = execFileSync(git, ["config", "--no-includes", "--file", config, "--null", "--list"], {
      cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" }, timeout: 2_000, maxBuffer: 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    // Included files are hidden by their place. One that lies among Git's state is not, so nothing is shown then.
    if (includesGitState(git, common, config)) return undefined;
    const lines = ["[core]", "\tbare = false"];
    const extensions = ["[extensions]"];
    let version = "0";
    for (const entry of listed.split("\0")) {
      const [, key, value = "true"] = /^([^\n]*)(?:\n([^]*))?$/.exec(entry)!;
      const extension = /^extensions\.([^]+)$/i.exec(key)?.[1];
      if (extension === undefined && key !== "core.repositoryformatversion") continue;
      // Git ignores an unknown extension in format 0 and refuses the repository in a later one. So it does with this name.
      if (extension !== undefined) {
        const shown = GIT_EXTENSIONS.get(extension.toLowerCase())?.(value);
        extensions.push(shown === undefined ? "\tunknown-to-nexus = true" : `\t${extension} = ${shown}`);
      } else if (/^\d{1,3}$/.test(value)) version = value;
      else return undefined;
    }
    lines.push(`\trepositoryformatversion = ${version}`);
    const hidden = hiddenLinkedGitEntries({ common, gitDir });
    if (!hidden) return undefined;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-git-config-"));
    const projected = path.join(directory, "config");
    fs.writeFileSync(projected, `${[...lines, ...extensions].join("\n")}\n`, { mode: 0o600, flag: "wx" });
    return {
      common, directory,
      mounts: [
        "--ro-bind", common, common, "--ro-bind", projected, config,
        ...hidden.files.flatMap((file) => ["--ro-bind", "/dev/null", file]),
        ...hidden.directories.flatMap((dir) => ["--tmpfs", dir]),
      ],
    };
  } catch {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    return undefined;
  }
}

function resolveSeatbeltWorkspace(workspace: string): string {
  const resolved = path.resolve(workspace);
  try { return fs.realpathSync(resolved); } catch { /* retain paths for workspaces planned before creation */ }
  return resolved;
}

export function isSeatbeltAvailable(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync(SEATBELT_EXECUTABLE, ["-p", "(version 1) (allow default)", "/usr/bin/true"], { stdio: "ignore", timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * The operator's own Git configuration is hidden from sandboxed commands. Bubblewrap makes it absent; under Seatbelt it
 * exists and cannot be read, which Git treats as fatal, so Git is told to look elsewhere.
 */
export function seatbeltGitEnvironment(tempDirectory: string): Record<string, string> {
  return { GIT_CONFIG_GLOBAL: "/dev/null", XDG_CONFIG_HOME: path.join(tempDirectory, ".config") };
}

/** Build a Seatbelt invocation without launching it. */
export function seatbeltCommand(cmd: string, workspace: string, options: Pick<SandboxOptions, "network" | "shell" | "readOnlyHost" | "workspaceFd" | "hideDirectories" | "readOnlyPaths" | "readOnlyDirectories" | "readOnlyGitDirectory"> = {}): string[] {
  const absWorkspace = resolveSeatbeltWorkspace(workspace);
  const state = stateRootPlan(absWorkspace);
  if (state?.refusal) throw new Error(state.refusal);
  return buildSeatbeltCommand(cmd, absWorkspace, options, state);
}

function buildSeatbeltCommand(cmd: string, absWorkspace: string, options: Pick<SandboxOptions, "network" | "shell" | "readOnlyHost" | "workspaceFd" | "hideDirectories" | "readOnlyPaths" | "readOnlyDirectories" | "readOnlyGitDirectory">, state: StateRootPlan, tempDirectory?: string): string[] {
  const overlays = sandboxWorkspaceOverlays(absWorkspace);
  const quoteProfilePath = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
  const homeMounts = options.readOnlyHost ? [] : sandboxHomeMounts().mounts;
  const readOnlyPaths = [...new Set((options.readOnlyPaths ?? []).map((candidate) => {
    const resolved = fs.realpathSync(candidate);
    if (!fs.statSync(resolved).isFile()) throw new Error(`Seatbelt read-only path is not a file: ${candidate}`);
    return resolved;
  }))];
  const readOnlyDirectories = [...new Set((options.readOnlyDirectories ?? []).map((candidate) => {
    const resolved = fs.realpathSync(candidate);
    if (!fs.statSync(resolved).isDirectory()) throw new Error(`Seatbelt read-only path is not a directory: ${candidate}`);
    return resolved;
  }))];
  const shell = options.shell || "/bin/sh";
  let shellExecutable = shell;
  try { shellExecutable = fs.realpathSync(shell); } catch { /* command launch will report an unavailable shell */ }
  const shellPaths = [...new Set([shell, shellExecutable])];
  const allow = [
    "(version 1)",
    "(deny default)",
    "(allow process*)",
    // Without this a sandboxed worker can neither end its commands nor see which of its services still run.
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    "(deny file-write*)",
  ];
  // macOS process startup inspects the filesystem root vnode; this does not grant reads beneath root.
  allow.push('(allow file-read* (literal "/"))');
  for (const shellPath of shellPaths) allow.push(`(allow file-read* (literal ${quoteProfilePath(shellPath)}))`);
  allow.push('(allow file-read* (literal "/dev/null"))');
  if (!options.readOnlyHost) allow.push('(allow file-write* (literal "/dev/null"))');
  // getcwd and executable path traversal need metadata on their parent directories, but not directory contents.
  const pathParents = new Set<string>();
  for (const protectedPath of [absWorkspace, ...shellPaths, ...readOnlyPaths, ...readOnlyDirectories]) {
    let parent = path.dirname(protectedPath);
    while (parent !== path.dirname(parent)) {
      pathParents.add(parent);
      parent = path.dirname(parent);
    }
  }
  for (const parent of pathParents) {
    allow.push(`(allow file-read-metadata (literal ${quoteProfilePath(parent)}))`);
  }
  const deny: string[] = [];
  const hardVisibilityMasks = new Set(directoriesToHide(state.root));
  const verifierMasks = new Set(directoriesToHide(undefined, options.hideDirectories));
  const visibilityMasks = new Set([...hardVisibilityMasks, ...verifierMasks]);
  if (options.readOnlyHost) {
    if (!Number.isSafeInteger(options.workspaceFd) || options.workspaceFd! < 3) {
      throw new Error("Seatbelt read-only mode requires an inherited pinned workspace descriptor.");
    }
    // runReadOnlySandbox maps the opened host descriptor to child fd 3. Use that inherited descriptor for both the
    // profile's admitted subtree and cwd so replacing the original workspace pathname cannot redirect the command.
    const sandboxWorkspace = "/dev/fd/3";
    // Keep the read-only shell inside the admitted workspace plus the OS runtime needed to start commands.
    // The default-deny profile must not expose arbitrary host files or the operator's home directory.
    for (const runtimePath of ["/System/Library", "/usr/bin", "/usr/lib", "/usr/libexec", "/bin", "/sbin", "/dev"]) {
      allow.push(`(allow file-read* (subpath ${quoteProfilePath(runtimePath)}))`);
    }
    allow.push(`(allow file-read* (subpath ${quoteProfilePath(sandboxWorkspace)}))`);
  } else {
    // Keep the host read surface bounded to the system runtime, the workspace, and the same reviewed toolchain mounts
    // used by the Linux sandbox. A blanket host read would expose credentials outside the small deny list below.
    for (const runtimePath of ["/System/Library", "/usr/bin", "/usr/lib", "/usr/libexec", "/bin", "/sbin", "/dev", "/private/etc", "/Library", "/Applications", "/opt/homebrew", "/usr/local"]) {
      allow.push(`(allow file-read* (subpath ${quoteProfilePath(runtimePath)}))`);
    }
    for (const mount of homeMounts) {
      allow.push(`(allow file-read* (subpath ${quoteProfilePath(mount.path)}))`);
    }
    // Names the shell /bin/sh stands for; without it every shell prints an error first.
    allow.push('(allow file-read* (subpath "/private/var/select"))');
    allow.push(`(allow file-read* (subpath ${quoteProfilePath(absWorkspace)}))`);
    if (tempDirectory) {
      allow.push(`(allow file-read* (subpath ${quoteProfilePath(tempDirectory)}))`);
      allow.push(`(allow file-write* (subpath ${quoteProfilePath(tempDirectory)}))`);
    }
  }
  // Seatbelt has no mount namespace for a tmpfs overlay. Explicit deny rules provide the equivalent visibility
  // boundary for the state root, registered sidecar-token directories, and credential paths a workspace bind would
  // otherwise make reachable again. Apply write denies too: a workspace that is HOME must not restore access.
  for (const dir of new Set([...visibilityMasks, ...overlays.dirs])) {
    const quoted = quoteProfilePath(dir);
    deny.push(`(deny file-read* (subpath ${quoted}))`);
    deny.push(`(deny file-write* (subpath ${quoted}))`);
  }
  for (const file of overlays.files) {
    const quoted = quoteProfilePath(file);
    deny.push(`(deny file-read* (subpath ${quoted}))`);
    deny.push(`(deny file-write* (subpath ${quoted}))`);
  }
  for (const directory of readOnlyDirectories) {
    deny.push(`(deny file-write* (subpath ${quoteProfilePath(directory)}))`);
  }
  for (const dir of state.pins) {
    deny.push(`(deny file-write* (subpath ${quoteProfilePath(dir)}))`);
  }
  if (!options.readOnlyHost) {
    const settings = gitSettingsLock(absWorkspace, { wholeGitDirectory: options.readOnlyGitDirectory });
    if (settings.refusal) throw new Error(settings.refusal);
    // Rules name paths: a directory above a locked file must not be replaced by one that brings its own.
    for (const dir of settings.pins) deny.push(`(deny file-write* (literal ${quoteProfilePath(dir)}))`);
    // Git never creates this file in a main repository; it would redirect the configuration.
    deny.push(`(deny file-write* (literal ${quoteProfilePath(path.join(absWorkspace, ".git", "commondir"))}))`);
    for (const locked of settings.readOnly) deny.push(`(deny file-write* (subpath ${quoteProfilePath(locked)}))`);
  }
  if (!options.readOnlyHost) {
    allow.push(`(allow file-write* (subpath ${quoteProfilePath(absWorkspace)}))`);
  }
  // Protect both the configured HOME spelling and its resolved target: the sandbox workspace may have been canonicalized.
  const homes = sandboxHomePaths(process.env);
  const homeSecrets = [...HOME_DENIED, ...HOME_MASKED_FILES];
  for (const secret of homeSecrets) for (const home of homes) {
    const secretPath = quoteProfilePath(path.join(home, secret));
    deny.push(`(deny file-read* (subpath ${secretPath}))`);
    deny.push(`(deny file-write* (subpath ${secretPath}))`);
  }
  if (!options.readOnlyHost && (options.network === true || (options.network !== false && sandboxNetworkEnabled()))) allow.push("(allow network*)");
  // Keep every restrictive rule after every broad grant, including the workspace and network opt-ins. Re-admit only
  // the read-only toolchain subdirectories already approved by sandboxHomeMounts; this preserves safe toolchains
  // beneath broad HOME roots such as .local and .cache without reopening their sensitive siblings.
  allow.push(...deny);
  for (const mount of homeMounts) {
    allow.push(`(allow file-read* (subpath ${quoteProfilePath(mount.path)}))`);
  }
  for (const readOnlyPath of readOnlyPaths) {
    allow.push(`(allow file-read* (literal ${quoteProfilePath(readOnlyPath)}))`);
  }
  for (const directory of readOnlyDirectories) {
    allow.push(`(allow file-read* (subpath ${quoteProfilePath(directory)}))`);
  }
  // Explicit visibility masks are security boundaries, so reapply them after every broad HOME and read-only grant.
  for (const directory of visibilityMasks) {
    const quoted = quoteProfilePath(directory);
    allow.push(`(deny file-read* (subpath ${quoted}))`);
    allow.push(`(deny file-write* (subpath ${quoted}))`);
  }
  // `nexus verify` may mask a checkout while deliberately admitting a pinned dependency subtree read-only.
  // Registered hidden directories and the Nexus state root are hard masks and never receive this exception.
  for (const directory of readOnlyDirectories) {
    const isVerifierException = [...verifierMasks].some((mask) => isPathWithin(directory, mask));
    const crossesHardMask = [...hardVisibilityMasks].some((mask) => isPathWithin(directory, mask) || isPathWithin(mask, directory));
    if (isVerifierException && !crossesHardMask) {
      allow.push(`(allow file-read* (subpath ${quoteProfilePath(directory)}))`);
    }
  }
  // A linked worktree's repository can lie in a directory granted above, such as /usr/local or a toolchain. Its settings
  // can hold credentials, so its Git directory stays unreadable there too. The worktree itself may lie inside it.
  const linked = options.readOnlyHost ? undefined : linkedWorktreeMetadata(absWorkspace);
  if (linked) allow.push(`(deny file-read-data (require-all (subpath ${quoteProfilePath(linked.common)}) (require-not (subpath ${quoteProfilePath(absWorkspace)}))))`);
  // Cargo's toolchain root is admitted, but these credential files remain hidden after that child grant.
  for (const file of HOME_MASKED_FILES) for (const home of homes) {
    allow.push(`(deny file-read* (subpath ${quoteProfilePath(path.join(home, file))}))`);
  }
  const command = options.readOnlyHost ? `cd ${quoteForShell("/dev/fd/3")} && ${cmd}` : cmd;
  const script = tempDirectory && !options.readOnlyHost
    ? `${Object.entries({ TMPDIR: tempDirectory, TMP: tempDirectory, TEMP: tempDirectory, ...seatbeltGitEnvironment(tempDirectory) }).map(([name, value]) => `${name}=${quoteForShell(value)}; export ${name}; `).join("")}trap 'rm -rf "$TMPDIR"' EXIT HUP INT TERM; ${quoteForShell(shell)} -c ${quoteForShell(command)}`
    : command;
  return [SEATBELT_EXECUTABLE, "-p", allow.join("\n"), shell, "-c", script];
}

function createSeatbeltTempDirectory(): string {
  const created = fs.mkdtempSync("/private/tmp/nexus-sandbox-");
  try {
    fs.chmodSync(created, 0o700);
    return fs.realpathSync(created);
  } catch (error) {
    fs.rmSync(created, { recursive: true, force: true });
    throw error;
  }
}

export function sandboxModesForAuto(platform: NodeJS.Platform = process.platform): SandboxMode[] {
  if (platform === "darwin") return ["seatbelt"];
  if (platform === "linux") return ["bwrap", "docker"];
  return [];
}

export function sandboxWorkerEngines(
  requested: SandboxMode | boolean | string,
  platform: NodeJS.Platform = process.platform,
  isUsable?: (engine: SandboxMode) => boolean,
): Array<"bwrap" | "docker" | "seatbelt"> {
  if (requested === "none") return [];
  if (requested === "bwrap" || requested === "docker" || requested === "seatbelt") return [requested];
  const canUse = isUsable ?? (platform === process.platform ? (engine: SandboxMode) => isSandboxAvailable(engine) : () => true);
  const candidates = sandboxModesForAuto(platform);
  const firstUsable = candidates.findIndex((engine) => canUse(engine));
  return firstUsable < 0 ? [] : candidates.slice(firstUsable) as Array<"bwrap" | "docker" | "seatbelt">;
}

export function isSandboxAvailable(mode: SandboxMode = (process.platform === "darwin" ? "seatbelt" : process.platform === "linux" ? "bwrap" : "auto")): boolean {
  if (mode === "bwrap") return probeBwrapSandbox();
  if (mode === "docker") return probeDockerSandbox();
  if (mode === "seatbelt") return isSeatbeltAvailable();
  if (mode === "none") return false;
  return sandboxModesForAuto().some((engine) => isSandboxAvailable(engine));
}

// The installed evaluator passes two already-confined RPC channels. An
// environment variable alone must never authorize local process execution.
function inheritedEvaluatorPipes(): boolean {
  if (process.platform !== "linux" || process.env.NEXUS_EVALUATOR_PIPES !== "1" || process.cwd() !== "/workspace") return false;
  try {
    const parent = "/proc/" + process.ppid;
    const argv = fs.readFileSync(parent + "/cmdline", "utf8").split("\0");
    return argv.length === 4 && argv[0] === "/runner/node" && argv[1] === "/runner/agent_sandbox.mjs" && argv[2] === "--worker-fds"
      && fs.readlinkSync(parent + "/exe") === "/runner/node"
      && /^\s*\d+\s+\d+\s+1\s*$/.test(fs.readFileSync("/proc/self/uid_map", "utf8"))
      && [3, 4, 5, 6].every(fd => fs.fstatSync(fd).isSocket());
  } catch {
    return false; // Missing process or descriptor evidence denies the transport.
  }
}

// Capture descriptor identities before any relay can consume a pair. Never
// re-attach after shutdown, even when the kernel has reused the FD numbers.
const inheritedWorkers = inheritedEvaluatorPipes()
  ? new Map([3, 4, 5, 6].map(fd => [fd, fs.fstatSync(fd).ino]))
  : undefined;

export function evaluatorPipes(): boolean {
  return inheritedWorkers !== undefined;
}

export function evaluatorChannel(files: boolean): number[] | undefined {
  if (!inheritedWorkers) return undefined;
  const pair = files ? [5, 6] : [3, 4];
  try {
    return pair.every(fd => inheritedWorkers.has(fd) && fs.fstatSync(fd).ino === inheritedWorkers.get(fd)) ? pair : undefined;
  } catch {
    return undefined; // Closed descriptors cannot provide a worker.
  }
}

export function releaseEvaluatorChannel(pair: number[]): void {
  for (const fd of pair) {
    if (!inheritedWorkers?.delete(fd)) throw new Error("Evaluator channel was already consumed");
    fs.closeSync(fd);
  }
}

/** A session cannot start without an enforcing engine unless the operator explicitly opted out. */
export function sandboxStartupRefusal(requested: SandboxMode | boolean | string, available?: boolean): string | undefined {
  if (requested === "none") return undefined;
  const mode: SandboxMode = typeof requested === "string" && ["auto", "bwrap", "docker", "seatbelt"].includes(requested)
    ? requested as SandboxMode
    : "auto";
  if ((mode === "auto" || mode === "bwrap") && evaluatorPipes()) return undefined;
  if (available ?? isSandboxAvailable(mode)) return undefined;
  return sandboxRefusalText(sandboxHelp(mode));
}

/** `candidate` is `root` or below it. A first segment that merely starts with two dots (`..hid`) is inside. */
export function isPathWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
}

function appendDirectoryTree(args: string[], target: string, known: Set<string>): void {
  const absolute = path.resolve(target);
  const parts = absolute.split(path.sep).filter(Boolean);
  let current = path.parse(absolute).root;
  for (const part of parts) {
    current = path.join(current, part);
    if (!known.has(current)) {
      args.push("--dir", current);
      known.add(current);
    }
  }
}

/** Add one trusted runtime file and its dynamic loader dependencies to a synthetic root. */
function appendRuntimeFile(
  args: string[],
  source: string,
  knownDirectories: Set<string>,
  mountedFiles: Set<string>,
  depth = 0,
): void {
  if (depth > 4) return;
  let resolved: string;
  try {
    resolved = fs.realpathSync(source);
    if (!fs.statSync(resolved).isFile() || mountedFiles.has(source)) return;
  } catch {
    return;
  }

  appendDirectoryTree(args, path.dirname(source), knownDirectories);
  args.push("--ro-bind", resolved, source);
  mountedFiles.add(source);

  // Runtime commands in the read-only allowlist are fixed platform binaries. Mount their
  // individual ELF dependencies, never the containing host directories.
  try {
    const output = execFileSync("ldd", [resolved], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] });
    for (const line of output.split("\n")) {
      const match = line.match(/(?:=>\s*)?(\/[^\s]+)\s+\(/);
      if (match?.[1]) appendRuntimeFile(args, match[1], knownDirectories, mountedFiles, depth + 1);
    }
  } catch {
    // Static binaries and scripts do not have ldd dependencies.
  }

  // The only runtime script admitted here is an installed command with a fixed shebang.
  let fd: number | undefined;
  try {
    fd = fs.openSync(resolved, "r");
    const prefix = Buffer.alloc(256);
    const count = fs.readSync(fd, prefix, 0, prefix.length, 0);
    const firstLine = prefix.subarray(0, count).toString("utf8").split("\n", 1)[0];
    const shebang = firstLine.match(/^#!\s*(\/[^\s]+)/)?.[1];
    if (shebang) appendRuntimeFile(args, shebang, knownDirectories, mountedFiles, depth + 1);
  } catch {
    // Binary files are not UTF-8 scripts.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

interface NpmRuntimeDependency {
  name: string;
  path: string;
}

interface NpmRuntimePlan {
  moduleRoot: string;
  packageBinds: Array<{ source: string; destination: string }>;
  aliases: Array<{ target: string; link: string }>;
}

const MAX_NPM_RUNTIME_PACKAGES = 512;
const npmRuntimePlanCache = new Map<string, NpmRuntimePlan | null>();

/** Resolve one dependency from an installed npm package, without searching arbitrary host roots. */
function resolveNpmRuntimeDependency(packageRoot: string, moduleRoot: string, from: string, name: string): string | undefined {
  if (!/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name)) return undefined;
  const packageParts = name.split("/");
  const candidates: string[] = [];
  let directory = from;
  while (isPathWithin(directory, packageRoot) || isPathWithin(directory, moduleRoot)) {
    candidates.push(path.join(directory, "node_modules", ...packageParts));
    if (directory === packageRoot || directory === moduleRoot) break;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  // npm's bundled dependencies also need to resolve from Debian's system npm modules.
  candidates.push(path.join(packageRoot, "node_modules", ...packageParts));
  candidates.push(path.join(moduleRoot, ...packageParts));
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isDirectory()) continue;
      const resolved = fs.realpathSync(candidate);
      if (isPathWithin(resolved, packageRoot) || isPathWithin(resolved, moduleRoot)) return resolved;
    } catch {
      // An optional or platform-specific npm dependency may not be installed.
    }
  }
  return undefined;
}

/** Build a bounded set of exact npm package mounts; never bind the global module tree itself. */
export function npmRuntimePlan(packageRoot: string): NpmRuntimePlan | undefined {
  const moduleRoot = path.dirname(packageRoot);
  const packageBinds = new Map<string, string>();
  const aliases = new Map<string, string>();
  const ambiguousAliases = new Set<string>();
  const visited = new Set<string>();
  const pending: NpmRuntimeDependency[] = [{ name: "npm", path: packageRoot }];
  const supportsColor = resolveNpmRuntimeDependency(packageRoot, moduleRoot, moduleRoot, "supports-color");
  if (supportsColor) {
    packageBinds.set(path.join(moduleRoot, "supports-color"), supportsColor);
    pending.push({ name: "supports-color", path: supportsColor });
  }

  while (pending.length > 0) {
    const current = pending.pop()!;
    if (visited.has(current.path)) continue;
    visited.add(current.path);
    if (visited.size > MAX_NPM_RUNTIME_PACKAGES) return undefined;
    let metadata: { dependencies?: Record<string, unknown>; optionalDependencies?: Record<string, unknown> };
    try {
      metadata = JSON.parse(fs.readFileSync(path.join(current.path, "package.json"), "utf8")) as typeof metadata;
    } catch {
      continue;
    }
    const dependencies = { ...metadata.dependencies, ...metadata.optionalDependencies };
    for (const name of Object.keys(dependencies)) {
      const resolved = resolveNpmRuntimeDependency(packageRoot, moduleRoot, current.path, name);
      if (!resolved) continue;
      pending.push({ name, path: resolved });
      const destination = path.join(moduleRoot, ...name.split("/"));
      if (isPathWithin(resolved, packageRoot)) {
        // System packages do not search npm's private node_modules directory. Give Node's ordinary
        // global module lookup a synthetic link to the exact bundled package when no system package exists.
        if (!fs.existsSync(destination) && !packageBinds.has(destination)) {
          const existing = aliases.get(destination);
          if (existing && existing !== resolved) {
            // A global link would silently choose one of multiple nested versions. Their owning packages resolve
            // the correct nested copy themselves, so omit only this optional global alias instead of losing npm.
            aliases.delete(destination);
            ambiguousAliases.add(destination);
          } else if (!ambiguousAliases.has(destination)) {
            aliases.set(destination, resolved);
          }
        }
      } else if (isPathWithin(resolved, moduleRoot)) {
        // Nested dependencies inside an already mounted global package are included by that exact package bind.
        // Only bind a package at its global lookup path when that path resolves to this same installation.
        try {
          if (fs.realpathSync(destination) === resolved) {
            packageBinds.set(destination, resolved);
            aliases.delete(destination);
            ambiguousAliases.add(destination);
          }
        } catch {
          // The nested package remains available through its parent package mount.
        }
      } else {
        return undefined;
      }
    }
  }

  if (visited.size > MAX_NPM_RUNTIME_PACKAGES) return undefined;
  return {
    moduleRoot,
    packageBinds: [...packageBinds].map(([destination, source]) => ({ source, destination })),
    aliases: [...aliases].map(([link, target]) => ({ target, link })),
  };
}

function appendNpmRuntime(args: string[], knownDirectories: Set<string>): string | undefined {
  try {
    const npmEntry = fs.realpathSync("/usr/bin/npm");
    let packageRoot = path.dirname(npmEntry);
    while (packageRoot !== path.dirname(packageRoot)) {
      try {
        const metadata = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
        if (metadata.name === "npm") {
          let plan = npmRuntimePlanCache.get(packageRoot);
          if (plan === undefined) {
            plan = npmRuntimePlan(packageRoot) ?? null;
            npmRuntimePlanCache.set(packageRoot, plan);
          }
          if (!plan) return undefined;
          appendDirectoryTree(args, path.dirname(packageRoot), knownDirectories);
          args.push("--ro-bind", packageRoot, packageRoot);
          const npmLink = fs.readlinkSync("/usr/bin/npm");
          appendDirectoryTree(args, path.dirname("/usr/bin/npm"), knownDirectories);
          args.push("--symlink", npmLink, "/usr/bin/npm");
          for (const item of plan.packageBinds) {
            appendDirectoryTree(args, path.dirname(item.destination), knownDirectories);
            args.push("--ro-bind", item.source, item.destination);
          }
          for (const item of plan.aliases) {
            appendDirectoryTree(args, path.dirname(item.link), knownDirectories);
            args.push("--symlink", item.target, item.link);
          }
          return `${path.join(packageRoot, "node_modules")}:${plan.moduleRoot}`;
        }
      } catch {
        // Keep looking up from the npm entrypoint to its package root.
      }
      packageRoot = path.dirname(packageRoot);
    }
  } catch {
    // npm is optional on minimal hosts.
  }
  return undefined;
}

function appendReadOnlyRuntime(args: string[], knownDirectories: Set<string>): string | undefined {
  const mountedFiles = new Set<string>();
  for (const command of [
    "/usr/bin/bash", "/bin/bash", "/usr/bin/zsh", "/bin/zsh", "/usr/bin/sh", "/bin/sh",
    "/usr/bin/ls", "/usr/bin/dir", "/usr/bin/pwd", "/usr/bin/cat", "/usr/bin/head",
    "/usr/bin/tail", "/usr/bin/grep", "/usr/bin/rg", "/usr/bin/find", "/usr/bin/wc",
    "/usr/bin/which", "/usr/bin/git", "/usr/bin/node", "/usr/bin/env",
    // Debian's Node binary externalizes part of its builtin implementation under /usr/share/nodejs.
    // Mount only the exact files referenced by libnode; mounting that package tree would expose unrelated modules.
    "/usr/share/nodejs/acorn-walk/dist/walk.js",
    "/usr/share/nodejs/acorn/dist/acorn.js",
    "/usr/share/nodejs/cjs-module-lexer/dist/lexer.js",
    "/usr/share/nodejs/cjs-module-lexer/lexer.js",
    "/usr/share/nodejs/minimatch/dist/cjs/index.bundle.js",
    "/usr/share/nodejs/undici/undici-fetch.js",
  ]) {
    appendRuntimeFile(args, command, knownDirectories, mountedFiles);
  }

  // npm is a script with package-local modules and data files, not a single ELF binary. Mount its bounded
  // dependency closure plus synthetic global links for bundled modules used by system packages.
  const npmNodePath = appendNpmRuntime(args, knownDirectories);

  // The dynamic loader can use this cache, but mounting all of /etc would expose
  // unrelated host configuration through a workspace symlink race.
  appendRuntimeFile(args, "/etc/ld.so.cache", knownDirectories, mountedFiles);
  return npmNodePath;
}

/**
 * The container engine's control sockets to mask, each by its real path and once. `/var/run` is a symlink to `/run` on
 * current distributions, and bwrap cannot create a mount point through it, so masking both names made every sandboxed
 * command fail while Docker was running. Masking the real path covers the symlinked name too.
 */
export function containerControlSockets(candidates: readonly string[] = ["/run/docker.sock", "/var/run/docker.sock"]): string[] {
  const found = new Set<string>();
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate);
      if (fs.lstatSync(real).isSocket()) found.add(real);
    } catch {
      // Not present.
    }
  }
  return [...found];
}

/** Exercise the actual mount boundary, not just the presence of a binary. */
export function probeBwrapSandbox(dependencies: {
  resolveTrustedBwrap?: () => string | undefined;
  bwrapAvailable?: () => boolean;
  createProbeRoot?: () => string;
} = {}): boolean {
  const resolveTrustedBwrap = dependencies.resolveTrustedBwrap ?? (() => trustedSystemTool("bwrap"));
  const bwrapAvailable = dependencies.bwrapAvailable ?? isBwrapAvailable;
  if (!resolveTrustedBwrap() || !bwrapAvailable()) return false;
  let root: string | undefined;
  let probe: SandboxedCommandResult | undefined;
  recordBubblewrapProbeError(undefined);
  try {
    const createProbeRoot = dependencies.createProbeRoot ?? (() => fs.mkdtempSync(path.join(os.homedir(), ".nexus-bwrap-probe-")));
    root = createProbeRoot();
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside.txt");
    fs.mkdirSync(workspace);
    fs.writeFileSync(outside, "protected");
    probe = wrapSandboxedCommand(`printf escaped > ${JSON.stringify(outside)}; printf writable > probe.txt`, workspace, { mode: "bwrap" });
    if (!probe.sandboxed) {
      recordBubblewrapProbeError(probe.denial?.reason ?? probe.warning);
      return false;
    }
    if (!probe.argv?.length) return false;
    execFileSync(probe.argv[0], probe.argv.slice(1), { stdio: ["ignore", "ignore", "pipe", ...(probe.seccompFd === undefined ? [] : [probe.seccompFd])], timeout: 5000 });
    return fs.readFileSync(outside, "utf8") === "protected"
      && fs.readFileSync(path.join(workspace, "probe.txt"), "utf8") === "writable";
  } catch (error) {
    // Kept for the operator: "the sandbox does not work" without bwrap's own reason cannot be acted on.
    const { stderr, message } = error as Error & { stderr?: Buffer };
    recordBubblewrapProbeError(String(stderr ?? "").trim() || message);
    return false;
  } finally {
    try { probe?.cleanup?.(); } catch { /* best-effort probe cleanup */ }
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Verify Docker can actually launch the configured image and mount boundary. */
function probeDockerSandbox(): boolean {
  if (!isDockerAvailable()) return false;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-docker-probe-"));
  const workspace = path.join(root, "workspace");
  try {
    fs.mkdirSync(workspace);
    const probe = wrapSandboxedCommand("printf writable > probe.txt", workspace, { mode: "docker" });
    if (!probe.sandboxed) return false;
    if (!probe.argv?.length) return false;
    execFileSync(probe.argv[0], probe.argv.slice(1), { stdio: "ignore", timeout: 60000 }); // first run may pull the pinned image
    return fs.readFileSync(path.join(workspace, "probe.txt"), "utf8") === "writable";
  } catch {
    return false;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Wrap a shell command in Linux container / namespace sandboxing (Candidate #33)
 * Restricts mutating filesystem access to the target workspace directory.
 */
export interface SandboxedWorkerLaunch {
  /** The program and arguments to spawn: `bwrap ...` or `docker run ...` ending in the worker command. */
  command?: string;
  args?: string[];
  sandboxed: boolean;
  engine: SandboxedCommandResult["engine"];
  warning?: string;
  denial?: SandboxDenialReason;
  /** Host-side cleanup for resources owned by this worker launch. */
  cleanup?: () => void;
  seccompFd?: number;
  hostProxyEnvironment?: Record<string, string>;
}

export interface SandboxedWorkerOptions extends Pick<SandboxOptions, "network" | "hideDirectories" | "readOnlyGitDirectory"> {
  /** Engines to try, in order. Default: Bubblewrap only. */
  engines?: readonly ("bwrap" | "docker" | "seatbelt")[];
  /** Injectable platform probes and resource creation for deterministic launch tests. */
  sandboxDependencies?: SandboxCommandDependencies;
}

/**
 * CS-10: launches a long-lived worker (the native core) inside the sandbox a command would get: a read-only root, the
 * workspace the only writable path, $HOME masked, a scrubbed environment, no network unless the operator allowed it, and
 * the worker ends with its parent. The worker's commands then run in the same box, so the per-invocation wrap is not
 * applied a second time.
 *
 * The first engine in `options.engines` that can build the box is used; with none, the result is unsandboxed with the
 * reasons, and the caller decides whether that is a refusal.
 */
export function wrapSandboxedWorker(
  workerPath: string,
  workerArgs: readonly string[],
  workspace: string,
  options: SandboxedWorkerOptions = {},
): SandboxedWorkerLaunch {
  const warnings: string[] = [];
  for (const engine of options.engines ?? ["bwrap"]) {
    const launch = engine === "bwrap"
      ? wrapBwrapWorker(workerPath, workerArgs, workspace, options)
      : engine === "docker"
        ? wrapDockerWorker(workerPath, workerArgs, workspace, options)
        : wrapSeatbeltWorker(workerPath, workerArgs, workspace, options);
    if (launch.sandboxed) return launch;
    if (launch.warning) warnings.push(launch.warning);
  }
  const warning = warnings.join(" ") || "No sandbox engine was requested for the worker.";
  return { sandboxed: false, engine: "none", warning, denial: { kind: "unavailable", category: "engine", reason: warning } };
}

function wrapSeatbeltWorker(workerPath: string, workerArgs: readonly string[], workspace: string, options: SandboxedWorkerOptions): SandboxedWorkerLaunch {
  const seatbeltAvailable = options.sandboxDependencies?.seatbeltAvailable ?? isSeatbeltAvailable;
  if (!seatbeltAvailable()) {
    const warning = "macOS Seatbelt (/usr/bin/sandbox-exec) is not available, so the worker cannot be isolated.";
    return { sandboxed: false, engine: "none", warning, denial: { kind: "unavailable", category: "engine", reason: warning } };
  }
  let canonicalWorkerPath: string;
  try {
    canonicalWorkerPath = fs.realpathSync(workerPath);
  } catch {
    const warning = "The installed worker path could not be resolved to a canonical file path.";
    return { sandboxed: false, engine: "none", warning, denial: { kind: "unavailable", category: "engine", reason: warning } };
  }
  const exec = `exec ${[canonicalWorkerPath, ...workerArgs].map(quoteForShell).join(" ")}`;
  const wrapped = wrapSandboxedCommand(exec, workspace, { mode: "seatbelt", shell: "/bin/sh", network: options.network, hideDirectories: options.hideDirectories, readOnlyGitDirectory: options.readOnlyGitDirectory, readOnlyPaths: [canonicalWorkerPath] }, options.sandboxDependencies);
  if (!wrapped.sandboxed || wrapped.engine !== "seatbelt" || !wrapped.argv?.length) {
    const warning = wrapped.warning ?? "The Seatbelt profile could not be built for the worker.";
    return { sandboxed: false, engine: "none", warning, denial: wrapped.denial ?? { kind: "unavailable", category: "engine", reason: warning } };
  }
  return { command: wrapped.argv[0], args: wrapped.argv.slice(1), sandboxed: true, engine: "seatbelt", cleanup: wrapped.cleanup };
}

/** The worker's own directory is bound read-only because it may live under the masked $HOME (a checkout or a per-user install). */
function wrapBwrapWorker(workerPath: string, workerArgs: readonly string[], workspace: string, options: SandboxedWorkerOptions): SandboxedWorkerLaunch {
  const bwrapAvailable = options.sandboxDependencies?.bwrapSandboxAvailable ?? isBwrapAvailable;
  if (!bwrapAvailable()) {
    const warning = "Bubblewrap (bwrap) is not available, so the worker cannot be isolated.";
    return { sandboxed: false, engine: "none", warning, denial: { kind: "unavailable", category: "engine", reason: warning } };
  }
  const exec = `exec ${[workerPath, ...workerArgs].map(quoteForShell).join(" ")}`;
  const wrapped = wrapSandboxedCommand(exec, workspace, {
    mode: "bwrap",
    shell: "bash",
    network: options.network,
    hideDirectories: options.hideDirectories,
    readOnlyGitDirectory: options.readOnlyGitDirectory,
    customBwrapArgs: ["--ro-bind", path.dirname(workerPath), path.dirname(workerPath)],
  }, options.sandboxDependencies);
  if (!wrapped.sandboxed || wrapped.engine !== "bwrap" || !wrapped.argv?.length) {
    const warning = wrapped.warning ?? "The Bubblewrap profile could not be built for the worker.";
    return { sandboxed: false, engine: wrapped.engine, warning, denial: wrapped.denial ?? { kind: "unavailable", category: "engine", reason: warning } };
  }
  return { command: wrapped.argv[0], args: wrapped.argv.slice(1), sandboxed: true, engine: "bwrap", cleanup: wrapped.cleanup, seccompFd: wrapped.seccompFd, hostProxyEnvironment: wrapped.hostProxyEnvironment };
}

/** Where the worker and the libraries it was linked against are mounted in the container; nothing in the image is replaced. */
const DOCKER_WORKER_RUNTIME = "/nexus-worker";
export const DOCKER_WORKER_LABEL = "io.nexus-code.worker-of";

type ElfRuntimeInfo = { interpreter?: string; machine: string; needed: string[]; soname?: string; searchPaths: string[] };

/** Resolve only root-owned system inspection tools; PATH may contain workspace-controlled entries. */
function trustedSystemTool(name: string): string | undefined {
  for (const directory of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    const candidate = path.join(directory, name);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.realpathSync(candidate);
    } catch {
      // Try the next standard system directory.
    }
  }
  return undefined;
}

function readElfRuntimeInfo(readelf: string, file: string): ElfRuntimeInfo | { error: string } {
  let output: string;
  try {
    output = execFileSync(readelf, ["-hW", "-lW", "-dW", file], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { LC_ALL: "C", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
  } catch (err: any) {
    const detail = String(err?.stderr ?? err?.message ?? err).split("\n")[0];
    return { error: `ELF metadata could not be read for ${file}: ${detail}` };
  }
  if (/Not an ELF file|Failed to read file header/i.test(output)) return { error: `${file} is not a readable ELF file.` };
  const machine = output.match(/^\s*Machine:\s*(.+)$/m)?.[1].trim();
  if (!machine) return { error: `the ELF machine type could not be read for ${file}.` };
  const interpreter = output.match(/\[Requesting program interpreter:\s*([^\]]+)\]/)?.[1];
  const needed = [...output.matchAll(/\(NEEDED\).*?Shared library:\s*\[([^\]]+)\]/g)].map((match) => match[1]);
  const soname = output.match(/\(SONAME\).*?Library soname:\s*\[([^\]]+)\]/)?.[1];
  const rawSearchPaths = [...output.matchAll(/\((?:RPATH|RUNPATH)\).*?\[([^\]]*)\]/g)].flatMap((match) => match[1].split(":"));
  const origin = path.dirname(file);
  const searchPaths = rawSearchPaths.flatMap((entry) => {
    const expanded = entry.replace(/\$\{ORIGIN\}|\$ORIGIN/g, origin);
    if (!expanded || expanded.includes("$") || !path.isAbsolute(expanded)) return [];
    return [expanded];
  });
  return { interpreter, machine, needed, soname, searchPaths };
}

/**
 * Resolve the worker's ELF interpreter and shared libraries without executing the worker. `ldd` can run the target's
 * interpreter on some systems, so it is unsafe for a binary that an agent may have replaced inside its workspace.
 * `readelf` only parses metadata; `ldconfig -p` supplies the host's cached library paths. Unknown dependencies fail
 * closed. Static workers need no host runtime files.
 */
export function workerRuntimeFiles(workerPath: string): { loader?: string; libraries: string[]; libraryNames: Array<{ name: string; path: string }> } | { error: string } {
  if (process.platform !== "linux") return { error: "worker runtime discovery is supported only on Linux." };
  const readelf = trustedSystemTool("readelf");
  if (!readelf) return { error: "a trusted system readelf executable is unavailable." };

  let resolvedWorker: string;
  try {
    resolvedWorker = fs.realpathSync(workerPath);
    if (!fs.statSync(resolvedWorker).isFile()) return { error: "the worker path is not a regular file." };
  } catch (err: any) {
    return { error: `the worker binary is missing: ${err?.message ?? err}` };
  }

  const initial = readElfRuntimeInfo(readelf, resolvedWorker);
  if ("error" in initial) return initial;
  const machineTags = ({ x64: ["x86-64"], arm64: ["aarch64"], arm: ["arm"], ia32: ["80386"] } as Record<string, string[]>)[process.arch] ?? [];
  if (!machineTags.some((tag) => initial.machine.toLowerCase().includes(tag))) {
    return { error: `the worker architecture (${initial.machine}) does not match the host architecture (${process.arch}).` };
  }
  if (!initial.interpreter && initial.needed.length === 0) return { libraries: [], libraryNames: [] };
  if (!initial.interpreter) return { error: "the dynamically linked worker has no ELF interpreter." };

  const ldconfig = trustedSystemTool("ldconfig");
  if (!ldconfig) return { error: "a trusted system ldconfig executable is unavailable for shared-library resolution." };
  let cacheOutput: string;
  try {
    cacheOutput = execFileSync(ldconfig, ["-p"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { LC_ALL: "C", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
  } catch (err: any) {
    return { error: `system shared-library paths could not be read (ldconfig failed: ${String(err?.message ?? err).split("\n")[0]}).` };
  }

  const architecture = ({ x64: ["x86-64", "x86_64"], arm64: ["aarch64"], arm: ["arm"], ia32: ["80386"] } as Record<string, string[]>)[process.arch] ?? [];
  const cache = new Map<string, string[]>();
  for (const line of cacheOutput.split("\n")) {
    const match = line.match(/^\s*(\S+)\s+\(([^)]+)\)\s+=>\s+(\S+)\s*$/);
    if (!match || !architecture.some((tag) => match[2].toLowerCase().includes(tag))) continue;
    const paths = cache.get(match[1]) ?? [];
    paths.push(match[3]);
    cache.set(match[1], paths);
  }

  const loaderPath = initial.interpreter;
  let loader: string | undefined;
  if (loaderPath) {
    try {
      loader = fs.realpathSync(loaderPath);
      if (!fs.statSync(loader).isFile()) return { error: "the worker's ELF interpreter is not a regular file." };
    } catch (err: any) {
      return { error: `the worker's ELF interpreter is missing: ${err?.message ?? err}` };
    }
  }

  const libraries = new Set<string>();
  const libraryNames = new Map<string, string>();
  const scanned = new Set<string>([resolvedWorker]);
  const queue: Array<{ file: string; info: ElfRuntimeInfo }> = [{ file: resolvedWorker, info: initial }];
  const resolveNeeded = (name: string, searchPaths: string[]): string | undefined => {
    const candidates = name.includes("/")
      ? (path.isAbsolute(name) ? [name] : [])
      : [...searchPaths.map((directory) => path.join(directory, name)), ...(cache.get(name) ?? [])];
    for (const candidate of candidates) {
      try {
        const resolved = fs.realpathSync(candidate);
        if (fs.statSync(resolved).isFile()) return resolved;
      } catch {
        // Try the next candidate; never guess when a needed library is absent.
      }
    }
    return undefined;
  };

  while (queue.length) {
    const current = queue.shift()!;
    for (const name of current.info.needed) {
      if (name !== path.basename(name) || !/^[A-Za-z0-9_.+-]+$/.test(name)) {
        return { error: `the worker has an unsafe shared-library name: ${name}` };
      }
      const resolved = resolveNeeded(name, current.info.searchPaths);
      if (!resolved) return { error: `the worker needs a shared library that could not be resolved: ${name}` };
      const previous = libraryNames.get(name);
      if (previous && previous !== resolved) return { error: `the worker's shared-library name is ambiguous: ${name}` };
      libraryNames.set(name, resolved);
      libraries.add(resolved);
      if (libraries.size > 256) return { error: "the worker has more than 256 shared runtime files; refusing an unbounded mount set." };
      if (scanned.has(resolved)) continue;
      scanned.add(resolved);
      const info = readElfRuntimeInfo(readelf, resolved);
      if ("error" in info) return info;
      if (!machineTags.some((tag) => info.machine.toLowerCase().includes(tag))) {
        return { error: `shared library ${name} has an incompatible architecture (${info.machine}).` };
      }
      queue.push({ file: resolved, info });
    }
  }
  return { ...(loader ? { loader } : {}), libraries: [...libraries], libraryNames: [...libraryNames].map(([name, file]) => ({ name, path: file })) };
}

/**
 * CS-10 (Docker): the worker as the long-lived process of one hardened container, built from the same `docker run`
 * arguments a sandboxed command gets (unprivileged uid, no capabilities, read-only root, no network unless allowed, the
 * workspace the only host directory). `--interactive` carries the JSON-RPC stream; `--init` reaps the commands the
 * worker starts and forwards signals; the container ends when the worker does (its client closing stdin ends the worker).
 */
function wrapDockerWorker(workerPath: string, workerArgs: readonly string[], workspace: string, options: SandboxedWorkerOptions): SandboxedWorkerLaunch {
  const refuse = (warning: string, denial?: SandboxDenialReason): SandboxedWorkerLaunch => ({ sandboxed: false, engine: "none", warning, denial: denial ?? { kind: "unavailable", category: "engine", reason: warning } });
  if (process.platform !== "linux") return refuse("The worker can only run in a Docker container on a Linux host.");
  const resolveTrustedTool = options.sandboxDependencies?.resolveTrustedSystemTool ?? trustedSystemTool;
  const dockerAvailable = options.sandboxDependencies?.dockerAvailable;
  const dockerExecutable = resolveTrustedTool("docker");
  if (!dockerExecutable) return refuse("No trusted system Docker executable is installed.");
  // The CLI being installed is not enough for a long-lived worker: with the daemon down the container would never start
  // and every tool would fail. Ask the daemon, so `auto` can fall back and an explicit `docker` refuses with the reason.
  try {
    if (dockerAvailable) {
      if (!dockerAvailable()) throw new Error("unavailable");
    } else {
      execFileSync(dockerExecutable, ["version", "--format", "{{.Server.Version}}"], { stdio: ["ignore", "ignore", "ignore"], timeout: 5000 });
    }
  } catch {
    return refuse("The Docker daemon is not reachable, so the worker cannot run in a container.");
  }
  const placeholder = "true";
  const wrapped = wrapSandboxedCommand(placeholder, workspace, { mode: "docker", network: options.network, hideDirectories: options.hideDirectories, readOnlyGitDirectory: options.readOnlyGitDirectory }, options.sandboxDependencies);
  if (!wrapped.sandboxed || wrapped.engine !== "docker" || !wrapped.argv?.length) {
    return refuse(wrapped.warning ?? "The Docker sandbox could not be built for the worker.", wrapped.denial);
  }
  // The command form ends `-w <workspace> <image> sh -c <cmd>`; everything before the image is the hardened profile.
  const tail = wrapped.argv.slice(-6);
  const absWorkspace = path.resolve(workspace);
  if (tail[0] !== "-w" || tail[1] !== absWorkspace || tail[3] !== "sh" || tail[4] !== "-c" || tail[5] !== placeholder || wrapped.argv[1] !== "run") {
    return refuse("The Docker sandbox arguments have an unexpected shape; refusing to start the worker in a container built from them.");
  }
  const image = tail[2];
  const runtime = workerRuntimeFiles(workerPath);
  if ("error" in runtime) return refuse(`The worker cannot run in a Docker container: ${runtime.error}.`);
  const mounts: string[] = [];
  const names = new Set<string>();
  const mount = (host: string, name: string) => {
    if (names.has(name)) return;
    names.add(name);
    mounts.push("-v", `${host}:${DOCKER_WORKER_RUNTIME}/${name}:ro`);
  };
  let resolvedWorker: string;
  try {
    resolvedWorker = fs.realpathSync(workerPath);
  } catch (err: any) {
    return refuse(`The worker binary is missing: ${err?.message ?? err}.`);
  }
  mount(resolvedWorker, "harness-core");
  for (const library of runtime.libraries) mount(library, path.basename(library));
  for (const library of runtime.libraryNames) mount(library.path, library.name);
  const inContainer = `${DOCKER_WORKER_RUNTIME}/harness-core`;
  const start = runtime.loader
    ? (mount(runtime.loader, "ld.so"), [`${DOCKER_WORKER_RUNTIME}/ld.so`, "--library-path", DOCKER_WORKER_RUNTIME, inContainer])
    : [inContainer];
  const profile = wrapped.argv.slice(2, -6);
  return {
    command: dockerExecutable,
    // The label names the CLI process that owns the container, so a leftover can be found (`docker ps --filter label=...`).
    args: ["run", "--interactive", "--init", "--label", `${DOCKER_WORKER_LABEL}=${process.pid}`, ...profile, ...mounts, "-w", absWorkspace, image, ...start, ...workerArgs],
    sandboxed: true,
    engine: "docker",
  };
}

export function wrapSandboxedCommand(
  cmd: string,
  workspace: string,
  options: SandboxOptions = {},
  dependencies: SandboxCommandDependencies = {},
): SandboxedCommandResult {
  const resolveTrustedTool = dependencies.resolveTrustedSystemTool ?? trustedSystemTool;
  const dockerAvailable = dependencies.dockerAvailable ?? isDockerAvailable;
  const bwrapSandboxAvailable = dependencies.bwrapSandboxAvailable ?? (() => isSandboxAvailable("bwrap"));
  const dockerSandboxAvailable = dependencies.dockerSandboxAvailable ?? (() => isSandboxAvailable("docker"));
  const seatbeltAvailable = dependencies.seatbeltAvailable ?? isSeatbeltAvailable;
  const mode = options.mode || (process.platform === "darwin" ? "seatbelt" : process.platform === "linux" ? "bwrap" : "auto");
  const usesSeatbelt = mode === "seatbelt" || (mode === "auto" && process.platform === "darwin");
  const networkRequested = options.network !== false && (options.network === true || sandboxNetworkEnabled());
  const absWorkspace = usesSeatbelt ? resolveSeatbeltWorkspace(workspace) : path.resolve(workspace);
  const shell = options.shell || "bash";

  if (mode === "none") {
    return {
      command: cmd,
      sandboxed: false,
      engine: "none",
    };
  }
  const state = stateRootPlan(absWorkspace);
  if (state.refusal) return refuseStateRoot(cmd, state.refusal);
  const gitSettings = options.readOnlyHost ? { readOnly: [], pins: [] } : gitSettingsLock(absWorkspace, { wholeGitDirectory: options.readOnlyGitDirectory });
  if (gitSettings.refusal) return refuseStateRoot(cmd, gitSettings.refusal);
  const gitSettingsMounts = [
    ...gitSettings.pins.flatMap((dir) => ["--bind", dir, dir]),
    ...gitSettings.readOnly.flatMap((locked) => ["--ro-bind", locked, locked]),
  ];
  if (mode === "seatbelt" || (mode === "auto" && process.platform === "darwin" && seatbeltAvailable())) {
    if (networkRequested) {
      const reason = "Proxy-only network access is currently available only with Bubblewrap; Seatbelt network opt-in is refused.";
      return { command: cmd, sandboxed: false, engine: "none", warning: reason, denial: { kind: "unavailable", category: "network", reason } };
    }
    if (!seatbeltAvailable()) {
      const reason = "macOS Seatbelt requires /usr/bin/sandbox-exec; no command was run. Install or restore the platform sandbox, or explicitly pass --sandbox none to run unconfined.";
      return { command: cmd, sandboxed: false, engine: "none", warning: reason, denial: { kind: "unavailable", category: "engine", reason } };
    }
    let tempDirectory: string | undefined;
    try {
      tempDirectory = options.readOnlyHost ? undefined : (dependencies.createSeatbeltTempDirectory ?? createSeatbeltTempDirectory)();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const reason = `macOS Seatbelt could not allocate its temporary policy directory: ${detail}; no command was run.`;
      return { command: cmd, sandboxed: false, engine: "none", warning: reason, denial: { kind: "unavailable", category: "engine", reason } };
    }
    let argv: string[];
    try {
      argv = buildSeatbeltCommand(cmd, absWorkspace, options, state, tempDirectory);
    } catch (error) {
      if (tempDirectory) fs.rmSync(tempDirectory, { recursive: true, force: true });
      throw error;
    }
    return { command: argv.map(quoteForShell).join(" "), argv, sandboxed: true, engine: "seatbelt", cleanupPath: tempDirectory, cleanup: tempDirectory ? () => fs.rmSync(tempDirectory, { recursive: true, force: true }) : undefined };
  }

  // 1. Try Bubblewrap (bwrap)
  if (mode === "bwrap" || (mode === "auto" && process.platform === "linux" && bwrapSandboxAvailable())) {
    const bwrapExecutable = resolveTrustedTool("bwrap");
    if (!bwrapExecutable) {
      const reason = "Bubblewrap (bwrap) is requested but no trusted system installation is available; no command was run. Install it or explicitly pass --sandbox none to run unconfined.";
      return {
        command: cmd,
        sandboxed: false,
        engine: "none",
        warning: reason,
        denial: { kind: "unavailable", category: "engine", reason },
      };
    }

    const userHome = path.resolve(process.env.HOME || os.homedir());
    const architecture: SeccompArchitecture | undefined = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : undefined;
    if (!architecture) {
      const reason = `Bubblewrap seccomp has no reviewed syscall table for ${process.arch}; no command was run.`;
      return { command: cmd, sandboxed: false, engine: "none", warning: reason, denial: { kind: "unavailable", category: "engine", reason } };
    }
    const seccompFd = options.readOnlyHost ? 4 : 3;
    const bwrapArgs: string[] = [bwrapExecutable];
    const networkAllowed = !options.readOnlyHost && options.network !== false && (options.network === true || sandboxNetworkEnabled());
    let networkProxyDirectory: string | undefined;
    let networkProxySocket: string | undefined;
    if (networkAllowed) {
      try {
        networkProxyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sandbox-proxy-"));
        fs.chmodSync(networkProxyDirectory, 0o700);
        networkProxySocket = path.join(networkProxyDirectory, "proxy.sock");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const reason = `Bubblewrap proxy socket setup failed; no command was run: ${detail}`;
        return { command: cmd, sandboxed: false, engine: "none", warning: reason, denial: { kind: "unavailable", category: "network", reason } };
      }
    }

    let linked: ReturnType<typeof linkedGitMounts>;
    if (options.readOnlyHost) {
      if (!Number.isInteger(options.workspaceFd) || options.workspaceFd! < 3) {
        return {
          command: cmd,
          sandboxed: false,
          engine: "none",
          warning: "Read-only Bubblewrap requires a pinned workspace directory descriptor.",
          denial: { kind: "unavailable", category: "policy", reason: "Read-only Bubblewrap requires a pinned workspace directory descriptor." },
        };
      }
      // Do not expose the host root to read-only commands. A path admitted by the
      // authority check can be replaced before the shell opens it; a read-only
      // bind of / still lets that race disclose unrelated host files.
      bwrapArgs.push("--unshare-pid");
      if (options.customBwrapArgs?.length) {
        return {
          command: cmd,
          sandboxed: false,
          engine: "none",
          warning: "Custom Bubblewrap mounts are incompatible with read-only host confinement.",
          denial: { kind: "denied", category: "policy", reason: "Custom Bubblewrap mounts are incompatible with read-only host confinement." },
        };
      }

      bwrapArgs.push("--tmpfs", "/");
      const knownDirectories = new Set<string>(["/"]);
      linked = linkedGitMounts(absWorkspace);
      const linkedNeedsLaterCreation = linked && (isPathWithin(linked.common, "/tmp") ||
        (userHome !== "/" && isPathWithin(linked.common, userHome)));
      if (linked && !linkedNeedsLaterCreation) appendDirectoryTree(bwrapArgs, linked.common, knownDirectories);
      for (const mountpoint of ["/dev", "/proc", "/tmp"]) {
        appendDirectoryTree(bwrapArgs, mountpoint, knownDirectories);
      }

      const homeIsUsable = userHome !== "/";
      if (homeIsUsable) {
        appendDirectoryTree(bwrapArgs, userHome, knownDirectories);
      }
      const workspaceNeedsLaterCreation =
        isPathWithin(absWorkspace, "/tmp") ||
        (homeIsUsable && isPathWithin(absWorkspace, userHome));
      if (!workspaceNeedsLaterCreation) {
        appendDirectoryTree(bwrapArgs, absWorkspace, knownDirectories);
      }

      const npmNodePath = appendReadOnlyRuntime(bwrapArgs, knownDirectories);
      // Make the completed synthetic root read-only after creating its exact runtime mounts.
      bwrapArgs.push("--remount-ro", "/");
      bwrapArgs.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");

      if (homeIsUsable && userHome !== "/tmp") {
        if (isPathWithin(userHome, "/tmp")) {
          appendDirectoryTree(bwrapArgs, userHome, new Set(["/", "/tmp"]));
        }
        bwrapArgs.push("--tmpfs", userHome);
      }

      if (workspaceNeedsLaterCreation) {
        const containingMount = homeIsUsable && isPathWithin(absWorkspace, userHome) ? userHome : "/tmp";
        appendDirectoryTree(bwrapArgs, absWorkspace, new Set(["/", containingMount]));
      }
      if (linked) {
        if (linkedNeedsLaterCreation) {
          const containingMount = userHome !== "/" && isPathWithin(linked.common, userHome) ? userHome : "/tmp";
          appendDirectoryTree(bwrapArgs, linked.common, new Set(["/", containingMount]));
        }
        bwrapArgs.push(...linked.mounts);
      }
      // Bind through inherited fd 3 so a rename or replacement of the source
      // pathname cannot redirect Bubblewrap to a different directory.
      bwrapArgs.push("--ro-bind", "/proc/self/fd/3", absWorkspace);
      const workspaceOverlays = sandboxWorkspaceOverlays(absWorkspace);
      // A read-only workspace cannot plant missing credentials. Overlay only existing
      // mount points, since bwrap cannot create a target inside the read-only bind.
      for (const dir of workspaceOverlays.dirs) if (fs.existsSync(dir)) bwrapArgs.push("--tmpfs", dir);
      for (const file of workspaceOverlays.files) if (fs.existsSync(file)) bwrapArgs.push("--ro-bind", "/dev/null", file);
      // This synthetic root holds only /tmp (a fresh tmpfs), $HOME (masked) and the workspace, so a hidden directory
      // elsewhere is absent already. Mask it where it could be visible: under $HOME, inside the workspace, or in the
      // Git directory of a linked worktree.
      for (const dir of directoriesToHide(state.root, options.hideDirectories)) {
        if (isPathWithin(dir, absWorkspace) || (homeIsUsable && isPathWithin(dir, userHome)) || (linked && isPathWithin(dir, linked.common))) bwrapArgs.push("--tmpfs", dir);
        // Of a hidden directory above the Git directory, that is the only part this root shows.
        else if (linked && isPathWithin(linked.common, dir)) bwrapArgs.push("--tmpfs", linked.common);
      }
      bwrapArgs.push("--clearenv");
      bwrapArgs.push("--setenv", "PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
      bwrapArgs.push("--setenv", "HOME", "/tmp");
      if (npmNodePath) bwrapArgs.push("--setenv", "NODE_PATH", npmNodePath);
    } else {
      // General worktree sandbox retains the host runtime read-only while allowing
      // writes only through its dedicated workspace bind.
      bwrapArgs.push(
        "--ro-bind", "/", "/",
        "--remount-ro", "/",
        "--dev", "/dev",
        "--proc", "/proc",
        "--tmpfs", "/tmp",
      );
      // Mask $HOME (~/.ssh, ~/.aws, ~/.gnupg, ~/.config/nexus, browser profiles ...) the way the read-only branch does,
      // then bind back only the toolchain directories builds need. The tmpfs comes before the workspace bind, so a
      // workspace under $HOME is still bound writable on top of it.
      const home = sandboxHomeMounts();
      if (home.home !== "/" && home.home !== "/tmp") {
        bwrapArgs.push("--tmpfs", home.home);
        for (const mount of home.mounts) bwrapArgs.push("--ro-bind", mount.path, mount.path);
        for (const file of home.masked) bwrapArgs.push("--ro-bind", "/dev/null", file);
      }
      // Credential-bearing sockets (ssh/gpg agents, the user bus) and the container engine's control socket.
      if (typeof process.getuid === "function" && fs.existsSync(`/run/user/${process.getuid()}`)) {
        bwrapArgs.push("--tmpfs", `/run/user/${process.getuid()}`);
      }
      for (const socket of containerControlSockets()) bwrapArgs.push("--ro-bind", "/dev/null", socket);
      // HOME=/ means the host root remains visible read-only in this profile. If
      // Nexus credentials already exist there, mask them before binding a workspace.
      if (userHome === "/" && fs.existsSync("/.config/nexus")) bwrapArgs.push("--tmpfs", "/.config/nexus");
      linked = linkedGitMounts(absWorkspace);
      if (linked) bwrapArgs.push(...linked.mounts);
      bwrapArgs.push("--bind", absWorkspace, absWorkspace);
      // The state root's ancestors inside the workspace become mount points: they cannot be renamed away and replaced.
      for (const dir of state.pins) bwrapArgs.push("--bind", dir, dir);
      bwrapArgs.push(...gitSettingsMounts);
      // The workspace bind above would re-expose credential paths when the workspace is, or contains, $HOME.
      const overlays = sandboxWorkspaceOverlays(absWorkspace);
      for (const dir of overlays.dirs) bwrapArgs.push("--tmpfs", dir);
      for (const file of overlays.files) bwrapArgs.push("--ro-bind", "/dev/null", file);
      // Directories that hold a credential for another Nexus client (the control socket's token), wherever they are.
      for (const dir of directoriesToHide(state.root, options.hideDirectories)) bwrapArgs.push("--tmpfs", dir);
      // bwrap passes its own environment to the command. Start empty and set back only the scrubbed command
      // environment, so a sandboxed command cannot see the operator's credentials either (read-only branch above
      // already starts from --clearenv with a fixed PATH/HOME).
      bwrapArgs.push("--clearenv");
      const commandEnv = buildCommandEnvironment();
      // Resolve a workspace-local Cargo target through existing symlinks before passing it to the shell.
      const target = commandEnv.CARGO_TARGET_DIR;
      // `..` after a link leads out of the link's target, which path.resolve does not follow.
      if (target && path.isAbsolute(target) && !target.split(path.sep).includes("..")) {
        const absolute = path.resolve(target);
        let parent = absolute;
        const suffix: string[] = [];
        while (!fs.existsSync(parent) && parent !== path.dirname(parent)) {
          suffix.unshift(path.basename(parent));
          parent = path.dirname(parent);
        }
        try {
          const canonical = path.join(fs.realpathSync(parent), ...suffix);
          if (isPathWithin(canonical, absWorkspace)) commandEnv.CARGO_TARGET_DIR = canonical;
        } catch { /* leave an unresolved target unchanged */ }
      }
      for (const [name, value] of Object.entries(commandEnv)) {
        bwrapArgs.push("--setenv", name, value);
      }
    }

    if (networkAllowed && networkProxyDirectory) {
      bwrapArgs.push("--dir", "/tmp/nexus-network-proxy", "--ro-bind", networkProxyDirectory, "/tmp/nexus-network-proxy");
    }

    // --die-with-parent: every descendant dies with the runner. --unshare-pid plus the fresh /proc mounted above
    // keep host processes, and their /proc/<pid>/environ, out of sight.
    // Deliberately NOT --new-session: it makes bwrap its own session leader (pgid = sid = pid), so the runner's
    // killpg on cancel or deadline (REQ-AGT-109, REQ-SEC-106) no longer reaches the sandboxed command, which then
    // survives cancellation. What it would add, blocking TIOCSTI keystroke injection, is already closed by the
    // kernel default since 6.2 (dev.tty.legacy_tiocsti=0). The command keeps its controlling terminal, so
    // /dev/tty works as before.
    bwrapArgs.push("--chdir", absWorkspace, "--unshare-pid", "--die-with-parent");

    if (!options.readOnlyHost && options.customBwrapArgs && options.customBwrapArgs.length > 0) {
      if (networkAllowed && options.customBwrapArgs.includes("--share-net")) {
        if (networkProxyDirectory) fs.rmSync(networkProxyDirectory, { recursive: true, force: true });
        if (linked?.directory) fs.rmSync(linked.directory, { recursive: true, force: true });
        const reason = "Custom Bubblewrap network namespace arguments are incompatible with proxy-only network access.";
        return { command: cmd, sandboxed: false, engine: "none", warning: reason, denial: { kind: "denied", category: "network", reason } };
      }
      // A verifier hides the workspace's parents and binds the workspace again, which would bring its Git settings back writable.
      const custom = [...options.customBwrapArgs];
      const rebind = custom.findIndex((arg, index) => arg === "--bind" && path.resolve(custom[index + 2] ?? "") === absWorkspace);
      if (rebind >= 0) custom.splice(rebind + 3, 0, ...gitSettingsMounts);
      bwrapArgs.push(...custom);
    }
    // Network opt-in remains isolated; only the mounted socket connects to the host proxy.
    bwrapArgs.push("--unshare-net");

    let seccomp: ReturnType<typeof createSeccompFilterFd>;
    try {
      seccomp = (dependencies.createSeccompFilter ?? createSeccompFilterFd)(architecture);
    } catch (error) {
      const detail = String(error instanceof Error ? error.message : error).replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 240);
      const reason = `Bubblewrap seccomp filter setup failed; no command was run: ${detail}`;
      if (networkProxyDirectory) fs.rmSync(networkProxyDirectory, { recursive: true, force: true });
      if (linked?.directory) fs.rmSync(linked.directory, { recursive: true, force: true });
      return { command: cmd, sandboxed: false, engine: "none", warning: reason, denial: { kind: "unavailable", category: "engine", reason } };
    }
    bwrapArgs.push("--seccomp", String(seccompFd));

    const bridgeModulePath = fileURLToPath(new URL("./sandbox_network_bridge.js", import.meta.url));
    const bridgePath = fs.existsSync(bridgeModulePath)
      ? bridgeModulePath
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/sandbox_network_bridge.js");
    const configuredNetworkHosts = (operatorSetting("NEXUS_SANDBOX_NETWORK_ALLOWLIST") ?? "")
      .split(",").map((host) => host.trim()).filter(Boolean);
    if (networkAllowed && networkProxySocket) {
      // Both Node and the installed CLI may be under the masked home directory.
      // Expose only these files. The .mjs suffix preserves ESM without mounting package.json.
      const runtime = "/tmp/nexus-bridge-node";
      const helper = "/tmp/nexus-network-bridge.mjs";
      bwrapArgs.push("--ro-bind", process.execPath, runtime, "--ro-bind", bridgePath, helper);
      bwrapArgs.push(runtime, helper, "--inside", "/tmp/nexus-network-proxy/proxy.sock", shell, "--", "-c", cmd);
    } else {
      bwrapArgs.push(shell, "-c", cmd);
    }
    const launchArgs = networkAllowed && networkProxySocket
      ? [process.execPath, bridgePath, "--host", networkProxySocket, JSON.stringify(configuredNetworkHosts), bwrapExecutable, "--", ...bwrapArgs.slice(1)]
      : bwrapArgs;
    const cleanup = () => {
      try { seccomp.close(); } finally {
        if (networkProxyDirectory) fs.rmSync(networkProxyDirectory, { recursive: true, force: true });
        if (linked?.directory) fs.rmSync(linked.directory, { recursive: true, force: true });
      }
    };
    const hostProxyEnvironment: Record<string, string> = {};
    if (networkAllowed) {
      for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
        const value = operatorSetting(name);
        if (value) hostProxyEnvironment[name] = value;
      }
    }

    return {
      command: launchArgs.map(quoteForShell).join(" "),
      argv: [...launchArgs],
      sandboxed: true,
      engine: "bwrap",
      seccompFd: seccomp.fd,
      releaseSeccompFd: () => seccomp.close(),
      ...(networkProxyDirectory ? { networkProxyDirectory } : {}),
      cleanup,
      ...(Object.keys(hostProxyEnvironment).length ? { hostProxyEnvironment } : {}),
    };
  }

  // 2. Try Docker container isolation
  if (mode === "docker" || (mode === "auto" && sandboxModesForAuto().includes("docker") && dockerSandboxAvailable())) {
    if (networkRequested) {
      const reason = "Proxy-only network access is currently available only with Bubblewrap; Docker network opt-in is refused.";
      return { command: cmd, sandboxed: false, engine: "none", warning: reason, denial: { kind: "unavailable", category: "network", reason } };
    }
    if (options.readOnlyHost) {
      return {
        command: cmd,
        sandboxed: false,
        engine: "none",
        warning: "Read-only host confinement requires Bubblewrap with a pinned workspace descriptor; Docker path mounts are not supported.",
        denial: { kind: "unavailable", category: "engine", reason: "Read-only host confinement requires Bubblewrap with a pinned workspace descriptor; Docker path mounts are not supported." },
      };
    }
    if (!dockerAvailable() && mode === "docker") {
      return {
        command: cmd,
        sandboxed: false,
        engine: "none",
        warning: "Docker is requested but not available or daemon is not running.",
        denial: { kind: "unavailable", category: "engine", reason: "Docker is requested but not available or daemon is not running." },
      };
    }

    const image = dockerSandboxImage();
    if (!image) {
      return {
        command: cmd,
        sandboxed: false,
        engine: "none",
        warning: `${DOCKER_SANDBOX_IMAGE_SETTING} must name an image pinned by digest (name@sha256:<64 hex>); refusing to run an unpinned image.`,
        denial: { kind: "unavailable", category: "policy", reason: `${DOCKER_SANDBOX_IMAGE_SETTING} must name an image pinned by digest (name@sha256:<64 hex>); refusing to run an unpinned image.` },
      };
    }

    const dockerExecutable = resolveTrustedTool("docker");
    if (!dockerExecutable) {
      const reason = "Docker is requested but no trusted system executable is installed; no command was run.";
      return { command: cmd, sandboxed: false, engine: "none", warning: reason, denial: { kind: "unavailable", category: "engine", reason } };
    }

    // Hardened `docker run`: unprivileged host uid, no capabilities, no setuid escalation, read-only root with a
    // writable /tmp tmpfs, bounded process count, no network unless the operator opted in (same switch as bwrap).
    const networkAllowed = options.network !== false && (options.network === true || sandboxNetworkEnabled());
    const dockerArgs = [
      dockerExecutable,
      "run",
      "--rm",
      "--user", `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      ...(networkAllowed ? [] : ["--network", "none"]),
      "--pids-limit", DOCKER_PIDS_LIMIT,
      "--read-only",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m",
    ];
    // Nothing is inherited: the container starts with the scrubbed command environment only. HOME, PATH and TMPDIR
    // name host paths, so they are replaced with container paths.
    const containerEnv = { ...buildCommandEnvironment(), HOME: "/tmp", PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: "/tmp" };
    for (const [name, value] of Object.entries(containerEnv)) dockerArgs.push("--env", `${name}=${value}`);
    dockerArgs.push("-v", `${absWorkspace}:${absWorkspace}`);
    // Ancestors of the state root inside the workspace are nested bind mounts, so they cannot be renamed or removed.
    for (const dir of state.pins) dockerArgs.push("-v", `${dir}:${dir}`);
    for (const dir of gitSettings.pins) dockerArgs.push("-v", `${dir}:${dir}`);
    for (const locked of gitSettings.readOnly) dockerArgs.push("-v", `${locked}:${locked}:ro`);
    // When the workspace is HOME or above it, the bind would bring credential paths back (same hole as bwrap's
    // workspace bind, see sandboxWorkspaceOverlays). Docker mounts by destination depth, so these nested mounts sit
    // on top of the workspace mount. The docker socket and /run/user cannot lie inside a workspace bind, so they
    // need no mask here.
    const overlays = sandboxWorkspaceOverlays(absWorkspace);
    for (const dir of overlays.dirs) dockerArgs.push("--tmpfs", `${dir}:ro,nosuid,nodev,size=1m`);
    for (const file of overlays.files) dockerArgs.push("-v", `/dev/null:${file}:ro`);
    // PA-3: same task-state / socket hides as bwrap (nested tmpfs over the workspace bind).
    for (const dir of directoriesToHide(state.root, options.hideDirectories)) {
      dockerArgs.push("--tmpfs", `${dir}:ro,nosuid,nodev,size=1m`);
    }
    dockerArgs.push("-w", absWorkspace, image, "sh", "-c", cmd);

    return {
      command: dockerArgs.map(quoteForShell).join(" "),
      argv: dockerArgs,
      sandboxed: true,
      engine: "docker",
    };
  }

  return {
    command: cmd,
    sandboxed: false,
    engine: "none",
    warning: "No enforcing sandbox engine is available. Install a supported platform engine or explicitly pass --sandbox none to run unconfined.",
    denial: { kind: "unavailable", category: "engine", reason: "No enforcing sandbox engine is available. Install a supported platform engine or explicitly pass --sandbox none to run unconfined." },
  };
}
