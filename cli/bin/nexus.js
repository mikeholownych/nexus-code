#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";

// Node reads NODE_EXTRA_CA_CERTS before this process starts. Load only this trust setting from the
// operator's config before starting the actual CLI in a fresh Node process.
if (!process.env.NODE_EXTRA_CA_CERTS) {
  const home = process.env.HOME || os.homedir();
  try {
    const config = parse(readFileSync(path.join(home, ".config", "nexus", "config.env")));
    let caPath = config.NODE_EXTRA_CA_CERTS?.trim();
    if (caPath?.startsWith("~/")) caPath = path.join(home, caPath.slice(2));
    if (caPath) process.env.NODE_EXTRA_CA_CERTS = caPath;
  } catch {
    // Missing or unreadable config is diagnosed by the CLI; keep normal startup behavior.
  }
}

const cliPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const child = spawn(process.execPath, [cliPath, ...process.argv.slice(2)], {
  env: process.env,
  stdio: "inherit",
});
const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
for (const signal of signals) process.on(signal, () => { if (!child.killed) child.kill(signal); });
child.once("error", (error) => {
  console.error(`Could not start Nexus: ${error.message}`);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  for (const name of signals) process.removeAllListeners(name);
  process.exitCode = code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : signal === "SIGHUP" ? 129 : 1);
});
