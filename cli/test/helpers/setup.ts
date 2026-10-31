/**
 * Global test setup for HOME isolation.
 * Sets HOME, XDG_CONFIG_HOME, and NEXUS_STATE_DIR to a temporary directory
 * to ensure tests never write to the real user home directory.
 * Captures the real home before overriding the env var.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensurePrivateDir } from "../../src/core/durable_file";

// Capture the real home BEFORE we override process.env.HOME
const realHome = os.homedir();

// Create a unique temporary directory for this test run
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-test-home-"));

// Set environment variables before any test code runs
process.env.HOME = testHome;
process.env.XDG_CONFIG_HOME = path.join(testHome, ".config");
process.env.NEXUS_STATE_DIR = path.join(testHome, ".nexus-state");

// Ensure the directories exist
ensurePrivateDir(process.env.XDG_CONFIG_HOME);
ensurePrivateDir(process.env.NEXUS_STATE_DIR);

// Export for guard test
export const TEST_HOME = testHome;
export const REAL_HOME = realHome;

// Verify the real home is not being used
console.log(`[test-setup] Test HOME: ${testHome}`);
console.log(`[test-setup] Real HOME: ${realHome}`);
console.log(`[test-setup] XDG_CONFIG_HOME: ${process.env.XDG_CONFIG_HOME}`);
console.log(`[test-setup] NEXUS_STATE_DIR: ${process.env.NEXUS_STATE_DIR}`);