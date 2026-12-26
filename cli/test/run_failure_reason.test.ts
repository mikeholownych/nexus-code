import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { makeHome, makeRepo, resolveCliEntry, startGateway, trustWorkspace } from "./helpers/fixtures.js";

// Source entry, not the built one: CI builds first, and coverage of `src/index.ts` is only attributed when `src` runs.
const entry = resolveCliEntry(undefined, { forceSource: true });

/** `nexus run` in a throwaway HOME against a local fixture gateway. */
async function run(repo: string, home: string, endpoint: string, ...flags: string[]) {
  const child = spawn(process.execPath, [...entry, "run", "--endpoint", endpoint, "--model", "fixture", ...flags, "say hi"], {
    cwd: repo,
    env: { PATH: process.env.PATH, HOME: home, NEXUS_CORE_BIN: process.env.NEXUS_CORE_BIN, NEXUS_UPDATE_CHECK: "off", NO_COLOR: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, stdout, stderr };
}

// #1566: a run that threw exited non-zero and printed nothing; only --json said why.
test("plain `nexus run` says why it failed", async () => {
  const gateway = await startGateway(() => ({ kind: "text", content: "hi" }));
  const home = makeHome();
  const repo = makeRepo({ "nexus.toml": "[rules\n" });
  try {
    trustWorkspace(home, repo);
    const machine = await run(repo, home, gateway.url, "--json");
    const reason = JSON.parse(machine.stdout).error as string;
    assert.match(reason, /nexus\.toml/, "the fixture fails for the configuration reason");

    const plain = await run(repo, home, gateway.url);
    assert.notEqual(plain.code, 0);
    assert.equal(plain.stderr.split("Task failed:").length, 2, `the reason is printed once: ${plain.stderr}`);
    assert.match(plain.stderr, /Task failed: .*nexus\.toml/s);
  } finally {
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
