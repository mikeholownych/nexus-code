import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const electron = process.env.NEXUS_DESKTOP_SMOKE_APP ? undefined : require("electron");
const home = await fs.mkdtemp(path.join(os.tmpdir(), "nexus desktop smoke "));
const packaged = process.env.NEXUS_DESKTOP_SMOKE_APP;
let child, timer, forceTimer, out = "", timedOut = false;
try {
  child = spawn(packaged || electron, [...(packaged ? [] : ["."]), "--nexus-desktop-smoke"], { cwd: new URL("../", import.meta.url), stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache"),
      XDG_STATE_HOME: path.join(home, "state"), XDG_DATA_HOME: path.join(home, "data"),
      NEXUS_DESKTOP_DEV_NODE: process.execPath, NEXUS_DESKTOP_SMOKE: "1",
      NEXUS_DESKTOP_SMOKE_ROOT: process.env.NEXUS_DESKTOP_SMOKE_ROOT || home,
      USERPROFILE: home, APPDATA: path.join(home, "appdata"), LOCALAPPDATA: path.join(home, "localappdata") } });
  child.stdout.on("data", b => { out = (out + b.toString()).slice(-8192); });
  child.stderr.on("data", b => { out = (out + b.toString()).slice(-8192); });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      forceTimer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 1000);
    }, 20000);
  });
  if (timedOut || code !== 0 || !out.includes("NEXUS_DESKTOP_SMOKE_OK")) { process.stderr.write(out); throw new Error("Desktop smoke failed or timed out"); }
  console.log("Desktop window launch and teardown passed");
} finally {
  clearTimeout(timer); clearTimeout(forceTimer);
  if (child && child.exitCode === null) child.kill("SIGKILL");
  await fs.rm(home, { recursive: true, force: true });
}
