import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sandboxWorkspaceOverlays, wrapSandboxedCommand } from "../src/sandbox.js";

test("bwrap and Docker mask an absent receipt-key directory when the workspace is HOME", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-receipt-key-mask-"));
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  fs.mkdirSync(home);
  fs.mkdirSync(state);
  const previousHome = process.env.HOME;
  const previousState = process.env.NEXUS_STATE_DIR;
  process.env.HOME = home;
  process.env.NEXUS_STATE_DIR = state;
  try {
    const nexusConfig = path.join(home, ".config", "nexus");
    assert.equal(fs.existsSync(nexusConfig), false);
    const overlays = sandboxWorkspaceOverlays(home, { HOME: home });
    assert.ok(overlays.dirs.includes(nexusConfig), "the absent host receipt-key directory is masked");

    const dependencies = {
      resolveTrustedSystemTool: (name: string) => name === "bwrap" ? "/usr/bin/bwrap" : name === "docker" ? "/usr/bin/docker" : undefined,
      dockerAvailable: () => true,
    };
    const command = "mkdir -p \"$HOME/.config/nexus\" && printf forged > \"$HOME/.config/nexus/receipt.key\"";
    const bwrap = wrapSandboxedCommand(command, home, { mode: "bwrap", network: false }, dependencies);
    assert.equal(bwrap.sandboxed, true, bwrap.warning);
    assert.ok(bwrap.argv?.some((arg, index, argv) => arg === "--tmpfs" && argv[index + 1] === nexusConfig), "Bubblewrap overlays the absent host directory");

    const docker = wrapSandboxedCommand(command, home, { mode: "docker", network: false }, dependencies);
    assert.equal(docker.sandboxed, true, docker.warning);
    assert.ok(docker.argv?.some((arg) => arg.startsWith(`${nexusConfig}:ro,nosuid,nodev,size=`)), "Docker overlays the absent host directory");
    assert.equal(fs.existsSync(nexusConfig), false, "constructing either launch must not create the host directory");
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousState === undefined) delete process.env.NEXUS_STATE_DIR; else process.env.NEXUS_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("receipt-key masks follow a workspace symlink to HOME for Docker and read-only bwrap", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-receipt-key-alias-mask-"));
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const alias = path.join(root, "workspace-alias");
  fs.mkdirSync(home);
  fs.mkdirSync(state);
  fs.mkdirSync(path.join(home, ".config", "nexus"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", "nexus", "receipt.key"), `${"ab".repeat(32)}\n`, { mode: 0o600 });
  fs.symlinkSync(home, alias, "dir");
  const previousHome = process.env.HOME;
  const previousState = process.env.NEXUS_STATE_DIR;
  process.env.HOME = home;
  process.env.NEXUS_STATE_DIR = state;
  try {
    const mask = path.join(alias, ".config", "nexus");
    const overlays = sandboxWorkspaceOverlays(alias, { HOME: home });
    assert.ok(overlays.dirs.includes(mask), "the resolved HOME credential path is mapped to the alias visible in the sandbox");

    const dependencies = {
      resolveTrustedSystemTool: (name: string) => name === "bwrap" ? "/usr/bin/bwrap" : name === "docker" ? "/usr/bin/docker" : undefined,
      dockerAvailable: () => true,
    };
    const docker = wrapSandboxedCommand("true", alias, { mode: "docker", network: false }, dependencies);
    assert.equal(docker.sandboxed, true, docker.warning);
    assert.ok(docker.argv?.some((arg) => arg.startsWith(`${mask}:ro,nosuid,nodev,size=`)), "Docker masks the credential path at its workspace alias destination");

    const readOnly = wrapSandboxedCommand("true", alias, { mode: "bwrap", readOnlyHost: true, workspaceFd: 3, network: false }, dependencies);
    assert.equal(readOnly.sandboxed, true, readOnly.warning);
    assert.ok(readOnly.argv?.some((arg, index, argv) => arg === "--tmpfs" && argv[index + 1] === mask), "read-only bwrap overlays the credential path after binding the workspace descriptor");

    const writable = wrapSandboxedCommand("true", alias, { mode: "bwrap", network: false }, dependencies);
    assert.equal(writable.sandboxed, true, writable.warning);
    assert.ok(writable.argv?.some((arg, index, argv) => arg === "--tmpfs" && argv[index + 1] === mask), "write-mode bwrap keeps the credential mask over the workspace alias");
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousState === undefined) delete process.env.NEXUS_STATE_DIR; else process.env.NEXUS_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HOME at filesystem root still plans the Nexus credential overlay", () => {
  const overlays = sandboxWorkspaceOverlays("/", { HOME: "/" });
  assert.ok(overlays.dirs.includes("/.config"), "the host credential parent is masked when HOME is root");
  assert.ok(overlays.dirs.includes("/.config/nexus"), "the receipt key directory is masked when HOME is root");
});
