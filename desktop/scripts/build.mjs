import { build } from "esbuild";
import * as fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const root = new URL("../", import.meta.url);
process.chdir(fileURLToPath(root));
await fs.mkdir("dist", { recursive: true });
const common = { bundle: true, sourcemap: false, logLevel: "info" };
await Promise.all([
  build({ ...common, entryPoints: ["src/main/index.ts"], outfile: "dist/main.cjs", platform: "node", format: "cjs", external: ["electron"] }),
  build({ ...common, entryPoints: ["src/preload/index.ts"], outfile: "dist/preload.cjs", platform: "node", format: "cjs", external: ["electron"] }),
  build({ ...common, entryPoints: ["src/host/host-entry.ts"], outfile: "dist/host.cjs", platform: "node", format: "cjs", target: "node22", external: ["node-pty"] }),
  build({ ...common, entryPoints: ["src/renderer/index.tsx"], outfile: "dist/renderer.js", platform: "browser", format: "iife", loader: { ".ttf": "file", ".woff": "file", ".woff2": "file" }, define: { "process.env.NODE_ENV": '"production"' } }),
  build({ ...common, entryPoints: ["src/renderer/editor-worker.ts"], outfile: "dist/editor-worker.js", platform: "browser", format: "iife" }),
]);
await fs.copyFile("src/renderer/renderer.html", "dist/renderer.html");
await fs.copyFile("src/renderer/renderer.css", "dist/shell.css");

if (process.platform === "linux") {
  execFileSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", "packaging/linux-helper/pty-guard.c", "-o", "dist/pty-guard"]);
  execFileSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", "packaging/linux-helper/landlock.c", "-o", "dist/landlock-helper"]);
  execFileSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", "packaging/linux-helper/file-replace.c", "-o", "dist/file-replace"]);
}

// npm publishes the macOS PTY helper without executable bits.
if (process.platform === "darwin") {
  for (const helper of ["node_modules/node-pty/build/Release/spawn-helper",
    `node_modules/node-pty/prebuilds/darwin-${process.arch}/spawn-helper`]) {
    try { await fs.chmod(helper, 0o755); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}
