import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

test("macOS keychain validation isolates Nexus config without replacing the OS keychain home", () => {
  const workflow = fs.readFileSync(path.resolve("../.github/workflows/keychain-platform.yml"), "utf8");
  const platformTest = fs.readFileSync(path.resolve("test/keychain.platform.test.ts"), "utf8");
  const linuxStep = workflow.split("name: Exercise the real Linux Secret Service")[1]?.split("\n      - name:")[0];
  const step = workflow.split("name: Exercise the real macOS Keychain")[1]?.split("\n      - name:")[0];
  assert.ok(linuxStep, "Linux native keychain step must exist");
  assert.ok(step, "macOS native keychain step must exist");
  assert.match(step, /NEXUS_KEYCHAIN_PLATFORM_HOME/);
  assert.match(step, /NEXUS_KEYCHAIN_PLATFORM_NATIVE_HOME/);
  assert.doesNotMatch(step, /(?:^|\s)(?:export\s+)?HOME\s*=/, "security must use the ephemeral runner user's real keychain home");
  assert.doesNotMatch(step, /security\s+(?:create-keychain|default-keychain\s+-d\s+user\s+-s|list-keychains\s+-d\s+user\s+-s)/,
    "the integration test must exercise the runner's configured native keychain");
  assert.match(platformTest, /HOME:\s*nativeKeychainHome\s*\?\?\s*home/,
    "keychain subprocesses must use the runner keychain home while Nexus files use the isolated home");
  assert.match(workflow, /native HOME is passed only to `security`/,
    "the native HOME exception must be documented and limited to native keychain access");
  assert.doesNotMatch(workflow, /ignore_errors=True/,
    "cleanup failure must fail the native platform job");
  assert.match(linuxStep, /rm -rf -- "\$RUN_HOME" "\$XDG_RUNTIME_DIR"/);
  assert.match(step, /rm -rf -- "\$RUN_HOME"/);
  assert.match(platformTest, /timeout:\s*KEYCHAIN_COMMAND_TIMEOUT_MS/,
    "diagnostic execution must use the same command deadline as production");
  const keychainSource = fs.readFileSync(path.resolve("src/keychain.ts"), "utf8");
  assert.match(keychainSource, /export const KEYCHAIN_COMMAND_TIMEOUT_MS = 5000/);
  assert.match(keychainSource, /timeout:\s*KEYCHAIN_COMMAND_TIMEOUT_MS/);
  assert.match(platformTest, /assert\.equal\(getKeychainSecret\(account, options\)\.status, "not_found"/,
    "test cleanup must verify the native credential is absent");
});
