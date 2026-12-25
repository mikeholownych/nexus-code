import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { verifyInstaller } from "./installer-evidence.mjs";

const root = path.resolve("packaging/staged");
const trust = await fs.readFile(path.join(root, "trust.pem"));
const extension = { linux: "AppImage", darwin: "dmg", win32: "exe" }[process.platform];
if (!extension) throw new Error("Unsupported installer platform");
const artifact = path.resolve("out", `Nexus-Desktop-1.4.2-${process.arch}.${extension}`);
const evidence = await verifyInstaller(artifact, trust);
if (evidence.platform !== process.platform || evidence.arch !== process.arch) throw new Error("Installer target mismatch");
// Installation and removal alter OS registration. Restrict this driver to disposable CI machines.
if (process.env.GITHUB_ACTIONS !== "true" || process.env.NEXUS_DESKTOP_TEST_PACKAGE !== "1")
  throw new Error("Installed qualification requires a disposable CI runner");
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-installed-"));
const project = path.join(tmp, "project");
await fs.mkdir(project); await fs.writeFile(path.join(project, "keep.txt"), "preserve\n");
let mount, uninstall, failure;
try {
  let executable;
  if (process.platform === "linux") {
    execFileSync(artifact, ["--appimage-extract"], { cwd: tmp, stdio: "pipe", maxBuffer: 16 * 1024 * 1024 });
    const extracted = path.join(tmp, "squashfs-root");
    const helpers = execFileSync("find", [extracted, "-type", "f", "-name", "chrome-sandbox"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
    if (helpers.length !== 1) throw new Error("Missing or ambiguous Chromium sandbox helper");
    execFileSync("bash", [path.resolve("scripts/ci-chrome-sandbox.sh"), helpers[0]], { stdio: "inherit" });
    executable = path.join(extracted, "AppRun");
  } else if (process.platform === "darwin") {
    mount = path.join(tmp, "mount"); await fs.mkdir(mount);
    execFileSync("hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, artifact]);
    const app = path.join(tmp, "Nexus Desktop.app");
    execFileSync("ditto", [path.join(mount, "Nexus Desktop.app"), app]);
    executable = path.join(app, "Contents", "MacOS", "Nexus Desktop");
  } else {
    const destination = path.join(tmp, "app");
    execFileSync(artifact, ["/S", "/D=" + destination], { windowsHide: true });
    executable = path.join(destination, "Nexus Desktop.exe");
    const names = await fs.readdir(destination);
    uninstall = names.find(n => /^Uninstall .*\.exe$/i.test(n));
    if (!uninstall) throw new Error("Missing uninstaller");
    uninstall = path.join(destination, uninstall);
  }
  await fs.access(executable);
  execFileSync(process.execPath, [path.resolve("scripts/smoke.mjs")], { stdio: "inherit",
    env: { ...process.env, NEXUS_DESKTOP_SMOKE_APP: executable, NEXUS_DESKTOP_SMOKE_ROOT: project } });
  if (uninstall) { execFileSync(uninstall, ["/S", "_?=" + path.dirname(uninstall)], { windowsHide: true }); uninstall = undefined; }
  if (await fs.readFile(path.join(project, "keep.txt"), "utf8") !== "preserve\n") throw new Error("Project changed");
} catch (e) { failure = e; }
const cleanupFailures = [];
if (uninstall) {
  try { execFileSync(uninstall, ["/S", "_?=" + path.dirname(uninstall)], { windowsHide: true }); }
  catch (e) { cleanupFailures.push(e); }
}
if (mount) {
  try { execFileSync("hdiutil", ["detach", mount]); }
  catch (e) { cleanupFailures.push(e); }
}
try { await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }); }
catch (e) { cleanupFailures.push(e); }
if (failure || cleanupFailures.length) throw new AggregateError([...(failure ? [failure] : []), ...cleanupFailures], "Installed qualification or cleanup failed");
console.log("Installed candidate launch and removal control passed", evidence.sha256);
