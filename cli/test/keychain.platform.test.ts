import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import {
  deleteApiKey,
  detectKeychainBackend,
  readApiKey,
  storeApiKey,
} from "../src/keychain.js";

test("S-4 stores and retrieves an API key through the native OS credential service", {
  skip: process.env.NEXUS_KEYCHAIN_PLATFORM_TEST !== "1"
    ? "Run only in the native keychain platform CI job."
    : false,
}, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-keychain-platform-"));
  const env = { ...process.env, HOME: home };
  delete env.NEXUS_DISABLE_KEYCHAIN;
  const service = `nexus-platform-test-${process.pid}-${randomBytes(6).toString("hex")}`;
  const expectedBackend = process.platform === "darwin" ? "macos-keychain" : "linux-libsecret";
  const variable = "NEXUS_PLATFORM_TEST_API_KEY";
  const secret = `platform-test-${randomBytes(24).toString("hex")}`;
  let nativeAvailable = false;
  try {
    const status = detectKeychainBackend({ home, env, service });
    assert.equal(status.available, true, `Native keychain is unavailable: ${"reason" in status ? status.reason : "unknown"}`);
    if (!status.available) return;
    nativeAvailable = true;
    assert.equal(status.backend, expectedBackend);

    const stored = storeApiKey(variable, secret, { home, env, service });
    assert.equal(stored.storage, "keychain", "successful native service use must not persist the secret as config.env fallback");
    assert.equal(stored.backend, expectedBackend);
    assert.equal(fs.existsSync(path.join(home, ".config", "nexus", "config.env")), false);
    assert.deepEqual(readApiKey(variable, { home, env, service }), {
      value: secret,
      storage: "keychain",
      backend: expectedBackend,
    });

    const deletion = deleteApiKey(variable, { home, env, service });
    assert.equal(deletion.removedFromKeychain, true);
    assert.equal(readApiKey(variable, { home, env, service }), undefined);
  } finally {
    // The test account is scoped to this throwaway HOME and unique service. Remove it even
    // after assertion failures so hosted runners never retain test credentials.
    try { if (nativeAvailable) deleteApiKey(variable, { home, env, service }); } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});
