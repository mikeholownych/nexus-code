import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

test("macOS keychain validation isolates Nexus config without replacing the OS keychain home", () => {
  const workflow = fs.readFileSync(path.resolve("../.github/workflows/keychain-platform.yml"), "utf8");
  const step = workflow.split("name: Exercise the real macOS Keychain")[1]?.split("\n      - name:")[0];
  assert.ok(step, "macOS native keychain step must exist");
  assert.match(step, /NEXUS_KEYCHAIN_PLATFORM_HOME/);
  assert.doesNotMatch(step, /(?:^|\s)(?:export\s+)?HOME\s*=/, "security must use the ephemeral runner user's real keychain home");
  assert.doesNotMatch(step, /security\s+(?:create-keychain|default-keychain\s+-d\s+user\s+-s|list-keychains\s+-d\s+user\s+-s)/,
    "the integration test must exercise the runner's configured native keychain");
});
