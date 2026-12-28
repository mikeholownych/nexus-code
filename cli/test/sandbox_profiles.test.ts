/**
 * SB-1: named permission profiles. The grammar of `--sandbox [engine]:profile`, what each profile expands to, how the
 * expansion composes with the managed-policy clamps, and the posture describer. Policies live in memory
 * (helpers/policy_enforcement.ts); the machine's own policy files are never read.
 */
import "./helpers/leak_guard.js";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { buildConfigWithPolicy, isProjectEnvKey } from "../src/config.js";
import { ApplicationCore } from "../src/core/app.js";
import { InteractiveRepl } from "../src/repl.js";
import { SidecarServer } from "../src/sidecar.js";
import { runDoctor } from "../src/doctor.js";
import { DEFAULT_CONTINUATION, type HarnessConfig } from "../src/types.js";
import { makeHome, makeRepo } from "./helpers/fixtures.js";
import { containerControlSockets, hideDirectoryFromSandbox, isBwrapAvailable, isDockerAvailable, linkedWorktreeMetadata, probeBwrapSandbox, quoteForShell, sandboxModesForAuto, sandboxNetworkEnabled, sandboxPostureInputFromConfig, sandboxStartupRefusal, sandboxWorkerEngines, sandboxWorkspaceOverlays, seatbeltCommand, setSandboxNetworkFlag, wrapSandboxedCommand, wrapSandboxedWorker } from "../src/sandbox.js";
import { once } from "node:events";
import { WorktreeManager } from "../src/worktree.js";
import { runWorktreeCommand } from "../src/worktrunk/command.js";
import { RustCoreBridge, readOnlyWorkspaceDescriptorPath, supportsReadOnlySandboxEngine } from "../src/tools.js";
import { isSafeReadOnlyCommand } from "../src/core/authority.js";
import { sandboxNetworkFlagSet, sandboxNetworkProfileValue, setSandboxNetworkProfile } from "../src/sandbox_network.js";
import { clampSandbox, clampSandboxNetwork, mergePolicies, type EffectivePolicy } from "../src/core/managed_policy.js";
import {
  PROFILE_SPECS,
  SANDBOX_PROFILE_NAMES,
  SandboxProfileError,
  describeSandboxPosture,
  expandSandboxProfile,
  parseSandboxValue,
  profileRank,
  sandboxPostureText,
  type ProfileLabel,
  type SandboxProfileName,
} from "../src/sandbox_profile.js";
import { defaultSandboxEngineForPlatform } from "../src/sandbox_profile.js";
import { buildCommandEnvironment } from "../src/command_env.js";
import { ValidationCommandManager, cleanupSandboxFromLaunchConfig } from "../src/core/validation_commands.js";
import { FAKE_SYSTEM, policyWorld, toml } from "./helpers/policy_enforcement.js";
import { onlyCodes } from "./helpers/expected_errors.js";

// Profile construction may create state even in pure command-builder tests.
const previousEnvironment = { HOME: process.env.HOME, NEXUS_STATE_DIR: process.env.NEXUS_STATE_DIR };
let suiteHome: string;
before(() => {
  suiteHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-profile-home-"));
  process.env.HOME = suiteHome;
  process.env.NEXUS_STATE_DIR = path.join(suiteHome, ".nexus");
});
after(() => {
  for (const [key, value] of Object.entries(previousEnvironment)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(suiteHome, { recursive: true, force: true });
});

const ENGINES = [undefined, "auto", "bwrap", "docker", "seatbelt"] as const;
const TAG = (key: string): string => `[policy: system ${FAKE_SYSTEM} ${key}]`;
const systemPolicy = (...lines: string[]): EffectivePolicy => policyWorld({ system: toml("[sandbox]", ...lines) }).host.managed().effective;
const POLICIES: Array<{ name: string; policy: EffectivePolicy; required: boolean; forbidNetwork: boolean }> = [
  { name: "no policy", policy: mergePolicies(), required: false, forbidNetwork: false },
  { name: "sandbox.required", policy: systemPolicy("required = true"), required: true, forbidNetwork: false },
  { name: "sandbox.forbid_network", policy: systemPolicy("forbid_network = true"), required: false, forbidNetwork: true },
  { name: "required + forbid_network", policy: systemPolicy("required = true", "forbid_network = true"), required: true, forbidNetwork: true },
];

describe("grammar of --sandbox [engine]:profile", () => {
  test("sandbox defaults to the native enforcing engine and has no implicit unconfined platform", () => {
    assert.equal(defaultSandboxEngineForPlatform("linux"), "bwrap");
    assert.equal(defaultSandboxEngineForPlatform("darwin"), "seatbelt");
    assert.equal(defaultSandboxEngineForPlatform("win32"), undefined);
  });

  test("every valid form parses to its engine and profile; legacy values set no profile", () => {
    assert.deepEqual(parseSandboxValue(undefined), {});
    assert.deepEqual(parseSandboxValue(true), { engine: "auto" });
    assert.deepEqual(parseSandboxValue("none"), { engine: "none" });
    for (const engine of ["auto", "bwrap", "docker", "seatbelt"] as const) assert.deepEqual(parseSandboxValue(engine), { engine });
    for (const profile of SANDBOX_PROFILE_NAMES) {
      assert.deepEqual(parseSandboxValue(profile), { profile });
      for (const engine of ["auto", "bwrap", "docker", "seatbelt"] as const) {
        if (engine === "docker" && profile === ":read-only") continue;
        assert.deepEqual(parseSandboxValue(`${engine}${profile}`), { engine, profile });
      }
    }
  });

  test("Seatbelt engine spelling is normalized before selecting the sandbox", () => {
    const expanded = expandSandboxProfile({ sandbox: " Seatbelt " }, false);
    assert.equal(expanded.options.sandbox, "seatbelt");
  });

  test("hostile and malformed values are refused, never read as an engine or as unconfined", () => {
    const hostile = [
      "", " ", ":", ":full-access", ":danger-full-access", ":none", "none:workspace", ":unconfined", ":WORKSPACE", ":Workspace", "BWRAP:workspace",
      " :workspace", ":workspace ", ":workspace\n", "\t:network", ":workspace,auto", ":workspace:network", ":network:workspace", "workspace", "read-only", "network",
      "：workspace", "꞉network", ":work​space", "../x", ":../x", ":workspace/../network", ":network;rm -rf /", ":network --yes", `:${"a".repeat(4096)}`,
      `${":workspace".padEnd(33, " ")}`, "bwrap:", "auto:", "docker:read-only", "podman:workspace", ":read_only", ":readonly", ":net", "NONE", " none ", "on", "off", "true", "1",
    ];
    for (const value of hostile) {
      assert.throws(() => parseSandboxValue(value), SandboxProfileError, `accepted ${JSON.stringify(value.slice(0, 40))}`);
    }
    for (const value of [1, {}, [":network"], null, false] as unknown[]) {
      assert.throws(() => parseSandboxValue(value as any), SandboxProfileError, `accepted ${JSON.stringify(value)}`);
    }
    // The refusal lists what is valid and never echoes an oversized value in full.
    const message = (() => { try { parseSandboxValue(`:${"a".repeat(4096)}`); return ""; } catch (error) { return (error as Error).message; } })();
    assert.match(message, /Valid values: auto, bwrap, docker, seatbelt, none, or /);
    assert.ok(message.length < 400, `message is ${message.length} chars`);
    assert.match((() => { try { parseSandboxValue("docker:read-only"); return ""; } catch (error) { return (error as Error).message; } })(), /Docker does not provide Nexus read-only command confinement/);
  });
});

test("sandbox posture input is derived once from resolved config and doctor overrides", () => {
  const previousFlag = sandboxNetworkFlagSet();
  const previousProfile = sandboxNetworkProfileValue();
  try {
    setSandboxNetworkFlag(false);
    setSandboxNetworkProfile(true);
    const config = {
      sandbox: "auto",
      approvalMode: "review",
      sandboxProfile: ":network",
    } as HarnessConfig;
    assert.deepEqual(sandboxPostureInputFromConfig(config), {
      sandbox: "auto",
      readOnly: false,
      network: true,
      profile: ":network",
    });
    assert.deepEqual(sandboxPostureInputFromConfig({ ...config, approvalMode: "read-only" }, { source: "configured setting" }), {
      sandbox: "auto",
      readOnly: true,
      network: true,
      profile: ":network",
      source: "configured setting",
    });
    assert.deepEqual(sandboxPostureInputFromConfig(undefined, { sandboxFallback: "bwrap", readOnly: true }), {
      sandbox: "bwrap",
      readOnly: true,
      network: true,
    });
  } finally {
    setSandboxNetworkFlag(previousFlag);
    setSandboxNetworkProfile(previousProfile);
  }
});

test("resolved configuration enables its native sandbox by default and preserves explicit opt-out", () => {
  const base = { endpoint: "http://127.0.0.1:1/v1", model: "fixture" };
  const config = buildConfigWithPolicy(base, mergePolicies());
  assert.equal(config.sandbox, defaultSandboxEngineForPlatform(process.platform));
  assert.equal(buildConfigWithPolicy({ ...base, sandbox: "none" }, mergePolicies()).sandbox, "none");
});

test("Seatbelt builds a bounded platform invocation and defaults to no network", () => {
  const argv = seatbeltCommand("echo ok", "/tmp/workspace", { network: false });
  assert.equal(argv[0], "/usr/bin/sandbox-exec");
  assert.equal(argv[1], "-p");
  assert.match(argv[2], /\(deny file-write\*\)/);
  assert.deepEqual(argv[2].match(/.*signal.*/g), ["(allow signal (target same-sandbox))"], "a worker can end its own commands and nothing else");
  assert.doesNotMatch(argv[2], /\(allow file-read\*\)/, "read access is granted only to explicit roots");
  assert.match(argv[2], /\(allow file-read\* \(literal "\/"\)\)/, "macOS process startup may inspect only the root directory vnode");
  assert.doesNotMatch(argv[2], /\(allow file-read\* \(subpath "\/"\)\)/, "root metadata permission must not grant recursive host reads");
  assert.ok(argv[2].includes(`(allow file-read* (literal "${fs.realpathSync("/bin/sh")}"))`), "only the selected shell binary gets a canonical startup read grant");
  assert.ok(argv[2].includes('(allow file-read* (literal "/bin/sh"))'), "the selected shell pathname itself is readable when it is a platform symlink");
  assert.match(argv[2], /\(allow file-write\* \(literal "\/dev\/null"\)\)/, "shell redirection may write only to the null device outside the workspace");
  assert.doesNotMatch(argv[2], /\(allow file-write\* \(subpath "\/dev"\)\)/, "device write access must remain limited to /dev/null");
  assert.match(argv[2], /\(allow file-read\* \(subpath "\/tmp\/workspace"\)\)/);
  assert.match(argv[2], /\(allow file-read\* \(subpath "\/usr\/bin"\)\)/);
  assert.match(argv[2], /\(allow file-write\* \(subpath "\/tmp\/workspace"\)\)/);
  assert.doesNotMatch(argv[2], /\(allow network\*/);
  assert.equal(argv[3], "/bin/sh");
  assert.deepEqual(argv.slice(4), ["-c", "echo ok"]);
});

test("Seatbelt does not grant access to shared host temporary directories", () => {
  const profile = seatbeltCommand("echo ok", "/tmp/workspace", { network: false })[2];
  for (const sharedTemp of ["/private/tmp", "/private/var/tmp", "/private/var/folders"]) {
    assert.equal(profile.includes(`(allow file-read* (subpath "${sharedTemp}"))`), false, `${sharedTemp} is not readable`);
    assert.equal(profile.includes(`(allow file-write* (subpath "${sharedTemp}"))`), false, `${sharedTemp} is not writable`);
  }
});

test("Seatbelt denies a linked worktree's Git directory after every grant that could hold it", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-linked-")));
  try {
    const [repo, linked] = [path.join(root, "repo"), path.join(root, "linked")];
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
    fs.mkdirSync(repo);
    git("init", "-q");
    git("commit", "-qm", "init", "--allow-empty");
    git("worktree", "add", "-q", linked);
    const rules = seatbeltCommand("true", linked, { network: false })[2].split("\n");
    const deny = rules.indexOf(`(deny file-read-data (require-all (subpath "${path.join(repo, ".git")}") (require-not (subpath "${linked}"))))`);
    assert.ok(deny > rules.indexOf('(allow file-read* (subpath "/usr/local"))'));
    assert.equal(rules.slice(deny).some((rule) => rule.startsWith("(allow file-read")), false, "the last matching rule decides");
    assert.doesNotMatch(seatbeltCommand("true", repo, { network: false })[2], /file-read-data/, "a main checkout reads its own settings");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Bubblewrap availability never executes a PATH-supplied binary", () => {
  const previousPath = process.env.PATH;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-bwrap-path-probe-"));
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "workspace");
  const marker = path.join(root, "executed");
  const fakeBwrap = path.join(bin, "bwrap");
  fs.mkdirSync(bin);
  fs.mkdirSync(workspace);
  fs.writeFileSync(fakeBwrap, "#!/bin/sh\nprintf invoked > \"$NEXUS_TEST_BWRAP_MARKER\"\nexit 0\n", { mode: 0o700 });
  process.env.PATH = bin;
  process.env.NEXUS_TEST_BWRAP_MARKER = marker;
  let wrapped: ReturnType<typeof wrapSandboxedCommand> | undefined;
  try {
    isBwrapAvailable();
    wrapped = wrapSandboxedCommand("true", workspace, { mode: "bwrap" });
    assert.equal(fs.existsSync(marker), false, "sandbox startup must not run a workspace or PATH-controlled bwrap");
    if (wrapped.sandboxed) {
      assert.equal(fs.realpathSync(wrapped.argv![0]), wrapped.argv![0]);
      assert.equal(fs.statSync(wrapped.argv![0]).uid, 0, "the sandbox launcher must come from a root-owned system path");
    }
  } finally {
    wrapped?.cleanup?.();
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    delete process.env.NEXUS_TEST_BWRAP_MARKER;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Docker availability never executes a PATH-supplied binary", () => {
  const priorPath = process.env.PATH;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-fake-docker-path-"));
  const marker = path.join(directory, "executed");
  fs.writeFileSync(path.join(directory, "docker"), `#!/bin/sh\nprintf executed > ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o700 });
  try {
    process.env.PATH = directory;
    isDockerAvailable();
    assert.equal(fs.existsSync(marker), false, "availability must not execute a Docker binary selected from PATH");
  } finally {
    if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Seatbelt resolves workspace symlinks before granting the workspace subtree", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-canonical-workspace-")));
  const target = path.join(root, "target");
  const alias = path.join(root, "alias");
  fs.mkdirSync(target);
  fs.symlinkSync(target, alias, "dir");
  try {
    const profile = seatbeltCommand("true", alias, { network: false })[2];
    const canonicalTarget = fs.realpathSync(target);
    assert.ok(profile.includes(`(allow file-read* (subpath "${canonicalTarget}"))`));
    assert.equal(profile.includes(`(allow file-read* (subpath "${alias}"))`), false);
    for (const protectedPath of [canonicalTarget, fs.realpathSync("/bin/sh")]) {
      let parent = path.dirname(protectedPath);
      while (parent !== path.dirname(parent)) {
        assert.ok(profile.includes(`(allow file-read-metadata (literal "${parent}"))`), `${parent} metadata is needed to traverse the selected path`);
        parent = path.dirname(parent);
      }
    }
    assert.doesNotMatch(profile, /\(allow file-read-metadata\s+\(vnode-type DIRECTORY\)\)/, "directory metadata grants remain path-specific");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt limits writable device access to /dev/null", () => {
  const writable = seatbeltCommand("echo ok", "/tmp/workspace", { network: false })[2];
  assert.ok(writable.includes('(allow file-write* (literal "/dev/null"))'));
  assert.doesNotMatch(writable, /\(allow file-write\* \(subpath "\/dev"\)\)/);

  const readOnly = seatbeltCommand("cat README.md", "/tmp/workspace", { readOnlyHost: true, workspaceFd: 9 })[2];
  assert.equal(readOnly.includes('(allow file-write* (literal "/dev/null"))'), false);
});

test("Seatbelt can admit an installed worker executable without reopening its home directory", () => {
  const previousHome = process.env.HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-worker-profile-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const workerPath = path.join(home, ".local", "lib", "nexus", "1.4.0", "lib", "core", "harness-core");
  fs.mkdirSync(path.dirname(workerPath), { recursive: true });
  fs.mkdirSync(workspace);
  fs.writeFileSync(workerPath, "worker", { mode: 0o700 });
  process.env.HOME = home;
  try {
    const profile = seatbeltCommand("true", workspace, { network: false, readOnlyPaths: [workerPath] })[2];
    const resolvedWorker = fs.realpathSync(workerPath);
    assert.ok(profile.includes(`(allow file-read* (literal "${resolvedWorker}"))`));
    assert.ok(profile.includes(`(allow file-read-metadata (literal "${path.dirname(resolvedWorker)}"))`));
    assert.equal(profile.includes(`(allow file-read* (subpath "${path.join(home, ".local")}"))`), false);
    assert.equal(profile.includes(`(allow file-write* (literal "${resolvedWorker}"))`), false);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt can re-admit read-only dependency directories below a masked checkout", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-readonly-dependency-"));
  const checkout = path.join(root, "checkout");
  const dependency = path.join(checkout, "node_modules", "dep");
  const workspace = path.join(root, "scratch", "head");
  fs.mkdirSync(dependency, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  try {
    const profile = seatbeltCommand("true", workspace, { network: false, hideDirectories: [checkout], readOnlyDirectories: [dependency] })[2];
    const denied = `(deny file-read* (subpath "${fs.realpathSync(checkout)}"))`;
    const canonicalDependency = fs.realpathSync(dependency);
    const writeDenied = `(deny file-write* (subpath "${canonicalDependency}"))`;
    const readAllowed = `(allow file-read* (subpath "${canonicalDependency}"))`;
    assert.ok(profile.includes(denied), "the source checkout stays hidden");
    assert.ok(profile.includes(writeDenied), "the dependency write denial exists");
    assert.ok(profile.indexOf(writeDenied) < profile.indexOf(readAllowed), "read-only dependency access follows a write denial");
    assert.ok(profile.includes(readAllowed), "only the linked dependency subtree is re-admitted for reads");
    assert.ok(profile.lastIndexOf(readAllowed) > profile.lastIndexOf(denied), "the verified dependency exception remains after the checkout mask");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt does not re-admit a hard mask nested inside a verifier dependency exception", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-nested-hard-mask-"));
  const checkout = path.join(root, "checkout");
  const dependency = path.join(checkout, "node_modules", "dep");
  const hiddenToken = path.join(dependency, ".nexus", "sidecar-token");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(hiddenToken, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  hideDirectoryFromSandbox(hiddenToken);
  try {
    const profile = seatbeltCommand("true", workspace, {
      network: false,
      hideDirectories: [checkout],
      readOnlyDirectories: [dependency],
    })[2];
    const dependencyGrant = `(allow file-read* (subpath "${fs.realpathSync(dependency)}"))`;
    const hiddenDeny = `(deny file-read* (subpath "${fs.realpathSync(hiddenToken)}"))`;
    assert.ok(profile.lastIndexOf(hiddenDeny) > profile.lastIndexOf(dependencyGrant), "nested registered secrets stay denied after a verifier subtree grant");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt keeps explicitly hidden paths denied after read-only HOME mounts", () => {
  const previousHome = process.env.HOME;
  const previousState = process.env.NEXUS_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-hidden-home-path-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const hidden = path.join(home, ".cargo", "private-token-cache");
  fs.mkdirSync(hidden, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  process.env.HOME = home;
  process.env.NEXUS_STATE_DIR = path.join(root, "state");
  try {
    const profile = seatbeltCommand("true", workspace, { network: false, hideDirectories: [hidden] })[2];
    const homeGrant = `(allow file-read* (subpath "${path.join(home, ".cargo")}"))`;
    const hiddenReadDeny = `(deny file-read* (subpath "${fs.realpathSync(hidden)}"))`;
    const hiddenWriteDeny = `(deny file-write* (subpath "${fs.realpathSync(hidden)}"))`;
    assert.ok(profile.indexOf(homeGrant) >= 0, "the Cargo toolchain remains available");
    assert.ok(profile.lastIndexOf(hiddenReadDeny) > profile.lastIndexOf(homeGrant), "hidden reads stay denied after Cargo is admitted");
    assert.ok(profile.lastIndexOf(hiddenWriteDeny) > profile.lastIndexOf(homeGrant), "hidden writes stay denied after Cargo is admitted");
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousState === undefined) delete process.env.NEXUS_STATE_DIR; else process.env.NEXUS_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt worker executes the canonical installed path admitted by its profile", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-worker path-"));
  const installed = path.join(root, "installed");
  const alias = path.join(root, "alias");
  const workspace = path.join(root, "workspace");
  const workerPath = path.join(alias, "harness-core");
  fs.mkdirSync(installed);
  fs.mkdirSync(workspace);
  const lexicalWorker = path.join(installed, "harness-core");
  fs.writeFileSync(lexicalWorker, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const canonicalWorker = fs.realpathSync(lexicalWorker);
  fs.symlinkSync(installed, alias, "dir");
  let launch: ReturnType<typeof wrapSandboxedWorker> | undefined;
  try {
    launch = wrapSandboxedWorker(workerPath, [], workspace, {
      engines: ["seatbelt"],
      network: false,
      sandboxDependencies: {
        seatbeltAvailable: () => true,
        createSeatbeltTempDirectory: () => fs.mkdtempSync(path.join(root, "sandbox-temp-")),
      },
    });
    assert.equal(launch.sandboxed, true, launch.warning);
    assert.equal(launch.engine, "seatbelt");
    assert.ok(launch.args);
    assert.ok(launch.args[1]?.includes(`(allow file-read* (literal "${canonicalWorker}"))`), "the profile admits the canonical worker path");
    assert.ok(launch.args.at(-1)?.includes(canonicalWorker), "the shell executes the same canonical worker path");
    assert.ok(!launch.args.at(-1)?.includes(workerPath), "the shell does not execute the unadmitted alias");
  } finally {
    launch?.cleanup?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto command selection falls back to Docker when Bubblewrap cannot confine a process", {
  skip: process.platform !== "linux",
}, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sandbox-auto-fallback-"));
  try {
    const wrapped = wrapSandboxedCommand("true", root, { mode: "auto", network: false }, {
      bwrapSandboxAvailable: () => false,
      dockerSandboxAvailable: () => true,
      dockerAvailable: () => true,
      resolveTrustedSystemTool: (name) => name === "docker" ? "/usr/bin/docker" : undefined,
    });
    assert.equal(wrapped.sandboxed, true, wrapped.warning);
    assert.equal(wrapped.engine, "docker");
    assert.equal(wrapped.argv?.[0], "/usr/bin/docker");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a Bubblewrap probe setup failure is treated as unavailable so auto can continue to Docker", () => {
  let allocationAttempted = false;
  const availableBwrap = {
    resolveTrustedBwrap: () => "/usr/bin/bwrap",
    bwrapAvailable: () => true,
    createProbeRoot: () => {
      allocationAttempted = true;
      throw new Error("no writable probe directory");
    },
  };
  assert.equal(probeBwrapSandbox(availableBwrap), false);
  assert.equal(allocationAttempted, true, "the injected usable Bubblewrap reaches the failing setup step");
});

test("Seatbelt shell command encodes its complete literal invocation", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-argv-"));
  try {
    const wrapped = wrapSandboxedCommand("printf '%s' value", workspace, { mode: "seatbelt" }, {
      seatbeltAvailable: () => true,
      createSeatbeltTempDirectory: () => fs.mkdtempSync(path.join(workspace, "temp-")),
    });
    try {
      assert.ok(wrapped.argv, wrapped.warning);
      // Use the shell only to parse the vector. The sandbox and its payload remain arguments to printf.
      const parsed = spawnSync("/bin/sh", ["-c", `set -- ${wrapped.command}; printf '%s\\0' "$@"`], { encoding: "utf8" });
      assert.ifError(parsed.error);
      assert.equal(parsed.status, 0, parsed.stderr);
      assert.deepEqual(parsed.stdout.split("\0"), [...wrapped.argv, ""]);
    } finally { wrapped.cleanup?.(); }
  } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
});

test("Seatbelt temporary-directory allocation failures refuse commands and workers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-temp-failure-"));
  const dependencies = {
    seatbeltAvailable: () => true,
    createSeatbeltTempDirectory: () => { throw new Error("temp directory unavailable"); },
  };
  try {
    const command = wrapSandboxedCommand("true", root, { mode: "seatbelt" }, dependencies);
    assert.equal(command.sandboxed, false);
    assert.match(command.warning ?? "", /could not allocate its temporary policy directory/);
    assert.equal(command.denial?.category, "engine");

    const worker = wrapSandboxedWorker(process.execPath, [], root, {
      engines: ["seatbelt"],
      network: false,
      sandboxDependencies: dependencies,
    });
    assert.equal(worker.sandboxed, false);
    assert.match(worker.warning ?? "", /could not allocate its temporary policy directory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("trusted inspection reports the active managed worktree HEAD without revealing the repository config", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-managed-")));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const repo = path.join(root, "repository");
  const operatorHome = path.join(root, "operator");
  fs.mkdirSync(repo);
  fs.mkdirSync(operatorHome);
  try {
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Fixture");
    git(repo, "config", "user.email", "fixture@example.test");
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "commit", "--allow-empty", "-qm", "start");
    const managed = new WorktreeManager(repo).createWorktree("linked-check");
    git(repo, "config", "nexus.privateFixture", "config-sentinel");
    fs.writeFileSync(path.join(managed.worktreePath, "task.txt"), "linked change");
    git(managed.worktreePath, "add", "task.txt");
    git(managed.worktreePath, "commit", "-qm", "linked change");
    const expected = git(managed.worktreePath, "rev-parse", "--verify", "HEAD");
    assert.notEqual(expected, git(repo, "rev-parse", "HEAD"));
    const listed = runWorktreeCommand(["list", "--json"], { cwd: managed.worktreePath, home: operatorHome, readOnly: true });
    assert.equal(listed.success, true, listed.output);
    const active = JSON.parse(listed.output).items.find((item: { current: boolean }) => item.current);
    assert.equal(active.branch, managed.branch);
    assert.equal(active.head, expected);
    assert.doesNotMatch(listed.output, /config-sentinel/);
    if (process.platform === "darwin") {
      const config = path.join(repo, ".git", "config");
      const launch = wrapSandboxedCommand(`cat task.txt && cat ${quoteForShell(config)}`, managed.worktreePath, { mode: "seatbelt" });
      try {
        assert.equal(launch.sandboxed, true, launch.warning);
        assert.ok(launch.argv);
        const attempt = spawnSync(launch.argv[0], launch.argv.slice(1), {
          cwd: managed.worktreePath, encoding: "utf8", timeout: 5000,
        });
        assert.ifError(attempt.error);
        assert.equal(attempt.stdout, "linked change");
        assert.notEqual(attempt.status, 0);
        assert.match(attempt.stderr, /not permitted|permission denied/i);
        assert.doesNotMatch(attempt.stdout, /config-sentinel/);
      } finally { launch.cleanup?.(); }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("retiring a native Seatbelt worker stops the core behind the shell and removes its private temp", {
  skip: process.platform !== "darwin", timeout: 15_000,
}, async (t) => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-retirement-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const pidFile = path.join(workspace, "seatbelt-worker.pid");
  const tempFile = path.join(workspace, "seatbelt-worker.temp");
  const coreFixture = path.join(workspace, "seatbelt-core");
  fs.writeFileSync(coreFixture, [
    "#!/bin/sh", 'trap "" TERM', 'echo "$$" > seatbelt-worker.pid',
    'echo "$TMPDIR" > seatbelt-worker.tmp && mv seatbelt-worker.tmp seatbelt-worker.temp', 'while read -r unused; do :; done', 'exec /bin/sleep 60',
  ].join("\n"), { mode: 0o700 });
  const bridge = new RustCoreBridge(workspace, "/bin/sh", coreFixture, false, false, "seatbelt");
  try {
    const worker = bridge as unknown as {
      channels: { primary: { refusal?: string } };
      ensureRpcDaemon(channel: { refusal?: string }): import("node:child_process").ChildProcess | null;
      retireRpcWorker(channel: { refusal?: string }, child: import("node:child_process").ChildProcess, reason: string): void;
    };
    const channel = worker.channels.primary;
    const child = worker.ensureRpcDaemon(channel);
    assert.ok(child, channel.refusal);
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(tempFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    const corePid = Number(fs.readFileSync(pidFile, "utf8").trim());
    const tempDir = fs.readFileSync(tempFile, "utf8").trim();
    assert.ok(Number.isSafeInteger(corePid) && corePid > 0);
    assert.ok(fs.existsSync(tempDir));
    const closed = once(child, "close");
    worker.retireRpcWorker(channel, child, "fixture retirement");
    await closed;
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(corePid)], { encoding: "utf8" });
    assert.ifError(state.error);
    assert.ok(state.status === 1 || state.stdout.trim().startsWith("Z"), "retired core is no longer running");
    assert.equal(fs.existsSync(tempDir), false);
  } finally { await bridge.shutdown(); }
});

test("Seatbelt worker can launch from an installed path outside the workspace on macOS", {
  skip: process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec"),
  timeout: 10_000,
}, () => {
  const previousHome = process.env.HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-installed-worker-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const workerPath = path.join(home, ".local", "lib", "nexus", "1.4.0", "lib", "core", "harness-core");
  fs.mkdirSync(path.dirname(workerPath), { recursive: true });
  fs.mkdirSync(workspace);
  fs.writeFileSync(workerPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  process.env.HOME = home;
  let launch: ReturnType<typeof wrapSandboxedWorker> | undefined;
  try {
    launch = wrapSandboxedWorker(workerPath, [], workspace, { engines: ["seatbelt"], network: false });
    assert.equal(launch.sandboxed, true, launch.warning);
    assert.ok(launch.command && launch.args);
    const result = spawnSync(launch.command, launch.args, { cwd: workspace, encoding: "utf8", timeout: 8_000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  } finally {
    launch?.cleanup?.();
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt masks canonical credential paths when HOME is a symlink workspace", () => {
  const previousHome = process.env.HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-symlink-home-"));
  const canonicalHome = path.join(root, "real-home");
  const homeAlias = path.join(root, "home-alias");
  fs.mkdirSync(canonicalHome);
  fs.symlinkSync(canonicalHome, homeAlias, "dir");
  process.env.HOME = homeAlias;
  try {
    const profile = seatbeltCommand("true", homeAlias, { network: false })[2];
    const resolvedHome = fs.realpathSync(homeAlias);
    const credentialRoots = [homeAlias, resolvedHome];
    for (const protectedPath of credentialRoots.flatMap((home) => [path.join(home, ".config"), path.join(home, ".config", "nexus")])) {
      assert.ok(profile.includes(`(deny file-read* (subpath "${protectedPath}"))`), `${protectedPath} stays unreadable`);
      assert.ok(profile.includes(`(deny file-write* (subpath "${protectedPath}"))`), `${protectedPath} stays unwritable`);
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt read-only host mode grants no filesystem writes", () => {
  const argv = seatbeltCommand("touch marker", "/tmp/workspace", { network: true, readOnlyHost: true, workspaceFd: 9 });
  assert.doesNotMatch(argv[2], /\(allow file-write\* \(subpath/);
  assert.doesNotMatch(argv[2], /\(allow file-write\* \(subpath "\/private\/tmp"\)/);
  assert.doesNotMatch(argv[2], /\(allow network\*/);
  assert.match(argv[2], /\(deny file-write\*\)/);
});

test("Seatbelt read-only host mode allows reads only from the workspace and system runtime", () => {
  assert.throws(() => seatbeltCommand("cat README.md", "/tmp/workspace", { readOnlyHost: true }), /inherited pinned workspace descriptor/);
  const argv = seatbeltCommand("cat README.md", "/tmp/workspace with space", { readOnlyHost: true, workspaceFd: 9 });
  const profile = argv[2];
  assert.deepEqual(argv.slice(4), ["-c", "cd /dev/fd/3 && cat README.md"]);
  assert.doesNotMatch(profile, /\(allow file-read\*\)/);
  const allowedReadRoots = [...profile.matchAll(/\(allow file-read\* \(subpath "([^"]+)"\)\)/g)].map((match) => match[1]);
  assert.deepEqual(allowedReadRoots, ["/System/Library", "/usr/bin", "/usr/lib", "/usr/libexec", "/bin", "/sbin", "/dev", "/dev/fd/3"]);
  assert.equal(allowedReadRoots.includes(process.env.HOME || os.homedir()), false);
});

test("Seatbelt masks Nexus state, registered token directories, and credentials inside the workspace", () => {
  const previousHome = process.env.HOME;
  const previousState = process.env.NEXUS_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-mask-"));
  const home = path.join(root, "home");
  const state = path.join(home, ".nexus");
  const socket = path.join(root, "runtime", "nexus-socket");
  fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local", "share", "keyrings"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  fs.mkdirSync(path.join(home, ".cache"), { recursive: true });
  fs.mkdirSync(path.join(home, ".cache", "pip"), { recursive: true });
  const nexusConfig = path.join(home, ".config", "nexus");
  fs.mkdirSync(path.join(home, ".cargo"), { recursive: true });
  fs.writeFileSync(path.join(home, ".cargo", "credentials.toml"), "token = 'workspace-secret'");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(socket, { recursive: true });
  process.env.HOME = home;
  process.env.NEXUS_STATE_DIR = state;
  hideDirectoryFromSandbox(socket);
  try {
    const profile = seatbeltCommand("true", home, { network: true })[2];
    for (const hiddenPath of [
      state,
      socket,
      path.join(home, ".ssh"),
      nexusConfig,
      path.join(home, ".local"),
      path.join(home, ".cache"),
      path.join(home, ".cargo", "credentials.toml"),
    ]) {
      const pathCandidates = [hiddenPath];
      // Absent protected paths remain lexical masks.
      pathCandidates.push(onlyCodes(["ENOENT", "ENOTDIR"], () => fs.realpathSync(hiddenPath), hiddenPath));
      const profilePath = pathCandidates.find((candidate) => profile.includes(`(deny file-read* (subpath "${candidate}"))`));
      assert.ok(profilePath, `${hiddenPath} is unreadable`);
      assert.ok(profile.includes(`(deny file-write* (subpath "${profilePath}"))`), `${profilePath} is unwritable`);
      assert.ok(profile.indexOf(`(deny file-read* (subpath "${profilePath}"))`) > profile.indexOf(`(allow file-read* (subpath "${home}"))`), `${profilePath} denial follows the workspace read grant`);
      assert.ok(profile.indexOf(`(deny file-write* (subpath "${profilePath}"))`) > profile.indexOf(`(allow file-write* (subpath "${home}"))`), `${profilePath} denial follows the workspace write grant`);
    }
    for (const safePath of [path.join(home, ".local", "bin"), path.join(home, ".cache", "pip")]) {
      assert.ok(profile.lastIndexOf(`(allow file-read* (subpath "${safePath}"))`) > profile.lastIndexOf(`(deny file-read* (subpath "${path.dirname(safePath)}"))`), `${safePath} remains readable after the broader deny`);
    }
    const cargoAllow = `(allow file-read* (subpath "${path.join(home, ".cargo")}"))`;
    const cargoCredentialDeny = `(deny file-read* (subpath "${path.join(home, ".cargo", "credentials.toml")}"))`;
    assert.ok(profile.lastIndexOf(cargoCredentialDeny) > profile.lastIndexOf(cargoAllow), "Cargo credentials stay denied after its admitted toolchain root");
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousState === undefined) delete process.env.NEXUS_STATE_DIR; else process.env.NEXUS_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt can launch with the generated profile on the hosted macOS runner", {
  skip: process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec"),
}, () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-profile-probe-"));
  const run = (profile: string) => spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/true"], {
    cwd: workspace,
    encoding: "utf8",
    timeout: 10_000,
    env: buildCommandEnvironment(),
  });
  try {
    const plainResult = spawnSync("/usr/bin/true", [], { cwd: workspace, encoding: "utf8", timeout: 10_000, env: buildCommandEnvironment() });
    const allowDefaultResult = run("(version 1)\n(allow default)");
    const minimal = [
      "(version 1)",
      "(deny default)",
      "(allow process*)",
      '(allow file-read* (subpath "/usr/bin"))',
      '(allow file-read* (subpath "/usr/lib"))',
      '(allow file-read* (subpath "/System/Library"))',
      '(allow file-read* (subpath "/dev"))',
    ].join("\n");
    const minimalResult = run(minimal);
    const profile = seatbeltCommand("true", workspace, { network: false })[2];
    const generatedResult = run(profile);
    const describe = (result: ReturnType<typeof spawnSync>) => ({
      status: result.status,
      error: result.error?.message,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
    });
    const profileVariants = [
      ["deny-default", "(version 1)\n(deny default)"],
      ["deny-default-process-star", "(version 1)\n(deny default)\n(allow process*)"],
      ["deny-default-process-exec", "(version 1)\n(deny default)\n(allow process-exec)"],
      ["deny-default-process-fork", "(version 1)\n(deny default)\n(allow process-fork)"],
      ["process-exec-and-usr-bin-read", '(version 1)\n(deny default)\n(allow process-exec)\n(allow file-read* (subpath "/usr/bin"))'],
      ["process-exec-and-usr-bin-usr-lib-read", '(version 1)\n(deny default)\n(allow process-exec)\n(allow file-read* (subpath "/usr/bin"))\n(allow file-read* (subpath "/usr/lib"))'],
      ["process-exec-and-all-system-reads", minimal.replace("(allow process*)", "(allow process-exec)")],
      ["process-exec-fork-system-reads-root-literal", `${minimal.replace("(allow process*)", "(allow process-exec)\n(allow process-fork)")}\n(allow file-read* (literal "/"))`],
      ["process-exec-fork-system-reads-root-literal-loader-sysctls", `${minimal.replace("(allow process*)", "(allow process-exec)\n(allow process-fork)")}\n(allow file-read* (literal "/"))\n(allow sysctl-read (sysctl-name "security.mac.lockdown_mode_state"))\n(allow sysctl-read (sysctl-name "kern.bootargs"))`],
      ["process-exec-fork-system-reads-root-literal-workspace", `${minimal.replace("(allow process*)", "(allow process-exec)\n(allow process-fork)")}\n(allow file-read* (literal "/"))\n(allow file-read* (subpath "${workspace}"))`],
    ] as const;
    const variantResults = profileVariants.map(([name, value]) => ({ name, ...describe(run(value)) }));
    const results = {
      plain: describe(plainResult),
      allowDefault: describe(allowDefaultResult),
      minimal: describe(minimalResult),
      generated: describe(generatedResult),
      variants: variantResults,
    };
    assert.deepEqual(
      [plainResult.status, allowDefaultResult.status, generatedResult.status],
      [0, 0, 0],
      `plain, allow-default, and generated profile launch results: ${JSON.stringify(results)}`,
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("Seatbelt enforces workspace access and denies receipt-key and state paths at runtime", {
  skip: process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec"),
}, () => {
  const previousHome = process.env.HOME;
  const previousState = process.env.NEXUS_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-runtime-"));
  const home = path.join(root, "home");
  const state = path.join(home, ".nexus");
  const receiptKey = path.join(home, ".config", "nexus", "receipt.key");
  const configEnv = path.join(home, ".config", "nexus", "config.env");
  const cargoCredentials = path.join(home, ".cargo", "credentials.toml");
  const tokenDirectory = path.join(home, ".cargo", "sidecar-token");
  const keyringFile = path.join(home, ".local", "share", "keyrings", "login.keyring");
  const cacheCredential = path.join(home, ".cache", "credential-cache");
  const localTool = path.join(home, ".local", "bin", "safe-tool");
  const pipCache = path.join(home, ".cache", "pip", "safe-cache");
  fs.mkdirSync(home);
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "sentinel"), "state-secret");
  fs.mkdirSync(path.dirname(configEnv), { recursive: true });
  fs.writeFileSync(configEnv, "API_KEY=cloud-secret\n");
  fs.mkdirSync(path.dirname(cargoCredentials), { recursive: true });
  fs.writeFileSync(cargoCredentials, "token = 'cargo-secret'\n");
  fs.mkdirSync(tokenDirectory, { recursive: true });
  fs.writeFileSync(path.join(tokenDirectory, "token"), "sidecar-token-secret");
  hideDirectoryFromSandbox(tokenDirectory);
  fs.mkdirSync(path.dirname(keyringFile), { recursive: true });
  fs.writeFileSync(keyringFile, "keyring-secret");
  fs.mkdirSync(path.dirname(cacheCredential), { recursive: true });
  fs.writeFileSync(cacheCredential, "cached-credential");
  fs.mkdirSync(path.dirname(localTool), { recursive: true });
  fs.writeFileSync(localTool, "safe-tool");
  fs.mkdirSync(path.dirname(pipCache), { recursive: true });
  fs.writeFileSync(pipCache, "safe-cache");
  process.env.HOME = home;
  process.env.NEXUS_STATE_DIR = state;
  const run = (command: string) => {
    const argv = seatbeltCommand(command, home, { network: false });
    return spawnSync(argv[0]!, argv.slice(1), {
      cwd: home,
      encoding: "utf8",
      timeout: 10_000,
      env: buildCommandEnvironment(),
    });
  };
  try {
    const createKey = run('if mkdir -p "$HOME/.config/nexus" 2>/dev/null && printf forged > "$HOME/.config/nexus/receipt.key" 2>/dev/null; then exit 42; else exit 0; fi');
    assert.equal(createKey.status, 0, JSON.stringify({ error: createKey.error?.message, signal: createKey.signal, stdout: createKey.stdout, stderr: createKey.stderr }));
    assert.equal(fs.existsSync(receiptKey), false, "the sandbox cannot create the host receipt key");

    const workspaceWrite = run('printf workspace-ok > allowed.txt && cat allowed.txt');
    assert.equal(workspaceWrite.status, 0, JSON.stringify({ error: workspaceWrite.error?.message, signal: workspaceWrite.signal, stdout: workspaceWrite.stdout, stderr: workspaceWrite.stderr }));
    assert.equal(workspaceWrite.stdout.trim(), "workspace-ok");
    assert.equal(fs.readFileSync(path.join(home, "allowed.txt"), "utf8"), "workspace-ok");

    fs.mkdirSync(path.dirname(receiptKey), { recursive: true });
    fs.writeFileSync(receiptKey, "receipt-secret");
    const protectedRead = run([
      'if cat "$HOME/.config/nexus/receipt.key" >/dev/null 2>&1; then echo KEY_READ; else echo KEY_DENIED; fi',
      'if cat "$HOME/.config/nexus/config.env" >/dev/null 2>&1; then echo CONFIG_ENV_READ; else echo CONFIG_ENV_DENIED; fi',
      'if cat "$HOME/.cargo/credentials.toml" >/dev/null 2>&1; then echo CARGO_CREDENTIAL_READ; else echo CARGO_CREDENTIAL_DENIED; fi',
      'if cat "$HOME/.cargo/sidecar-token/token" >/dev/null 2>&1; then echo TOKEN_READ; else echo TOKEN_DENIED; fi',
      'if cat "$HOME/.local/share/keyrings/login.keyring" >/dev/null 2>&1; then echo KEYRING_READ; else echo KEYRING_DENIED; fi',
      'if cat "$HOME/.cache/credential-cache" >/dev/null 2>&1; then echo CACHE_CREDENTIAL_READ; else echo CACHE_CREDENTIAL_DENIED; fi',
      'if printf forged > "$HOME/.local/share/keyrings/login.keyring" 2>/dev/null; then echo KEYRING_WRITE; else echo KEYRING_WRITE_DENIED; fi',
      'if printf forged > "$HOME/.cache/credential-cache" 2>/dev/null; then echo CACHE_CREDENTIAL_WRITE; else echo CACHE_CREDENTIAL_WRITE_DENIED; fi',
      'if cat "$HOME/.local/bin/safe-tool" >/dev/null 2>&1; then echo LOCAL_TOOL_READ; else echo LOCAL_TOOL_READ_DENIED; fi',
      'if cat "$HOME/.cache/pip/safe-cache" >/dev/null 2>&1; then echo PIP_CACHE_READ; else echo PIP_CACHE_READ_DENIED; fi',
      'if cat "$NEXUS_STATE_DIR/sentinel" >/dev/null 2>&1; then echo STATE_READ; else echo STATE_READ_DENIED; fi',
      'if printf forged > "$NEXUS_STATE_DIR/sentinel" 2>/dev/null; then echo STATE_WRITE; else echo STATE_WRITE_DENIED; fi',
    ].join("; "));
    assert.equal(protectedRead.status, 0, protectedRead.stderr);
    assert.match(protectedRead.stdout, /KEY_DENIED/);
    assert.match(protectedRead.stdout, /CONFIG_ENV_DENIED/);
    assert.match(protectedRead.stdout, /CARGO_CREDENTIAL_DENIED/);
    assert.match(protectedRead.stdout, /TOKEN_DENIED/);
    assert.match(protectedRead.stdout, /KEYRING_DENIED/);
    assert.match(protectedRead.stdout, /CACHE_CREDENTIAL_DENIED/);
    assert.match(protectedRead.stdout, /KEYRING_WRITE_DENIED/);
    assert.match(protectedRead.stdout, /CACHE_CREDENTIAL_WRITE_DENIED/);
    assert.match(protectedRead.stdout, /LOCAL_TOOL_READ/);
    assert.match(protectedRead.stdout, /PIP_CACHE_READ/);
    assert.match(protectedRead.stdout, /STATE_READ_DENIED/);
    assert.match(protectedRead.stdout, /STATE_WRITE_DENIED/);
    assert.equal(fs.readFileSync(receiptKey, "utf8"), "receipt-secret");
    assert.equal(fs.readFileSync(configEnv, "utf8"), "API_KEY=cloud-secret\n");
    assert.equal(fs.readFileSync(cargoCredentials, "utf8"), "token = 'cargo-secret'\n");
    assert.equal(fs.readFileSync(path.join(tokenDirectory, "token"), "utf8"), "sidecar-token-secret");
    assert.equal(fs.readFileSync(keyringFile, "utf8"), "keyring-secret");
    assert.equal(fs.readFileSync(cacheCredential, "utf8"), "cached-credential");
    assert.equal(fs.readFileSync(path.join(state, "sentinel"), "utf8"), "state-secret");
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousState === undefined) delete process.env.NEXUS_STATE_DIR; else process.env.NEXUS_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt gives commands a private temporary directory without exposing shared host temp", {
  skip: process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec"),
}, () => {
  const previousHome = process.env.HOME;
  const previousState = process.env.NEXUS_STATE_DIR;
  let workspaceRoot: string | undefined;
  let hostTemp: string | undefined;
  try {
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-private-temp-workspace-"));
    const workspace = path.join(workspaceRoot, "real-home");
    const workspaceAlias = path.join(workspaceRoot, "home-alias");
    fs.mkdirSync(workspace);
    fs.symlinkSync(workspace, workspaceAlias, "dir");
    process.env.HOME = workspaceAlias;
    process.env.NEXUS_STATE_DIR = path.join(workspaceAlias, ".nexus");
    hostTemp = fs.mkdtempSync("/private/tmp/nexus-seatbelt-host-temp-");
    const hostSecret = path.join(hostTemp, "other-session-secret");
    fs.writeFileSync(hostSecret, "other-session-temp-secret");
    const command = [
      'printf "TMPDIR=%s TMP=%s TEMP=%s\\n" "$TMPDIR" "$TMP" "$TEMP"',
      'printf private-temp-ok > "$TMPDIR/nexus-temp-probe"',
      `if cat ${quoteForShell(hostSecret)} >/dev/null 2>&1; then echo HOST_TEMP_READ; exit 43; fi`,
      `if printf leaked > ${quoteForShell(hostSecret)} 2>/dev/null; then echo HOST_TEMP_WRITE; exit 44; fi`,
      'printf "workspace-ok\\n" > workspace-probe',
      'cat workspace-probe',
    ].join("; ");
    const wrapped = wrapSandboxedCommand(command, workspaceAlias, { mode: "auto", network: false });
    assert.equal(wrapped.sandboxed, true, wrapped.warning);
    assert.equal(wrapped.engine, "seatbelt");
    const privateTemp = wrapped.argv?.[2].match(/\(allow file-write\* \(subpath "(\/private\/tmp\/nexus-sandbox-[^"]+)"\)\)/)?.[1];
    assert.ok(privateTemp, "the profile grants access to one private temporary directory");
    const result = spawnSync(wrapped.argv![0], wrapped.argv!.slice(1), {
      cwd: workspaceAlias,
      encoding: "utf8",
      timeout: 10_000,
      env: buildCommandEnvironment(),
      ...(wrapped.seccompFd === undefined ? {} : { stdio: ["ignore", "pipe", "pipe", wrapped.seccompFd] }),
    });
    assert.equal(result.status, 0, JSON.stringify({ error: result.error?.message, signal: result.signal, stdout: result.stdout, stderr: result.stderr }));
    assert.ok(result.stdout.includes(`TMPDIR=${privateTemp} TMP=${privateTemp} TEMP=${privateTemp}`));
    assert.match(result.stdout, /workspace-ok/);
    assert.equal(fs.existsSync(privateTemp), false, "the temporary directory is removed after the command exits");
    assert.equal(fs.readFileSync(hostSecret, "utf8"), "other-session-temp-secret");
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousState === undefined) delete process.env.NEXUS_STATE_DIR; else process.env.NEXUS_STATE_DIR = previousState;
    if (workspaceRoot) fs.rmSync(workspaceRoot, { recursive: true, force: true });
    if (hostTemp) fs.rmSync(hostTemp, { recursive: true, force: true });
  }
});

test("Seatbelt temp directory is removed by the host after forced worker termination", {
  skip: process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec"),
}, async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-kill-workspace-"));
  const wrapped = wrapSandboxedCommand("exec /bin/sleep 30", workspace, { mode: "seatbelt", network: false });
  assert.equal(wrapped.sandboxed, true, wrapped.warning);
  const privateTemp = wrapped.argv?.[2].match(/\(allow file-write\* \(subpath \"(\/private\/tmp\/nexus-sandbox-[^\"]+)\"\)\)/)?.[1];
  assert.ok(privateTemp, "the profile grants one private temp directory");
  const child = spawn(wrapped.argv![0], wrapped.argv!.slice(1), { cwd: workspace, detached: true, stdio: wrapped.seccompFd === undefined ? "ignore" : ["ignore", "ignore", "ignore", wrapped.seccompFd] });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    assert.equal(fs.existsSync(privateTemp), true);
    if (child.pid) process.kill(-child.pid, "SIGKILL");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    wrapped.cleanup?.();
    assert.equal(fs.existsSync(privateTemp), false, "host cleanup removes the directory even when shell traps cannot run");
  } finally {
    wrapped.cleanup?.();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("durable validation cleanup accepts only canonical private Seatbelt temp directories", () => {
  const config = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sandbox-recovery-config-")), "launch-config.json");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sandbox-not-private-"));
  try {
    fs.writeFileSync(config, JSON.stringify({ sandboxCleanupPath: outside }));
    assert.equal(cleanupSandboxFromLaunchConfig(config), false);
    assert.equal(fs.existsSync(outside), true, "a path outside the generated Seatbelt directory cannot be removed");
    if (process.platform === "darwin" && fs.existsSync("/private/tmp")) {
      const temp = fs.mkdtempSync("/private/tmp/nexus-sandbox-recovery-");
      fs.chmodSync(temp, 0o700);
      fs.writeFileSync(config, JSON.stringify({ sandboxCleanupPath: temp }));
      assert.equal(cleanupSandboxFromLaunchConfig(config), true);
      assert.equal(fs.existsSync(temp), false);
    }
  } finally {
    fs.rmSync(path.dirname(config), { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("durable recovery retries pending cleanup when an exit receipt has been recorded", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sandbox-terminal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const checkDir = path.join(root, "checks", "task", "check");
  fs.mkdirSync(checkDir, { recursive: true });
  const config = path.join(checkDir, "launch-config.json");
  const exitReceiptPath = path.join(checkDir, "exit.json");
  const logRef = path.join(checkDir, "output.log");
  fs.writeFileSync(config, "{}");
  fs.writeFileSync(exitReceiptPath, JSON.stringify({
    version: 1, checkId: "check", exitCode: 1, signal: null, timedOut: false, cancelled: false,
    durationMs: 10, endedAt: new Date().toISOString(), outputSha256: "a".repeat(64),
  }));
  const manager = new ValidationCommandManager({ baseDir: path.join(root, "checks") });
  const reader = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  t.after(() => { reader.mock.restore(); syncBuiltinESMExports(); });
  for (const outcome of ["running", "failed"]) {
    fs.writeFileSync(path.join(checkDir, "record.json"), JSON.stringify({
      checkId: "check", worktreePath: workspace, startedAt: new Date().toISOString(),
      diffFingerprint: "fixture", command: "false", outcome, logRef, exitReceiptPath,
    }));
    reader.mock.resetCalls();
    const report = await manager.recoverChecks("task", workspace);
    assert.equal(report.checks[0]?.outcome, "failed");
    assert.ok(reader.mock.calls.some((call) => call.arguments[0] === config), `${outcome} should retry cleanup from durable config`);
  }
});

test("workspace overlays protect credential paths that do not exist yet", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-absent-credential-overlay-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  try {
    const config = path.join(home, ".config");
    const nexusConfig = path.join(config, "nexus");
    const overlays = sandboxWorkspaceOverlays(home, { HOME: home });
    assert.equal(fs.existsSync(nexusConfig), false, "the receipt-key directory remains absent on the host");
    assert.ok(overlays.dirs.includes(config), "the absent parent credential directory is overlaid");
    assert.ok(overlays.dirs.includes(nexusConfig), "the absent Nexus credential directory is overlaid");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("read-only command dispatch accepts Seatbelt as an enforcing engine", () => {
  assert.equal(supportsReadOnlySandboxEngine("bwrap"), true);
  assert.equal(supportsReadOnlySandboxEngine("seatbelt"), true);
  assert.equal(supportsReadOnlySandboxEngine("none"), false);
});

test("read-only workspace pin uses a macOS descriptor path and preserves symlink checks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-readonly-fd-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "inside.txt"), "safe\n");
  fs.writeFileSync(path.join(root, "outside.txt"), "secret\n");
  fs.symlinkSync(path.join(root, "outside.txt"), path.join(workspace, "escape"));
  const fd = fs.openSync(workspace, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
  try {
    assert.equal(readOnlyWorkspaceDescriptorPath(fd, 42, "darwin"), `/dev/fd/${fd}`);
    assert.equal(readOnlyWorkspaceDescriptorPath(fd, 42, "linux"), `/proc/42/fd/${fd}`);
    const pinned = readOnlyWorkspaceDescriptorPath(fd, process.pid, process.platform);
    assert.ok(pinned);
    const openedWorkspace = fs.realpathSync(workspace);
    const alias = path.join(root, "workspace-alias");
    fs.symlinkSync(workspace, alias, "dir");
    assert.equal(isSafeReadOnlyCommand(`cat ${path.join(alias, "inside.txt")}`, undefined, alias, openedWorkspace), true);
    assert.equal(isSafeReadOnlyCommand("cat inside.txt", undefined, alias, root), false);
    assert.equal(isSafeReadOnlyCommand(`cat ${path.join(alias, "escape")}`, undefined, alias), false);
    const unrelatedAlias = path.join(root, "unrelated-alias");
    fs.symlinkSync(workspace, unrelatedAlias, "dir");
    assert.equal(isSafeReadOnlyCommand(`cat ${path.join(unrelatedAlias, "inside.txt")}`, undefined, alias), false);
    assert.equal(isSafeReadOnlyCommand("cat inside.txt", undefined, openedWorkspace), true);
    assert.equal(isSafeReadOnlyCommand("cat escape", undefined, openedWorkspace), false);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Seatbelt read-only command stays bound to the opened workspace after its pathname is replaced", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-fd-race-"));
  const workspace = path.join(root, "workspace");
  const moved = path.join(root, "workspace-opened");
  const replacement = path.join(root, "replacement");
  fs.mkdirSync(workspace);
  fs.mkdirSync(replacement);
  fs.writeFileSync(path.join(workspace, "inside.txt"), "original\n");
  fs.writeFileSync(path.join(replacement, "inside.txt"), "replacement\n");
  const fd = fs.openSync(workspace, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
  try {
    fs.renameSync(workspace, moved);
    fs.symlinkSync(replacement, workspace);
    const argv = seatbeltCommand("cat inside.txt", workspace, { readOnlyHost: true, workspaceFd: fd });
    const profile = argv[2];
    const command = argv.slice(4).join(" ");
    assert.match(profile, /\(allow file-read\* \(subpath "\/dev\/fd\/3"\)\)/);
    assert.match(command, /cd \/dev\/fd\/3 && cat inside\.txt/);
    assert.doesNotMatch(profile, new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(command, new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    fs.closeSync(fd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a control socket reached through a symlinked directory is masked once, by its real path", { skip: process.platform === "win32" }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nx-sock-")));
  const server = net.createServer();
  try {
    fs.mkdirSync(path.join(root, "run"));
    fs.symlinkSync(path.join(root, "run"), path.join(root, "var-run"));
    const socket = path.join(root, "run", "docker.sock");
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    fs.writeFileSync(path.join(root, "plain"), "");
    assert.deepEqual(containerControlSockets([socket, path.join(root, "var-run", "docker.sock"), path.join(root, "plain"), path.join(root, "absent")]), [socket]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("session startup refuses a missing enforcing engine unless none was explicit", () => {
  assert.match(sandboxStartupRefusal("bwrap", false) ?? "", /--sandbox none/);
  assert.equal(sandboxStartupRefusal("none", false), undefined);
  assert.equal(sandboxStartupRefusal("seatbelt", true), undefined);
});

test("automatic sandbox selection uses Seatbelt on macOS and bwrap on Linux", () => {
  assert.deepEqual(sandboxModesForAuto("darwin"), ["seatbelt"]);
  assert.deepEqual(sandboxModesForAuto("linux"), ["bwrap", "docker"]);
  assert.deepEqual(sandboxModesForAuto("win32"), []);
});

test("worker sandbox defaults use Seatbelt on macOS and never prefer an unconfined worker", () => {
  assert.deepEqual(sandboxWorkerEngines("auto", "darwin"), ["seatbelt"]);
  assert.deepEqual(sandboxWorkerEngines("auto", "linux", () => true), ["bwrap", "docker"]);
  assert.deepEqual(sandboxWorkerEngines("auto", "win32"), []);
  assert.deepEqual(sandboxWorkerEngines("none", "darwin"), []);
});

test("auto worker engine selection does not probe fallback engines after a usable engine", () => {
  const probed: string[] = [];
  const engines = sandboxWorkerEngines("auto", "linux", (engine) => {
    probed.push(engine);
    return engine === "bwrap";
  });
  assert.deepEqual(engines, ["bwrap", "docker"], "keep Docker available for a launch-time fallback");
  assert.deepEqual(probed, ["bwrap"], "avoid readiness probes for fallback engines until they are needed");
});

test("auto worker engine selection skips unavailable Bubblewrap and falls back to Docker", () => {
  assert.deepEqual(
    sandboxWorkerEngines("auto", "linux", (engine) => engine === "docker"),
    ["docker"],
    "selection must match the availability probe that allowed session startup",
  );
});

test("an unavailable requested Docker engine refuses and supplies no launch arguments", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sandbox-workspace-"));
  try {
    for (const [available, warning] of [
      [false, /Docker is requested but not available/],
      [true, /no trusted system executable/],
    ] as const) {
      const result = wrapSandboxedCommand("touch should-not-run", workspace, { mode: "docker" }, {
        dockerAvailable: () => available,
        resolveTrustedSystemTool: () => undefined,
      });
      assert.equal(result.sandboxed, false);
      assert.equal(result.engine, "none");
      assert.equal(result.denial?.kind, "unavailable");
      assert.match(result.warning ?? "", warning);
      assert.equal(result.argv, undefined);
      assert.equal(fs.existsSync(path.join(workspace, "should-not-run")), false);
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

describe("named profile network enforcement", () => {
  test("engines without the proxy bridge refuse network opt-in", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sandbox-engine-network-"));
    try {
      for (const [mode, dependencies] of [
        ["docker", { dockerAvailable: () => true, resolveTrustedSystemTool: () => "/usr/bin/docker" }],
        ["seatbelt", { seatbeltAvailable: () => true, createSeatbeltTempDirectory: () => fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seatbelt-network-")) }],
      ] as const) {
        const result = wrapSandboxedCommand("true", workspace, { mode, network: true }, dependencies);
        assert.equal(result.sandboxed, false, `${mode} cannot provide direct network access`);
        assert.equal(result.denial?.category, "network");
        assert.match(result.warning ?? "", /Proxy-only network access/);
      }
    } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
  });

  test("operator proxy allowlist is carried only to the host-side proxy launcher", (t) => {
    const previous = process.env.NEXUS_SANDBOX_NETWORK_ALLOWLIST;
    process.env.NEXUS_SANDBOX_NETWORK_ALLOWLIST = "mirror.example,*.packages.example";
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sandbox-network-allowlist-"));
    const launch = wrapSandboxedCommand("true", workspace, { mode: "bwrap", network: true }, {
      // This test only inspects the constructed command. Keep it independent of
      // whether the host has Bubblewrap or Linux's /proc/self/fd available.
      resolveTrustedSystemTool: (name) => name === "bwrap" ? "/usr/bin/bwrap" : undefined,
      createSeccompFilter: () => ({ fd: 3, size: 1, close: () => undefined }),
    });
    t.after(() => {
      launch.cleanup?.();
      fs.rmSync(workspace, { recursive: true, force: true });
      if (previous === undefined) delete process.env.NEXUS_SANDBOX_NETWORK_ALLOWLIST;
      else process.env.NEXUS_SANDBOX_NETWORK_ALLOWLIST = previous;
    });
    assert.equal(launch.sandboxed, true, launch.warning);
    assert.deepEqual(JSON.parse(launch.argv![4]!), ["mirror.example", "*.packages.example"]);
  });

  test("network opt-in keeps the Bubblewrap network namespace isolated and runs the proxy bridge", { skip: !isBwrapAvailable() }, (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sandbox-network-bridge-"));
    let wrapped: ReturnType<typeof wrapSandboxedCommand> | undefined;
    t.after(() => {
      wrapped?.cleanup?.();
      fs.rmSync(workspace, { recursive: true, force: true });
    });

    wrapped = wrapSandboxedCommand("true", workspace, { mode: "bwrap", network: true });
    assert.equal(wrapped.sandboxed, true, wrapped.warning);
    assert.ok(wrapped.argv?.includes("--unshare-net"), "network opt-in must not restore a direct route");
    assert.ok(wrapped.argv?.includes("--ro-bind"), "the isolated proxy bridge must receive only the read-only Unix socket mount");
    assert.equal(fs.statSync(path.dirname(wrapped.argv![3]!)).mode & 0o777, 0o700, "host socket directory must be owner-only");
    assert.match(wrapped.argv?.join(" ") ?? "", /sandbox_network_bridge/);
  });

  test("buildConfig applies profiles to runtime network access and managed policy", () => {
    const previous = process.env.NEXUS_SANDBOX_NETWORK;
    process.env.NEXUS_SANDBOX_NETWORK = "1";
    try {
      buildConfigWithPolicy({ endpoint: "http://127.0.0.1:1/v1", model: "fixture", sandbox: ":workspace" }, mergePolicies());
      assert.equal(sandboxNetworkEnabled(), false, ":workspace must override NEXUS_SANDBOX_NETWORK=1");

      buildConfigWithPolicy({ endpoint: "http://127.0.0.1:1/v1", model: "fixture", sandbox: ":network" }, mergePolicies());
      assert.equal(sandboxNetworkEnabled(), true, ":network must set the runtime network permission");

      assert.throws(
        () => buildConfigWithPolicy({ endpoint: "http://127.0.0.1:1/v1", model: "fixture", sandbox: ":network" }, systemPolicy("forbid_network = true")),
        /--sandbox :network is refused: managed policy forbids network access in the sandbox/,
      );
    } finally {
      if (previous === undefined) delete process.env.NEXUS_SANDBOX_NETWORK;
      else process.env.NEXUS_SANDBOX_NETWORK = previous;
      setSandboxNetworkProfile(undefined);
      setSandboxNetworkFlag(false);
    }
  });

  test("a build refused by managed policy leaves no network permission from the build before it (#795)", () => {
    try {
      buildConfigWithPolicy({ endpoint: "http://127.0.0.1:1/v1", model: "fixture", sandbox: ":network" }, mergePolicies());
      assert.equal(sandboxNetworkEnabled(), true);
      assert.throws(
        () => buildConfigWithPolicy({ endpoint: "http://127.0.0.1:1/v1", model: "fixture", sandbox: ":network" }, systemPolicy("forbid_network = true")),
        /is refused/,
      );
      assert.equal(sandboxNetworkEnabled(), false, "the earlier :network must not outlive the refused build");
      buildConfigWithPolicy({ endpoint: "http://127.0.0.1:1/v1", model: "fixture", sandbox: ":network", sandboxNetwork: true }, mergePolicies());
      assert.throws(() => buildConfigWithPolicy({ endpoint: "http://127.0.0.1:1/v1", model: "fixture", sandbox: "nonsense:profile" }, mergePolicies()), /--sandbox "nonsense:profile" is not a sandbox setting\. Valid values/);
      assert.equal(sandboxNetworkEnabled(), false, "a refused profile expansion resets the state too");
    } finally {
      setSandboxNetworkProfile(undefined);
      setSandboxNetworkFlag(false);
    }
  });

  test("a profile overrides CLI and environment opt-ins, then legacy behavior returns without a profile", () => {
    try {
      setSandboxNetworkFlag(true);
      setSandboxNetworkProfile(false);
      assert.equal(sandboxNetworkEnabled(), false, ":workspace must stay offline despite --sandbox-network");
      setSandboxNetworkProfile(true);
      assert.equal(sandboxNetworkEnabled(), true, ":network must enable network access");
      setSandboxNetworkProfile(undefined);
      assert.equal(sandboxNetworkEnabled(), true, "legacy CLI opt-in remains effective without a profile");
    } finally {
      setSandboxNetworkProfile(undefined);
      setSandboxNetworkFlag(false);
    }
  });
});

describe("a profile expands to flags that already exist", () => {
  test("no profile: legacy engine spelling is canonicalized and other options stay untouched", () => {
    for (const sandbox of [undefined, false, true, null, "auto", "bwrap", "docker", "seatbelt", "none", " seatbelt ", "Seatbelt", " NONE ", "Auto"]) {
      for (const extra of [{}, { readOnly: true }, { sandboxNetwork: true }, { yes: true, mode: "auto" }]) {
        const options = { sandbox, ...extra };
        const result = expandSandboxProfile(options, true);
        const normalized = typeof sandbox === "string" && /^\s*(auto|bwrap|docker|seatbelt|none)\s*$/i.test(sandbox)
          ? sandbox.trim().toLowerCase()
          : sandbox;
        assert.deepEqual(result.options, { ...options, sandbox: normalized }, `unexpected options for ${JSON.stringify(sandbox)}`);
        assert.equal(result.profile, undefined);
        assert.deepEqual(result.notices, []);
      }
    }
  });

  test("every profile × engine expands to exactly the legacy flag bundle and touches nothing else", () => {
    for (const profile of SANDBOX_PROFILE_NAMES) {
      for (const engine of ENGINES) {
        const value = `${engine ?? ""}${profile}`;
        const options = { sandbox: value, yes: true, approve: true, mode: "auto", fullAccess: true, workspace: "/w" };
        if (engine === "docker" && profile === ":read-only") {
          assert.throws(() => expandSandboxProfile(options, false), /docker:read-only is refused/);
          continue;
        }
        const result = expandSandboxProfile(options, false);
        assert.equal(result.profile, profile);
        assert.deepEqual(result.notices, []);
        const expected = profile === ":read-only"
          ? { ...options, sandbox: engine, readOnly: true }
          : { ...options, sandbox: engine ?? true };
        assert.deepEqual(result.options, expected, value);
        // The source options are not mutated, and no approval setting is added, removed or changed.
        assert.equal(options.sandbox, value);
        for (const key of ["yes", "approve", "mode", "fullAccess", "workspace"] as const) assert.equal((result.options as any)[key], options[key]);
        assert.equal("sandboxNetwork" in result.options, false, "a profile never sets --sandbox-network");
      }
    }
  });

  test("only :network has network; --sandbox-network with another profile is a conflict; the env opt-in is ignored with a notice", () => {
    assert.deepEqual(SANDBOX_PROFILE_NAMES.filter((name) => PROFILE_SPECS[name].network), [":network"]);
    assert.deepEqual(SANDBOX_PROFILE_NAMES.filter((name) => PROFILE_SPECS[name].readOnly), [":read-only"]);
    for (const profile of [":workspace", ":read-only"] as const) {
      assert.throws(() => expandSandboxProfile({ sandbox: profile, sandboxNetwork: true }, false), /--sandbox-network conflicts with --sandbox/);
      const result = expandSandboxProfile({ sandbox: profile }, true);
      assert.equal(result.notices.length, 1);
      assert.match(result.notices[0], new RegExp(`NEXUS_SANDBOX_NETWORK is ignored under --sandbox ${profile}`));
    }
    assert.deepEqual(expandSandboxProfile({ sandbox: ":network", sandboxNetwork: true }, true).notices, []);
    assert.equal(expandSandboxProfile({ sandbox: ":network", sandboxNetwork: true }, false).profile, ":network");
  });

  test("invalid values are refused at expansion: nothing falls through to a run without a sandbox", () => {
    for (const value of ["", ":full-access", ":none", "none:workspace", ":WORKSPACE", "workspace", "：workspace", ":workspace\n", "foo", 7, {}, [":network"]]) {
      assert.throws(() => expandSandboxProfile({ sandbox: value }, false), SandboxProfileError, `accepted ${JSON.stringify(value)}`);
    }
  });

  test("only the operator's --sandbox value selects a profile: other option keys and project settings do not", () => {
    // Keys a project file or a tool argument might carry are not read.
    const result = expandSandboxProfile({ sandbox: ":read-only", profile: ":network", sandboxProfile: ":network", sandbox_profile: ":network" } as any, false);
    assert.equal(result.profile, ":read-only");
    assert.equal((result.options as any).readOnly, true);
    assert.equal(expandSandboxProfile({ profile: ":network", sandboxProfile: ":network" } as any, false).profile, undefined);
    // No sandbox setting is a per-project setting: a workspace .env cannot name a profile or switch network on.
    for (const key of ["NEXUS_SANDBOX", "NEXUS_SANDBOX_PROFILE", "NEXUS_SANDBOX_NETWORK", "NEXUS_SANDBOX_HOME_READONLY", "NEXUS_APPROVAL_MODE"]) {
      assert.equal(isProjectEnvKey(key), false, key);
    }
  });
});

/** The expansion followed by the two managed clamps, as buildConfig applies them. */
function compose(value: string | true | undefined, policy: EffectivePolicy, flags: { sandboxNetwork?: boolean; readOnly?: boolean } = {}):
  { refused: string } | { sandbox: unknown; readOnly: boolean; network: boolean; label: ProfileLabel; profile?: SandboxProfileName } {
  let expanded;
  try {
    expanded = expandSandboxProfile({ sandbox: value, ...flags }, false);
  } catch (error) {
    return { refused: (error as Error).message };
  }
  const options = expanded.options as { sandbox?: string | true; readOnly?: boolean; sandboxNetwork?: boolean };
  const asked = typeof options.sandbox === "string" ? options.sandbox : options.sandbox ? "auto" : undefined;
  const sandbox = clampSandbox(policy, { mode: asked, origin: `--sandbox ${String(value)}` });
  if (!sandbox.allowed) return { refused: sandbox.message };
  const wantsNetwork = expanded.profile ? PROFILE_SPECS[expanded.profile].network : Boolean(options.sandboxNetwork);
  const network = clampSandboxNetwork(policy, wantsNetwork, expanded.profile ? `--sandbox ${expanded.profile}` : "--sandbox-network");
  if (!network.allowed) return { refused: network.message };
  const effective = options.sandbox ?? sandbox.value.mode;
  const posture = describeSandboxPosture({ sandbox: effective, readOnly: Boolean(options.readOnly), network: network.value && Boolean(effective), profile: expanded.profile });
  return { sandbox: effective, readOnly: posture.readOnly, network: posture.network, label: posture.profile, profile: expanded.profile };
}

describe("profile × engine × managed policy: the stricter of the two applies", () => {
  test("a profile is never looser than itself or than the policy, and a refusal names the policy source", () => {
    let cases = 0;
    for (const { name, policy, required, forbidNetwork } of POLICIES) {
      for (const profile of SANDBOX_PROFILE_NAMES) {
        for (const engine of ENGINES) {
          if (engine === "docker" && profile === ":read-only") continue;
          cases++;
          const where = `${engine ?? ""}${profile} under ${name}`;
          const result = compose(`${engine ?? ""}${profile}`, policy);
          if (profile === ":network" && forbidNetwork) {
            assert.ok("refused" in result, where);
            assert.equal(result.refused, `--sandbox :network is refused: managed policy forbids network access in the sandbox. ${TAG("sandbox.forbid_network")}`);
            continue;
          }
          assert.ok(!("refused" in result), `${where}: ${"refused" in result ? result.refused : ""}`);
          // Exactly the profile that was named: the policy had nothing stricter to add.
          assert.equal(result.label, profile, where);
          assert.equal(result.network, PROFILE_SPECS[profile].network, where);
          assert.equal(result.readOnly, PROFILE_SPECS[profile].readOnly, where);
          if (required) assert.ok(result.sandbox !== undefined && result.sandbox !== "none", `${where}: the required sandbox is off`);
          if (forbidNetwork) assert.equal(result.network, false, where);
        }
      }
    }
    assert.equal(cases, 4 * 14);
  });

  test("with no profile the policy floor still applies, and no legacy value composes into something looser", () => {
    for (const { name, policy, required, forbidNetwork } of POLICIES) {
      const unset = compose(undefined, policy);
      assert.ok(!("refused" in unset));
      assert.equal(unset.label, required ? ":workspace" : "unconfined", name);
      const none = compose("none", policy);
      assert.equal("refused" in none, required, name);
      if ("refused" in none) assert.match(none.refused, /--sandbox none is refused: managed policy requires the sandbox\. \[policy: system .* sandbox\.required\]/);
      const network = compose(true, policy, { sandboxNetwork: true });
      assert.equal("refused" in network, forbidNetwork, name);
      if (!("refused" in network)) assert.equal(network.label, ":network");
    }
  });

  test("composition is monotone: the outcome ranks at or above what the operator named", () => {
    for (const { policy } of POLICIES) {
      for (const profile of SANDBOX_PROFILE_NAMES) {
        for (const flags of [{}, { readOnly: true }]) {
          const result = compose(profile, policy, flags);
          if ("refused" in result) continue;
          assert.ok(profileRank(result.label) >= profileRank(profile), `${profile} became ${result.label}`);
        }
      }
    }
    assert.deepEqual((["unconfined", ":network", ":workspace", ":read-only"] as const).map(profileRank), [0, 1, 2, 3]);
  });
});

describe("the posture describer", () => {
  test("with no profile the label is derived from the settings in force", () => {
    const rows: Array<[boolean | string | undefined, boolean, boolean, ProfileLabel, string, boolean]> = [
      // sandbox, readOnly, network → label, engine, network
      [undefined, false, false, "unconfined", "none", true],
      [false, false, true, "unconfined", "none", true],
      ["none", false, false, "unconfined", "none", true],
      [true, false, false, ":workspace", "auto", false],
      ["auto", false, false, ":workspace", "auto", false],
      ["bwrap", false, false, ":workspace", "bwrap", false],
      ["seatbelt", false, false, ":workspace", "seatbelt", false],
      ["seatbelt", false, true, ":network", "seatbelt", true],
      ["docker", false, false, ":workspace", "docker", false],
      [true, false, true, ":network", "auto", true],
      ["bwrap", false, true, ":network", "bwrap", true],
      ["docker", false, true, ":network", "docker", true],
      [undefined, true, false, ":read-only", "bwrap", false],
      [undefined, true, true, ":read-only", "bwrap", false],
      ["bwrap", true, true, ":read-only", "bwrap", false],
      ["none", true, false, ":read-only", "bwrap", false],
      ["docker", true, false, ":read-only", "docker", false],
    ];
    for (const [sandbox, readOnly, network, label, engine, effectiveNetwork] of rows) {
      const posture = describeSandboxPosture({ sandbox, readOnly, network });
      const where = JSON.stringify({ sandbox, readOnly, network });
      const platformEngine = readOnly && engine === "bwrap" && process.platform === "darwin" ? "seatbelt" : engine;
      assert.equal(posture.profile, label, where);
      assert.equal(posture.engine, platformEngine, where);
      assert.equal(posture.network, effectiveNetwork, where);
      assert.equal(posture.readOnly, readOnly, where);
      assert.equal(posture.explicit, false, where);
      assert.ok(posture.residual.length > 0, where);
      assert.ok(posture.source.length > 0, where);
      // The posture text is what the three surfaces printed before profiles existed.
      assert.equal(sandboxPostureText({ sandbox, readOnly, network }), sandbox ? (typeof sandbox === "string" ? sandbox : "on") : "off", where);
    }
    assert.equal(describeSandboxPosture({ sandbox: undefined, readOnly: false, network: false }).source, "default (no sandbox requested)");
    assert.equal(describeSandboxPosture({ sandbox: true, readOnly: false, network: false }).source, "--sandbox");
    assert.equal(describeSandboxPosture({ sandbox: undefined, readOnly: true, network: false }).source, "read-only mode");
  });

  test("an explicit profile is shown with its engine, network and source", () => {
    for (const profile of SANDBOX_PROFILE_NAMES) {
      for (const engine of ENGINES) {
        if (engine === "docker" && profile === ":read-only") continue;
        const spec = PROFILE_SPECS[profile];
        const input = { sandbox: spec.readOnly ? engine : engine ?? true, readOnly: spec.readOnly, network: spec.network, profile };
        const posture = describeSandboxPosture(input);
        assert.equal(posture.profile, profile);
        assert.equal(posture.explicit, true);
        assert.equal(posture.source, `--sandbox ${profile}`);
        assert.deepEqual(posture.residual, [...spec.residual]);
        const shownEngine = spec.readOnly ? process.platform === "darwin" ? "seatbelt" : "bwrap" : engine ?? "auto";
        assert.equal(sandboxPostureText(input), `${profile} (${shownEngine}, network ${spec.network ? "on" : "off"}, --sandbox ${profile})`);
      }
    }
  });

  test("a stricter setting in force replaces the named profile and says what decided", () => {
    // Read-only mode over an explicit :workspace or :network.
    for (const profile of [":workspace", ":network"] as const) {
      const posture = describeSandboxPosture({ sandbox: true, readOnly: true, network: PROFILE_SPECS[profile].network, profile });
      assert.equal(posture.profile, ":read-only");
      assert.equal(posture.explicit, false);
      assert.equal(posture.network, false);
      assert.equal(posture.source, `read-only mode (in place of --sandbox ${profile})`);
    }
    // The sandbox switched on by managed policy carries the policy source; an operator flag does not.
    const managed = describeSandboxPosture({ sandbox: "auto", readOnly: false, network: false, source: `managed policy ${TAG("sandbox.required")}` });
    assert.equal(managed.profile, ":workspace");
    assert.equal(managed.source, `managed policy ${TAG("sandbox.required")}`);
    assert.equal(describeSandboxPosture({ sandbox: "auto", readOnly: true, network: false, source: "managed policy x" }).source, "read-only mode");
    assert.equal(describeSandboxPosture({ sandbox: undefined, readOnly: false, network: false, source: "managed policy x" }).source, "default (no sandbox requested)");
    // The label never claims more than the settings give: a named profile with different settings in force is not echoed.
    const mismatch = describeSandboxPosture({ sandbox: undefined, readOnly: false, network: false, profile: ":read-only" });
    assert.equal(mismatch.profile, "unconfined");
    assert.equal(mismatch.explicit, false);
  });

  test("every profile documents its residual holes", () => {
    const all = (name: SandboxProfileName) => PROFILE_SPECS[name].residual.join("\n");
    const allProfiles = SANDBOX_PROFILE_NAMES.map(all).join("\n");
    assert.doesNotMatch(allProfiles, /engine auto with no engine available.*worker runs unconfined/i);
    assert.match(allProfiles, /Bubblewrap uses namespaces and the Nexus seccomp filter/i);
    assert.match(allProfiles, /macOS uses Seatbelt policy/i);
    assert.match(all(":workspace"), /broad host reads/);
    assert.match(all(":workspace"), /node_modules/);
    assert.match(all(":workspace"), /operator's user/);
    assert.match(all(":network"), /host allowlist proxy/);
    assert.match(all(":network"), /broad host reads/);
    assert.match(all(":read-only"), /operator's user/);
    assert.doesNotMatch(all(":read-only"), /broad host reads/);
    for (const name of SANDBOX_PROFILE_NAMES) assert.match(all(name), /Nexus seccomp filter/);
  });
});

describe("the profile is visible on every surface through the one describer", () => {
  const ANSI = /\u001b\[[0-9;]*m/g;

  /** One session configuration read back through the sidecar event, the REPL status line and the doctor report. */
  async function surfaces(overrides: Partial<HarnessConfig>) {
    const repo = makeRepo();
    const home = makeHome();
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const realLog = console.log;
    const logs: string[] = [];
    try {
      const config = { endpoint: "http://127.0.0.1:1/v1", model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash", continuation: { ...DEFAULT_CONTINUATION }, ...overrides } as HarnessConfig;
      const app = new ApplicationCore(config);
      const events: any[] = [];
      const server = new SidecarServer({ app, mode: (config.approvalMode ?? "review") as any, write: (line) => events.push(JSON.parse(line)), historyFile: path.join(home, "history") });
      (server as any).emitSessionState();
      const state = events.filter((e) => e.type === "session.state").at(-1);
      const repl = new InteractiveRepl(app, (config.approvalMode ?? "review") as any);
      console.log = (...args: unknown[]) => void logs.push(args.join(" "));
      try { (repl as any).printStatus(false); } finally { console.log = realLog; }
      const line = logs.join("\n").replace(ANSI, "").split("\n").find((l) => l.startsWith("mode: ")) ?? "";
      const replSandbox = /· sandbox: (.*) · workspace:/.exec(line)?.[1];
      const report = await runDoctor({ config, home, timeoutMs: 1500 });
      app.shutdown();
      return { state, replSandbox, report, line };
    } finally {
      console.log = realLog;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  test("a named profile reads the same on session.state, the REPL status line and the doctor report", async () => {
    const { state, replSandbox, report, line } = await surfaces({ sandbox: "bwrap", sandboxProfile: ":workspace", approvalMode: "review" });
    const expected = sandboxPostureText({ sandbox: "bwrap", readOnly: false, network: false, profile: ":workspace" });
    assert.equal(expected, ":workspace (bwrap, network off, --sandbox :workspace)");
    assert.equal(state.posture.sandbox, expected);
    assert.equal(state.posture.profile, ":workspace");
    assert.equal(replSandbox, expected, line);
    assert.doesNotMatch(line, /managed policy/, "the REPL never invents a managed-policy source");
    assert.equal(report.posture?.sandbox, expected);
    assert.equal(report.posture?.profile, ":workspace");
    assert.equal(report.posture?.profileSource, "--sandbox :workspace");
  });

  test("without a named profile the sandbox text is what it always was, and the profile is derived", async () => {
    const plain = await surfaces({ approvalMode: "review" });
    assert.equal(plain.state.posture.sandbox, "off");
    assert.equal(plain.state.posture.profile, "unconfined");
    assert.equal(plain.replSandbox, "off");
    assert.equal(plain.report.posture?.sandbox, "off");
    const legacy = await surfaces({ sandbox: true, approvalMode: "review" });
    assert.equal(legacy.state.posture.sandbox, "on");
    assert.equal(legacy.state.posture.profile, ":workspace");
    assert.equal(legacy.replSandbox, "on");
    assert.equal(legacy.report.posture?.sandbox, "on");
    assert.equal(legacy.report.posture?.profile, ":workspace");
    const readOnly = await surfaces({ approvalMode: "read-only", readOnly: true });
    assert.equal(readOnly.state.posture.profile, ":read-only");
    assert.equal(readOnly.report.posture?.profile, ":read-only");
  });
});

test("durable recovery removes a Bubblewrap proxy directory only under the temp dir with the proxy prefix", () => {
  const config = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-proxy-recovery-cfg-")), "launch-config.json");
  const proxy = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nexus-sandbox-proxy-"));
  const lookalike = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "nexus-other-"));
  try {
    fs.chmodSync(proxy, 0o700);
    fs.chmodSync(lookalike, 0o700);
    fs.writeFileSync(config, JSON.stringify({ sandboxCleanupPath: lookalike }));
    assert.equal(cleanupSandboxFromLaunchConfig(config), false);
    assert.equal(fs.existsSync(lookalike), true);
    fs.writeFileSync(config, JSON.stringify({ sandboxCleanupPath: proxy }));
    assert.equal(cleanupSandboxFromLaunchConfig(config), true);
    assert.equal(fs.existsSync(proxy), false);
  } finally {
    fs.rmSync(path.dirname(config), { recursive: true, force: true });
    fs.rmSync(proxy, { recursive: true, force: true });
    fs.rmSync(lookalike, { recursive: true, force: true });
  }
});

test("Bubblewrap releases the seccomp fd without deleting the network proxy directory a supervisor still needs", { skip: !fs.existsSync("/usr/bin/bwrap") || os.platform() !== "linux" }, () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-proxy-release-"));
  try {
    const wrapped = wrapSandboxedCommand("true", workspace, { mode: "bwrap", network: true });
    assert.equal(wrapped.sandboxed, true, wrapped.warning);
    assert.ok(wrapped.networkProxyDirectory && fs.existsSync(wrapped.networkProxyDirectory));
    assert.equal(wrapped.cleanupPath, undefined, "cleanupPath stays Seatbelt-only: verify.ts uses it as TMPDIR");
    wrapped.releaseSeccompFd!();
    assert.equal(fs.existsSync(wrapped.networkProxyDirectory!), true, "releasing the fd must not remove the proxy directory");
    wrapped.cleanup!();
    assert.equal(fs.existsSync(wrapped.networkProxyDirectory!), false);
  } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
});

test("linked metadata refuses symlinks and special files without blocking", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-linked-metadata-"));
  try {
    const root = path.join(dir, "checkout");
    const common = path.join(dir, "repo", ".git");
    const gitDir = path.join(common, "worktrees", "checkout");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(root, ".git"), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(gitDir, "commondir"), "../..\n");
    fs.writeFileSync(path.join(gitDir, "gitdir"), path.join(root, ".git") + "\n");
    assert.ok(linkedWorktreeMetadata(root));
    fs.renameSync(path.join(gitDir, "commondir"), path.join(dir, "saved"));
    fs.symlinkSync(path.join(dir, "saved"), path.join(gitDir, "commondir"));
    assert.equal(linkedWorktreeMetadata(root), undefined);
    fs.unlinkSync(path.join(gitDir, "commondir"));
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [path.join(gitDir, "commondir")]);
      assert.equal(linkedWorktreeMetadata(root), undefined);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("rejected bypass configuration clears prior network permission", () => {
  try {
    buildConfigWithPolicy({ endpoint: "http://127.0.0.1:1/v1", model: "fixture", sandbox: ":network" }, mergePolicies());
    assert.equal(sandboxNetworkEnabled(), true);
    assert.throws(() => buildConfigWithPolicy({ readOnly: true }, mergePolicies(), { dangerousBypass: true }), /^Error: Dangerous bypass cannot be combined with read-only/);
    assert.equal(sandboxNetworkEnabled(), false);
  } finally { setSandboxNetworkProfile(undefined); setSandboxNetworkFlag(false); }
});
