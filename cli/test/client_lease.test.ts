import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireActiveAcpSessionLease, acquireActiveSessionLease, acquireClientLease, clientLeasePathForPlatform, releaseClientLease } from "../src/core/client_lease.js";

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testRoot = fs.mkdtempSync(path.join("/var/tmp", "nexus-client-admission-"));

describe("platform client lease paths", () => {
  it("supports a canonical private lease directory on macOS", () => {
    const targetHome = home("darwin-client-lease-home");
    const canonicalTmp = path.join(testRoot, "private", "tmp");
    fs.mkdirSync(canonicalTmp, { recursive: true, mode: 0o700 });
    const leasePath = clientLeasePathForPlatform(targetHome, "darwin", canonicalTmp);
    assert.equal(path.dirname(path.dirname(leasePath)), canonicalTmp);
    assert.match(path.basename(path.dirname(leasePath)), /^nexus-client-leases-\d+$/);
    const directory = fs.statSync(path.dirname(leasePath));
    assert.equal(directory.uid, process.getuid?.());
    assert.equal(directory.mode & 0o077, 0);
  });
});

function home(name: string): string {
  const result = path.join(testRoot, name);
  fs.mkdirSync(result, { recursive: true, mode: 0o700 });
  return result;
}

function probe(targetHome: string, maxActiveClients: number): ReturnType<typeof spawnSync> {
  const source = `
    import { acquireClientLease } from "./src/core/client_lease.ts";
    try {
      acquireClientLease(process.env.HOME, { maxActiveClients: ${maxActiveClients} });
      console.log("admitted");
    } catch (error) {
      console.log(error?.name ?? "unknown-error");
      if (error?.name !== "ClientActiveLimitError" && error?.name !== "ResourceAdmissionConflictError") process.exitCode = 2;
    }
  `;
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
    cwd: cliRoot,
    env: { ...process.env, HOME: targetHome, XDG_CONFIG_HOME: path.join(targetHome, ".config") },
    encoding: "utf8",
    timeout: 15_000,
  });
}

function concurrentProbe(targetHome: string, maxActiveClients: number): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const source = `
    import { acquireClientLease } from "./src/core/client_lease.ts";
    try {
      acquireClientLease(process.env.HOME, { maxActiveClients: ${maxActiveClients} });
      await new Promise(resolve => setTimeout(resolve, 100));
      console.log("admitted");
    } catch (error) {
      console.log(error?.name ?? "unknown-error");
      if (error?.name !== "ClientActiveLimitError" && error?.name !== "ResourceAdmissionConflictError") process.exitCode = 2;
    }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: cliRoot,
      env: { ...process.env, HOME: targetHome, XDG_CONFIG_HOME: path.join(targetHome, ".config") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const timeout = setTimeout(() => {
      stderr += "\nprobe timed out";
      child.kill("SIGKILL");
    }, 15_000);
    child.once("error", reject);
    child.once("close", (status) => {
      clearTimeout(timeout);
      resolve({ status, stdout, stderr });
    });
  });
}

function acpSessionProbe(targetHome: string, maxActiveAcpSessions: number, releaseBeforeExit = true, maxActiveSessions = 64): ReturnType<typeof spawnSync> {
  const source = `
    import { acquireActiveAcpSessionLease } from "./src/core/client_lease.ts";
    try {
      const lease = acquireActiveAcpSessionLease(process.env.HOME, ${maxActiveAcpSessions}, ${maxActiveSessions});
      console.log(lease ? "admitted" : "denied");
      if (${releaseBeforeExit}) lease?.release();
    } catch (error) {
      console.log(error?.name ?? "unknown-error");
      process.exitCode = 2;
    }
  `;
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
    cwd: cliRoot,
    env: { ...process.env, HOME: targetHome, XDG_CONFIG_HOME: path.join(targetHome, ".config") },
    encoding: "utf8",
    timeout: 15_000,
  });
}

after(() => fs.rmSync(testRoot, { recursive: true, force: true }));

describe("cross-process client admission", { skip: !["linux", "darwin"].includes(process.platform) || typeof process.getuid !== "function" }, () => {
  it("denies another same-home client at the configured limit and reopens admission on release", () => {
    const targetHome = home("same-home");
    const lease = acquireClientLease(targetHome, { maxActiveClients: 1 });
    try {
      const denied = probe(targetHome, 1);
      assert.equal(denied.status, 0, denied.stderr);
      assert.equal(denied.stdout.trim(), "ClientActiveLimitError");
    } finally {
      releaseClientLease(lease);
    }

    const admitted = probe(targetHome, 1);
    assert.equal(admitted.status, 0, admitted.stderr);
    assert.equal(admitted.stdout.trim(), "admitted");
  });

  it("releases an active-client slot when its owning process exits", () => {
    const targetHome = home("process-exit");
    const first = probe(targetHome, 1);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), "admitted");

    const afterExit = probe(targetHome, 1);
    assert.equal(afterExit.status, 0, afterExit.stderr);
    assert.equal(afterExit.stdout.trim(), "admitted");
  });

  it("does not report capacity exhaustion when same-home clients contend for the admission guard", async () => {
    const targetHome = home("concurrent-same-home");
    const results = await Promise.all(Array.from({ length: 16 }, () => concurrentProbe(targetHome, 16)));
    assert.deepEqual(results.map((result) => [result.status, result.stdout.trim()]), Array.from({ length: 16 }, () => [0, "admitted"]));
  });

  it("admits separate homes independently for the same OS user", () => {
    const firstHome = home("home-one");
    const secondHome = home("home-two");
    const first = acquireClientLease(firstHome, { maxActiveClients: 1 });
    let second: ReturnType<typeof acquireClientLease> | undefined;
    try {
      second = acquireClientLease(secondHome, { maxActiveClients: 1 });
    } finally {
      releaseClientLease(first);
      releaseClientLease(second ?? null);
    }
  });

  it("fails closed when active processes disagree on the shared capacity", () => {
    const targetHome = home("capacity-mismatch");
    const lease = acquireClientLease(targetHome, { maxActiveClients: 2 });
    try {
      const mismatched = probe(targetHome, 1);
      assert.equal(mismatched.status, 0, mismatched.stderr);
      assert.equal(mismatched.stdout.trim(), "ResourceAdmissionConflictError");
    } finally {
      releaseClientLease(lease);
    }
  });

  it("rejects a zero client limit before acquiring a home lease", () => {
    const targetHome = home("invalid-limit");
    assert.throws(
      () => acquireClientLease(targetHome, { maxActiveClients: 0 }),
      /expected an integer from 1 to 64/,
    );
    const valid = acquireClientLease(targetHome, { maxActiveClients: 1 });
    releaseClientLease(valid);
  });
});

describe("cross-process ACP session admission", { skip: !["linux", "darwin"].includes(process.platform) || typeof process.getuid !== "function" }, () => {
  it("shares the global agent-session pool with non-ACP adapters", () => {
    const targetHome = home("shared-agent-session-capacity");
    const cliSession = acquireActiveSessionLease(targetHome, 1);
    assert.ok(cliSession);
    try {
      const denied = acpSessionProbe(targetHome, 1, true, 1);
      assert.equal(denied.status, 0, denied.stderr);
      assert.equal(denied.stdout.trim(), "denied");
    } finally {
      cliSession.release();
    }
    const admitted = acpSessionProbe(targetHome, 1, true, 1);
    assert.equal(admitted.status, 0, admitted.stderr);
    assert.equal(admitted.stdout.trim(), "admitted");
  });

  it("releases the global slot when the ACP-specific cap rejects admission", () => {
    const targetHome = home("acp-specific-cap-releases-global-slot");
    const existingAcpSession = acquireActiveAcpSessionLease(targetHome, 1, 2);
    assert.ok(existingAcpSession);
    try {
      const denied = acpSessionProbe(targetHome, 1, true, 2);
      assert.equal(denied.status, 0, denied.stderr);
      assert.equal(denied.stdout.trim(), "denied");
      const otherAdapterSession = acquireActiveSessionLease(targetHome, 2);
      assert.ok(otherAdapterSession, "ACP-specific denial must release its already acquired global slot");
      otherAdapterSession.release();
    } finally {
      existingAcpSession.release();
    }
  });

  it("denies a session across processes at capacity and admits it after release", () => {
    const targetHome = home("acp-session-capacity");
    const lease = acquireActiveAcpSessionLease(targetHome, 1);
    assert.ok(lease);
    try {
      const denied = acpSessionProbe(targetHome, 1);
      assert.equal(denied.status, 0, denied.stderr);
      assert.equal(denied.stdout.trim(), "denied");
    } finally {
      lease.release();
    }

    const admitted = acpSessionProbe(targetHome, 1);
    assert.equal(admitted.status, 0, admitted.stderr);
    assert.equal(admitted.stdout.trim(), "admitted");
  });

  it("releases an ACP session slot when its owning process exits", () => {
    const targetHome = home("acp-session-process-exit");
    const first = acpSessionProbe(targetHome, 1, false);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), "admitted");
    const afterExit = acpSessionProbe(targetHome, 1);
    assert.equal(afterExit.status, 0, afterExit.stderr);
    assert.equal(afterExit.stdout.trim(), "admitted");
  });

  it("fails closed on invalid capacity", () => {
    const targetHome = home("acp-session-invalid-capacity");
    assert.throws(() => acquireActiveAcpSessionLease(targetHome, 0), /expected an integer from 1 to 64/);
    const valid = acquireActiveAcpSessionLease(targetHome, 1);
    assert.ok(valid);
    valid.release();
  });

  it("uses the operator ACP session limit and rejects conflicting live declarations", () => {
    const targetHome = home("acp-session-configured-capacity");
    const previous = process.env.NEXUS_MAX_ACTIVE_ACP_SESSIONS;
    process.env.NEXUS_MAX_ACTIVE_ACP_SESSIONS = "2";
    const first = acquireActiveAcpSessionLease(targetHome);
    assert.ok(first);
    let second: ReturnType<typeof acquireActiveAcpSessionLease> = null;
    try {
      second = acquireActiveAcpSessionLease(targetHome);
      assert.ok(second);
      assert.throws(
        () => acquireActiveAcpSessionLease(targetHome, 1),
        /different capacities/,
      );
    } finally {
      first.release();
      second?.release();
      if (previous === undefined) delete process.env.NEXUS_MAX_ACTIVE_ACP_SESSIONS;
      else process.env.NEXUS_MAX_ACTIVE_ACP_SESSIONS = previous;
    }
    const valid = acquireActiveAcpSessionLease(targetHome, 1);
    assert.ok(valid);
    valid.release();
  });
});
