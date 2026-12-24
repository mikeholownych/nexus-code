import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const require = createRequire(import.meta.url);
const cli = require.resolve("electron-builder/cli.js");
const env = { ...process.env, NEXUS_DESKTOP_ARCH: process.arch };
if (process.platform === "darwin" && env.NEXUS_SIGN_IDENTITY) env.CSC_NAME = env.NEXUS_SIGN_IDENTITY;
const result = spawnSync(process.execPath, [cli, "--config", "packaging/builder.yml", "--publish", "never", ...process.argv.slice(2)], { env, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
