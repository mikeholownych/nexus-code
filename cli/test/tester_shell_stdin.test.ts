import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runCancellableVerifierShell } from "../src/tester.js";

test("cancellable verifier reads the configured script from stdin and keeps its working directory", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cancellable-verifier-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const result = await runCancellableVerifierShell("printf '%s\\n' 'verifier stdin works'; pwd", {
    cwd,
    timeoutMs: 5_000,
    env: { PATH: "/usr/bin:/bin", TMPDIR: "/untrusted/tmp", TEMP: "/untrusted/temp" },
  });

  assert.equal(result.status, 0);
  assert.equal(result.stdout, `verifier stdin works\n${cwd}\n`);
  assert.equal(result.timedOut, false);
  assert.equal(result.cancelled, false);
});
