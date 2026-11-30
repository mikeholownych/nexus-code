/**
 * HK-2: install, list, remove and verify plugin packages under `~/.config/nexus/installed-plugins/`.
 *
 * Install from a local directory or a Git URL pinned to a full commit hash. The receipt records the resolved commit
 * and tree digest so `verify` detects modified installs. No auto-update.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writePrivateFile } from "./durable_file.js";
import {
  hashPackageTree,
  loadPluginManifest,
  PLUGIN_MANIFEST_NAME,
  type PluginManifest,
  type PluginPermission,
  InvalidPluginManifestError,
  isPluginName,
} from "./plugin_manifest.js";
import { decodeStrictUtf8, parseStrictJson, readHardenedFile } from "./strict_json.js";

export const INSTALL_RECEIPT_NAME = ".nexus-install.json";
export const INSTALL_RECEIPT_VERSION = 1;

export interface PluginInstallReceipt {
  version: 1;
  name: string;
  pluginVersion: string;
  /** Absolute path for local installs; the credential-free URL for Git installs. */
  source: string;
  sourceKind: "local" | "git";
  /** Full commit hash when sourceKind is git. */
  commit?: string;
  installedAt: string;
  /** SHA-256 of the manifest bytes at install. */
  manifestSha256: string;
  /** Digest of relative path:sha256 lines for every regular file except the receipt. */
  treeDigest: string;
  permissions: PluginPermission[];
}

export class PluginInstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginInstallError";
  }
}

export function installedPluginsRoot(home = os.homedir()): string {
  return path.join(home, ".config", "nexus", "installed-plugins");
}

function receiptPath(installDir: string): string {
  return path.join(installDir, INSTALL_RECEIPT_NAME);
}

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === INSTALL_RECEIPT_NAME || entry.name === ".git") continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

/** Permissions the managed policy currently allows for plugins. Empty list means none (fail closed for install). */
export type PermissionGate = (permissions: PluginPermission[]) => string | undefined;

type InstallSource = { sourceKind: "local" } | { sourceKind: "git"; source: string; commit: string };

/**
 * Installs a plugin package directory into the install root.
 * `permissionGate` returns a refusal reason when the package's permissions exceed policy.
 */
function installPluginFromDirectory(
  sourceDir: string,
  options: { home?: string; permissionGate?: PermissionGate; now?: () => string },
  provenance: InstallSource,
): { receipt: PluginInstallReceipt; installDir: string; manifest: PluginManifest } {
  const abs = path.resolve(sourceDir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new PluginInstallError(`source is not a directory: ${abs}`);
  }
  const { manifest, sha256: manifestSha256 } = loadPluginManifest(abs);
  const refusal = options.permissionGate?.(manifest.permissions);
  if (refusal) throw new PluginInstallError(refusal);

  const root = installedPluginsRoot(options.home);
  fs.mkdirSync(root, { recursive: true });
  const installDir = path.join(root, manifest.name);
  if (fs.existsSync(installDir)) {
    throw new PluginInstallError(`plugin '${manifest.name}' is already installed at ${installDir}; remove it first`);
  }

  const stagingParent = fs.mkdtempSync(path.join(root, `.staging-${manifest.name}-`));
  const staged = path.join(stagingParent, manifest.name);
  try {
    copyDir(abs, staged);
    const { digest: treeDigest } = hashPackageTree(staged);
    const receipt: PluginInstallReceipt = {
      version: 1,
      name: manifest.name,
      pluginVersion: manifest.pluginVersion,
      source: provenance.sourceKind === "local" ? abs : provenance.source,
      sourceKind: provenance.sourceKind,
      ...(provenance.sourceKind === "git" ? { commit: provenance.commit } : {}),
      installedAt: (options.now ?? (() => new Date().toISOString()))(),
      manifestSha256,
      treeDigest,
      permissions: [...manifest.permissions],
    };
    writePrivateFile(receiptPath(staged), `${JSON.stringify(receipt, null, 2)}\n`);
    fs.renameSync(staged, installDir);
    return { receipt, installDir, manifest };
  } finally {
    fs.rmSync(stagingParent, { recursive: true, force: true });
  }
}

export function installPluginFromLocal(
  sourceDir: string,
  options: { home?: string; permissionGate?: PermissionGate; now?: () => string } = {},
): { receipt: PluginInstallReceipt; installDir: string; manifest: PluginManifest } {
  return installPluginFromDirectory(sourceDir, options, { sourceKind: "local" });
}

export function readInstallReceipt(installDir: string): PluginInstallReceipt {
  const read = readHardenedFile(receiptPath(installDir), { maxBytes: 64 * 1024 });
  if (!read) throw new PluginInstallError("install receipt is missing");
  const raw = parseStrictJson(decodeStrictUtf8(read.bytes));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PluginInstallError("install receipt is not an object");
  const r = raw as Record<string, unknown>;
  if (r.version !== 1) throw new PluginInstallError(`unsupported install receipt version ${String(r.version)}`);
  if (typeof r.name !== "string" || typeof r.pluginVersion !== "string" || typeof r.source !== "string") {
    throw new PluginInstallError("install receipt is missing required fields");
  }
  if (r.sourceKind !== "local" && r.sourceKind !== "git") throw new PluginInstallError(`install receipt sourceKind '${String(r.sourceKind)}' is not supported`);
  if (r.sourceKind === "git" && (typeof r.commit !== "string" || !/^[0-9a-f]{40}$/.test(r.commit))) {
    throw new PluginInstallError("git install receipt must include a full 40-character commit hash");
  }
  if (r.sourceKind === "local" && r.commit !== undefined) throw new PluginInstallError("local install receipt cannot include a git commit");
  if (typeof r.installedAt !== "string" || typeof r.manifestSha256 !== "string" || typeof r.treeDigest !== "string") {
    throw new PluginInstallError("install receipt is missing hash fields");
  }
  if (!Array.isArray(r.permissions)) throw new PluginInstallError("install receipt permissions must be an array");
  return {
    version: 1,
    name: r.name,
    pluginVersion: r.pluginVersion,
    source: r.source,
    sourceKind: r.sourceKind === "git" ? "git" : "local",
    installedAt: r.installedAt,
    manifestSha256: r.manifestSha256,
    treeDigest: r.treeDigest,
    permissions: r.permissions as PluginPermission[],
    ...(r.sourceKind === "git" ? { commit: r.commit as string } : {}),
  };
}

export function listInstalledPlugins(home = os.homedir()): Array<{ name: string; installDir: string; receipt: PluginInstallReceipt }> {
  const root = installedPluginsRoot(home);
  if (!fs.existsSync(root)) return [];
  const out: Array<{ name: string; installDir: string; receipt: PluginInstallReceipt }> = [];
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith(".")) continue;
    const installDir = path.join(root, name);
    if (!fs.statSync(installDir).isDirectory()) continue;
    try {
      out.push({ name, installDir, receipt: readInstallReceipt(installDir) });
    } catch {
      // Skip broken installs; verify reports them when named.
    }
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

export function removeInstalledPlugin(name: string, home = os.homedir()): string {
  if (!isPluginName(name)) throw new PluginInstallError("invalid plugin name");
  const root = path.resolve(installedPluginsRoot(home));
  const installDir = path.resolve(root, name);
  if (path.dirname(installDir) !== root) throw new PluginInstallError("plugin path escapes the installed plugins directory");
  if (!fs.existsSync(installDir)) throw new PluginInstallError(`plugin '${name}' is not installed`);
  fs.rmSync(installDir, { recursive: true, force: true });
  return installDir;
}

export type VerifyResult =
  | { ok: true; name: string; treeDigest: string }
  | { ok: false; name: string; reason: string };

/** Recomputes the tree digest and compares to the receipt. Detects modified installs. */
export function verifyInstalledPlugin(name: string, home = os.homedir()): VerifyResult {
  const installDir = path.join(installedPluginsRoot(home), name);
  if (!fs.existsSync(installDir)) return { ok: false, name, reason: "not installed" };
  let receipt: PluginInstallReceipt;
  try {
    receipt = readInstallReceipt(installDir);
  } catch (error) {
    return { ok: false, name, reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    loadPluginManifest(installDir);
  } catch (error) {
    return { ok: false, name, reason: error instanceof InvalidPluginManifestError ? error.message : String(error) };
  }
  const { digest } = hashPackageTree(installDir);
  if (digest !== receipt.treeDigest) {
    return { ok: false, name, reason: `tree digest mismatch (receipt ${receipt.treeDigest.slice(0, 12)}…, now ${digest.slice(0, 12)}…)` };
  }
  return { ok: true, name, treeDigest: digest };
}

/** Content hash helper exported for tests. */
export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Parses an HTTPS, SSH, Git, or file URL pinned to a full commit hash, or an SSH `git@host:path` URL. */
export function parseGitPluginSource(source: string): { url: string; commit: string } {
  if (source.length > 2048 || /[\u0000-\u0020\u007f]/.test(source)) throw new PluginInstallError("git source URL is invalid");
  const hashIndex = source.lastIndexOf("#");
  if (hashIndex < 0) throw new PluginInstallError("git source must be pinned to a commit hash with '#<40-hex>'");
  let url = source.slice(0, hashIndex);
  const commit = source.slice(hashIndex + 1);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new PluginInstallError("git source commit must be a full 40-character hex hash");
  if (url.startsWith("git+")) url = url.slice(4);
  if (/^git@[A-Za-z0-9.-]+:[^\s#?]+$/.test(url)) return { url, commit };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PluginInstallError("git source URL must be an HTTPS, SSH, Git, or file URL (or git@host:path)");
  }
  if (!["https:", "ssh:", "git:", "file:"].includes(parsed.protocol)) {
    throw new PluginInstallError("git source URL must use HTTPS, SSH, Git, or file protocol");
  }
  if (parsed.username || parsed.password) throw new PluginInstallError("git source URL must not contain credentials");
  if (parsed.search) throw new PluginInstallError("git source URL must not include query parameters");
  if (parsed.protocol === "file:") {
    if (parsed.hostname && parsed.hostname !== "localhost") throw new PluginInstallError("file git source must be local");
    if (!path.isAbsolute(decodeURIComponent(parsed.pathname))) throw new PluginInstallError("file git source must use an absolute path");
  } else if (!parsed.hostname || !parsed.pathname || parsed.pathname === "/") {
    throw new PluginInstallError("git source URL must include a host and repository path");
  }
  return { url, commit };
}

export function isGitPluginSource(source: string): boolean {
  return /^(?:git\+)?(?:https?:|ssh:|git:|file:)\/\//i.test(source) || /^git@[A-Za-z0-9.-]+:/i.test(source);
}

/**
 * Installs a plugin from a git URL pinned to a full commit hash.
 * Clones at the pinned commit into a temp dir, then installs from it.
 */
export function installPluginFromGit(
  source: string,
  options: { home?: string; permissionGate?: PermissionGate; now?: () => string } = {},
): { receipt: PluginInstallReceipt; installDir: string; manifest: PluginManifest } {
  const { url, commit } = parseGitPluginSource(source);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-plugin-git-"));
  const checkout = path.join(tempRoot, "checkout");
  const templates = path.join(tempRoot, "empty-templates");
  fs.mkdirSync(templates);
  const emptyConfig = path.join(tempRoot, "empty.gitconfig");
  fs.writeFileSync(emptyConfig, "", { mode: 0o600, flag: "wx" });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
  };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_EXEC_PATH", "GIT_SSH", "GIT_SSH_COMMAND"]) delete env[key];
  for (const key of Object.keys(env)) if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete env[key];
  try {
    const gitOptions = { stdio: "ignore" as const, timeout: 120_000, windowsHide: true, env };
    execFileSync("git", ["clone", "--no-checkout", `--template=${templates}`, "--", url, checkout], gitOptions);
    execFileSync("git", ["-c", `core.hooksPath=${templates}`, "-C", checkout, "checkout", "--detach", "--force", commit], gitOptions);
    const resolved = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { ...gitOptions, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
    if (resolved !== commit) throw new PluginInstallError("Git checkout did not resolve to the requested commit");
    return installPluginFromDirectory(checkout, options, { source, sourceKind: "git", commit });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}
