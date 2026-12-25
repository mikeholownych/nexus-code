import { build } from "esbuild";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
const require = createRequire(import.meta.url);
const electron = require("electron");
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-accessibility-"));
try {
  await build({ entryPoints: [path.resolve("test/fixtures/accessibility.tsx")], outfile: path.join(dir, "fixture.js"),
    bundle: true, platform: "browser", define: { "process.env.NODE_ENV": '"production"' } });
  await fs.writeFile(path.join(dir, "index.html"), '<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><div id="root"></div><script src="fixture.js"></script></body></html>');
  await fs.copyFile(path.resolve("test/fixtures/accessibility-driver.cjs"), path.join(dir, "driver.cjs"));
  const status = await new Promise((resolve, reject) => {
    const child = spawn(electron, [path.join(dir, "driver.cjs")], { stdio: "inherit", env: { ...process.env, NEXUS_A11Y_DIR: dir } });
    const timeout = setTimeout(() => { child.kill(); reject(new Error("Accessibility test timed out")); }, 30000);
    child.once("error", e => { clearTimeout(timeout); reject(e); });
    child.once("exit", code => { clearTimeout(timeout); resolve(code ?? 1); });
  });
  if (status !== 0) process.exitCode = 1;
} finally { await fs.rm(dir, { recursive: true, force: true }); }
