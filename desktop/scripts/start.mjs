import { spawn } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const electron = require("electron");
const child = spawn(electron, ["."], { cwd: new URL("../", import.meta.url), stdio: "inherit",
  env: { ...process.env, NEXUS_DESKTOP_DEV_NODE: process.execPath } });
child.on("exit", code => process.exit(code ?? 1));
