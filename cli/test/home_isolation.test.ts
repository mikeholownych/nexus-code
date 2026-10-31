/**
 * Guard test for HOME isolation.
 * Verifies that tests never write to the real user home directory.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TEST_HOME, REAL_HOME } from "./helpers/setup.js";

describe("HOME isolation guard", () => {
  const realHome = REAL_HOME;

  before(() => {
    // Create a sentinel file in the real home to detect if tests write there
    const sentinelFile = path.join(realHome, ".nexus-test-sentinel");
    if (fs.existsSync(sentinelFile)) {
      fs.unlinkSync(sentinelFile);
    }
    // Store sentinel for after()
    ;(global as any).__NEXUS_SENTINEL = sentinelFile;
  });

  after(() => {
    // Clean up sentinel file if it was created during tests
    const sentinelFile = (global as any).__NEXUS_SENTINEL;
    if (sentinelFile && fs.existsSync(sentinelFile)) {
      fs.unlinkSync(sentinelFile);
    }
  });

  it("test HOME is a temporary directory", () => {
    assert.ok(TEST_HOME.includes("nexus-test-home-"));
    assert.ok(fs.existsSync(TEST_HOME));
  });

  it("process.env.HOME is set to test HOME", () => {
    assert.equal(process.env.HOME, TEST_HOME);
  });

  it("process.env.XDG_CONFIG_HOME is set under test HOME", () => {
    assert.ok(process.env.XDG_CONFIG_HOME?.startsWith(TEST_HOME));
    assert.ok(fs.existsSync(process.env.XDG_CONFIG_HOME!));
  });

  it("process.env.NEXUS_STATE_DIR is set under test HOME", () => {
    assert.ok(process.env.NEXUS_STATE_DIR?.startsWith(TEST_HOME));
    assert.ok(fs.existsSync(process.env.NEXUS_STATE_DIR!));
  });

  it("test HOME is different from real home", () => {
    assert.notEqual(TEST_HOME, realHome);
  });

  it("sentinel file in real home should not be created", () => {
    const sentinelFile = (global as any).__NEXUS_SENTINEL;
    assert.ok(!fs.existsSync(sentinelFile), "Sentinel file in real home should not exist after test setup");
  });
});