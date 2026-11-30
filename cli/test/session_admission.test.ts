import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createAdmittedApplicationCore } from "../src/core/app.js";
import { ActiveSessionLimitError, acquireActiveSessionLease } from "../src/core/client_lease.js";
import type { HarnessConfig } from "../src/types.js";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-session-admission-"));
const homeDir = path.join(testRoot, "home");
const workspace = path.join(testRoot, "workspace");
fs.mkdirSync(homeDir, { recursive: true });
fs.mkdirSync(workspace, { recursive: true });

function config(): HarnessConfig {
  return {
    endpoint: "http://localhost:1234/v1",
    model: "test-model",
    workspace,
    maxSteps: 2,
    temperature: 0.1,
    shell: "bash",
  };
}

after(() => fs.rmSync(testRoot, { recursive: true, force: true }));

test("application admission rejects at capacity and shutdown releases its shared slot", () => {
  const occupied = acquireActiveSessionLease(homeDir, 1);
  assert.ok(occupied);
  const invalid = Object.defineProperty(config(), "endpoint", {
    enumerable: true,
    get() { throw new Error("application construction must not start at capacity"); },
  }) as HarnessConfig;
  assert.throws(
    () => createAdmittedApplicationCore(invalid, { homeDir, maxActiveSessions: 1 }),
    ActiveSessionLimitError,
  );
  occupied.release();

  const app = createAdmittedApplicationCore(config(), { homeDir, maxActiveSessions: 1 });
  assert.equal(acquireActiveSessionLease(homeDir, 1), null);
  app.shutdown();
  app.shutdown();
  const reopened = acquireActiveSessionLease(homeDir, 1);
  assert.ok(reopened);
  reopened.release();
});

test("application admission releases its slot if construction throws", () => {
  const invalid = Object.defineProperty(config(), "endpoint", {
    enumerable: true,
    get() { throw new Error("fixture constructor failure"); },
  }) as HarnessConfig;
  assert.throws(
    () => createAdmittedApplicationCore(invalid, { homeDir, maxActiveSessions: 1 }),
    /fixture constructor failure/,
  );
  const reopened = acquireActiveSessionLease(homeDir, 1);
  assert.ok(reopened);
  reopened.release();
});
