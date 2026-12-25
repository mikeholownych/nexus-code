import * as fs from "node:fs/promises";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
const out = path.resolve("desktop/out");
const dirs = await fs.readdir(out, { withFileTypes: true });
const unpacked = dirs.find(d => d.isDirectory() && (d.name.endsWith("-unpacked") || /^mac(-arm64)?$/.test(d.name)));
if (!unpacked) throw new Error("No packaged application");
const app = process.platform === "darwin" ? path.join(out, unpacked.name, "Nexus Desktop.app", "Contents", "MacOS", "Nexus Desktop") :
  path.join(out, unpacked.name, process.platform === "win32" ? "Nexus Desktop.exe" : "nexus-desktop");
await fs.access(app);
if (process.platform === "linux") execFileSync("bash", [path.resolve("desktop/scripts/ci-chrome-sandbox.sh"), path.join(out, unpacked.name, "chrome-sandbox")], { stdio: "inherit" });
execFileSync(process.execPath, [path.resolve("desktop/scripts/smoke.mjs")], {
  cwd: path.resolve("desktop"), stdio: "inherit", env: { ...process.env, NEXUS_DESKTOP_SMOKE_APP: app },
});
