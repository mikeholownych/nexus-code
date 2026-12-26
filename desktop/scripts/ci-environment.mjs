import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
if (!process.env.GITHUB_ENV || !process.env.RUNNER_TEMP) throw new Error("CI only");
const home = await fs.mkdtemp(path.join(process.env.RUNNER_TEMP, "desktop-home-"));
const original = os.homedir();
const values = {
  HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache"),
  XDG_STATE_HOME: path.join(home, "state"), XDG_DATA_HOME: path.join(home, "data"),
  CARGO_HOME: process.env.CARGO_HOME || path.join(original, ".cargo"),
  RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(original, ".rustup"),
  CARGO_TARGET_DIR: path.join(process.cwd(), "core", "target"),
  APPDATA: path.join(home, "appdata"), LOCALAPPDATA: path.join(home, "localappdata"),
};
if (process.platform === "win32") values.NEXUS_TEST_WINDOWS_HELPER = path.join(process.env.RUNNER_TEMP, "desktop-test-signing", "NexusContainment.exe");
await fs.appendFile(process.env.GITHUB_ENV, Object.entries(values).map(([k,v]) => k + "=" + v + "\n").join(""));
