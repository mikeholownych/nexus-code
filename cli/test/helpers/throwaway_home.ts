/**
 * Import this before any module that reads the operator's configuration, for a test file that builds one: a run without
 * the test runner would otherwise read, and could write, the real home directory.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home; // what Node reads on Windows
for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete process.env[name];
process.once("exit", () => fs.rmSync(home, { recursive: true, force: true }));
