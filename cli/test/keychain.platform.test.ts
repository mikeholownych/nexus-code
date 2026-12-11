import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  deleteApiKey,
  deleteKeychainSecret,
  detectKeychainBackend,
  getKeychainSecret,
  keychainAccountFor,
  readApiKey,
  setKeychainSecret,
  storeApiKey,
  type KeychainCommandInput,
  type KeychainCommandResult,
  type KeychainCommandRunner,
} from "../src/keychain.js";

test("S-4 stores and retrieves an API key through the native OS credential service", {
  skip: process.env.NEXUS_KEYCHAIN_PLATFORM_TEST !== "1"
    ? "Run only in the native keychain platform CI job."
    : false,
}, () => {
  const configuredHome = process.env.NEXUS_KEYCHAIN_PLATFORM_HOME;
  const home = configuredHome
    ? path.resolve(configuredHome)
    : fs.mkdtempSync(path.join(os.tmpdir(), "nexus-keychain-platform-"));
  const ownsHome = configuredHome === undefined;
  const env = { ...process.env, HOME: home };
  delete env.NEXUS_DISABLE_KEYCHAIN;
  const service = `nexus-platform-test-${process.pid}-${randomBytes(6).toString("hex")}`;
  const expectedBackend = process.platform === "darwin" ? "macos-keychain" : "linux-libsecret";
  const variable = "NEXUS_PLATFORM_TEST_API_KEY";
  const secret = `platform-test-${randomBytes(24).toString("hex")}`;
  const commandDiagnostics: string[] = [];
  if (process.platform === "darwin" && process.env.NEXUS_KEYCHAIN_CAPTURE_NATIVE_DIAGNOSTICS === "1") {
    const interactiveProbe = spawnSync("/usr/bin/security", ["-i"], {
      input: "help\n",
      env,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const probeErrorCode = interactiveProbe.error && typeof interactiveProbe.error === "object" && "code" in interactiveProbe.error
      ? String((interactiveProbe.error as { code?: unknown }).code ?? "")
      : "";
    commandDiagnostics.push(JSON.stringify({
      probe: "security -i help then stdin EOF",
      status: interactiveProbe.status,
      errorCode: probeErrorCode,
      stdoutBytes: Buffer.byteLength(interactiveProbe.stdout ?? "", "utf8"),
      stderr: (interactiveProbe.stderr ?? "").slice(0, 200),
    }));
  }
  const diagnosticRunner: KeychainCommandRunner = (input: KeychainCommandInput): KeychainCommandResult => {
    const result = spawnSync(input.command, [...input.args], {
      input: input.stdin,
      env: input.env,
      encoding: "utf8",
      timeout: 30000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const errorCode = result.error && typeof result.error === "object" && "code" in result.error
      ? String((result.error as { code?: unknown }).code ?? "")
      : undefined;
    if (result.error || result.status !== 0) {
      const redact = (value: string) => value.replaceAll(secret, "[redacted]").slice(0, 300);
      commandDiagnostics.push(JSON.stringify({
        command: input.command,
        args: input.args,
        status: result.status,
        errorCode,
        stdout: redact(result.stdout ?? ""),
        stderr: redact(result.stderr ?? ""),
      }));
    }
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      ...(errorCode ? { errorCode } : {}),
    };
  };
  const options = {
    home,
    env,
    service,
    ...(process.env.NEXUS_KEYCHAIN_CAPTURE_NATIVE_DIAGNOSTICS === "1" ? { runner: diagnosticRunner } : {}),
  };
  const account = keychainAccountFor(home, variable);
  let nativeAvailable = false;
  try {
    const status = detectKeychainBackend(options);
    assert.equal(status.available, true, `Native keychain is unavailable: ${"reason" in status ? status.reason : "unknown"}`);
    if (!status.available) return;
    nativeAvailable = true;
    assert.equal(status.backend, expectedBackend);

    if (process.platform === "darwin" && process.env.NEXUS_KEYCHAIN_PLATFORM_SEED_WITH_SECURITY_ACCESS === "1") {
      // The hosted runner has no person to answer the SecurityAgent prompt for a brand-new item's ACL.
      // Seed only this random test item, with access limited to Apple's security utility, then verify
      // the Nexus backend can update, read, and delete that same native item without a GUI prompt.
      const seedSecret = randomBytes(24).toString("hex");
      const seed = spawnSync("/usr/bin/security", ["-i"], {
        input: `add-generic-password -U -s "${service}" -a "${account}" -w "${seedSecret}" -T "/usr/bin/security"\n`,
        env,
        encoding: "utf8",
        timeout: 30000,
        stdio: ["pipe", "pipe", "pipe"],
      });
      assert.equal(seed.status, 0, `Could not seed the isolated Keychain item: ${seed.error?.message ?? seed.stderr}`);
      assert.deepEqual(getKeychainSecret(account, options), { status: "found", value: seedSecret, backend: expectedBackend });
    } else {
      assert.deepEqual(getKeychainSecret(account, options), { status: "not_found", backend: expectedBackend });
    }
    const nativeWrite = setKeychainSecret(account, secret, options);
    if (!nativeWrite.stored) {
      const afterFailedWrite = getKeychainSecret(account, options);
      commandDiagnostics.push(`post-write lookup: ${afterFailedWrite.status}`);
      if (process.platform === "darwin" && process.env.NEXUS_KEYCHAIN_CAPTURE_NATIVE_DIAGNOSTICS === "1") {
        const securityLog = spawnSync("/usr/bin/log", [
          "show", "--last", "1m", "--style", "compact",
          "--predicate", 'process == "securityd" OR process == "SecurityAgent"',
        ], {
          env,
          encoding: "utf8",
          timeout: 5000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const safeLog = (securityLog.stdout ?? "")
          .replaceAll(secret, "[redacted]")
          .replaceAll(service, "[service]")
          .replaceAll(account, "[account]")
          .slice(-2000);
        commandDiagnostics.push(JSON.stringify({
          probe: "recent securityd log",
          status: securityLog.status,
          errorCode: securityLog.error && typeof securityLog.error === "object" && "code" in securityLog.error
            ? String((securityLog.error as { code?: unknown }).code ?? "")
            : "",
          output: safeLog,
        }));
      }
    }
    assert.equal(nativeWrite.stored, true, `Native keychain write failed: ${"error" in nativeWrite ? nativeWrite.error ?? nativeWrite.reason : "unknown"} ${commandDiagnostics.join(" ")}`);
    assert.deepEqual(getKeychainSecret(account, options), { status: "found", value: secret, backend: expectedBackend });
    assert.equal(deleteKeychainSecret(account, options).deleted, true);

    const stored = storeApiKey(variable, secret, options);
    assert.equal(stored.storage, "keychain", "successful native service use must not persist the secret as config.env fallback");
    assert.equal(stored.backend, expectedBackend);
    assert.equal(fs.existsSync(path.join(home, ".config", "nexus", "config.env")), false);
    assert.deepEqual(readApiKey(variable, options), {
      value: secret,
      storage: "keychain",
      backend: expectedBackend,
    });

    const deletion = deleteApiKey(variable, options);
    assert.equal(deletion.removedFromKeychain, true);
    assert.equal(readApiKey(variable, options), undefined);
  } finally {
    // The test account is scoped to this throwaway HOME and unique service. Remove it even
    // after assertion failures so hosted runners never retain test credentials. The macOS
    // workflow owns its HOME because Keychain preferences are scoped to that same home.
    try { if (nativeAvailable) deleteApiKey(variable, options); } finally {
      if (ownsHome) fs.rmSync(home, { recursive: true, force: true });
    }
  }
});
