import { build } from "esbuild";
import * as fs from "node:fs/promises";
const root = new URL("../", import.meta.url);
process.chdir(root.pathname);
await fs.mkdir("dist", { recursive: true });
const common = { bundle: true, sourcemap: false, logLevel: "info" };
await Promise.all([
  build({ ...common, entryPoints: ["src/main/index.ts"], outfile: "dist/main.cjs", platform: "node", format: "cjs", external: ["electron"] }),
  build({ ...common, entryPoints: ["src/preload/index.ts"], outfile: "dist/preload.cjs", platform: "node", format: "cjs", external: ["electron"] }),
  build({ ...common, entryPoints: ["src/host/host-entry.ts"], outfile: "dist/host.cjs", platform: "node", format: "cjs", target: "node22" }),
  build({ ...common, entryPoints: ["src/renderer/index.tsx"], outfile: "dist/renderer.js", platform: "browser", format: "iife", define: { "process.env.NODE_ENV": '"production"' } }),
]);
for (const file of ["renderer.html", "renderer.css"]) await fs.copyFile("src/renderer/" + file, "dist/" + file);
