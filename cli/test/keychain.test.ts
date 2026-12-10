import { describe, test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseDotenv } from "dotenv";
import {
  DEFAULT_KEYCHAIN_SERVICE,
  deleteApiKey,
  deleteKeychainSecret,
  detectKeychainBackend,
  getKeychainSecret,
  isKeychainDisabled,
  keychainAccountFor,
  readApiKey,
  readConfigEnvSecret,
  removeConfigEnvSecret,
  setKeychainEnvironmentForTests,
  setKeychainSecret,
  storeApiKey,
  writeConfigEnvSecret,
  type KeychainCommandInput,
  type KeychainCommandResult,
  type KeychainCommandRunner,
  type KeychainEnvironment,
} from "../src/keychain.js";
import {
  commitLocalEndpointSetup,
  credentialsPath,
  localEndpointCredential,
  localEndpointCredentials,
  removeCredential,
  resolveCredential,
  saveCredential,
  saveLocalEndpointCredential,
} from "../src/credentials.js";
import { setCredentialAuthority } from "../src/client.js";

interface FakeKeyringCall {
  command: string;
  args: string[];
  stdin?: string;
}

interface FakeKeyringHarness {
  runner: KeychainCommandRunner;
  calls: FakeKeyringCall[];
  entries: Map<string, string>;
  setFailure(operation: "set" | "get" | "delete" | "all", result: KeychainCommandResult): void;
  clearFailure(operation: "set" | "get" | "delete" | "all"): void;
}

function createFakeMacKeyring(): FakeKeyringHarness {
  const entries = new Map<string, string>();
  const calls: FakeKeyringCall[] = [];
  const failures = new Map<string, KeychainCommandResult>();
  const keyFor = (service: string, account: string) => `${service}\0${account}`;

  const parseInteractiveSet = (stdin: string): { service: string; account: string; secret: string } | undefined => {
    const trimmed = stdin.trim();
    const match = /^add-generic-password\s+-U\s+-s\s+"((?:[^"\\]|\\.)*)"\s+-a\s+"((?:[^"\\]|\\.)*)"\s+-w\s+"((?:[^"\\]|\\.)*)"$/.exec(trimmed);
    if (!match) return undefined;
    const unescape = (value: string) => value.replace(/\\(["\\])/g, "$1");
    return {
      service: unescape(match[1]),
      account: unescape(match[2]),
      secret: unescape(match[3]),
    };
  };

  const flagValue = (args: readonly string[], flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };

  const runner: KeychainCommandRunner = (input: KeychainCommandInput): KeychainCommandResult => {
    calls.push({ command: input.command, args: [...input.args], stdin: input.stdin });
    if (input.args[0] === "-i") {
      const fail = failures.get("set") ?? failures.get("all");
      if (fail) return fail;
      const parsed = parseInteractiveSet(input.stdin ?? "");
      if (!parsed) return { status: 2, stdout: "", stderr: "invalid interactive security command" };
      entries.set(keyFor(parsed.service, parsed.account), parsed.secret);
      return { status: 0, stdout: "", stderr: "" };
    }
    const subcommand = input.args[0];
    const service = flagValue(input.args, "-s") ?? "";
    const account = flagValue(input.args, "-a") ?? "";
    if (subcommand === "find-generic-password") {
      const fail = failures.get("get") ?? failures.get("all");
      if (fail) return fail;
      const value = entries.get(keyFor(service, account));
      if (value === undefined) return { status: 44, stdout: "", stderr: "SecKeychainSearchCopyNext: The specified item could not be found in the keychain." };
      return { status: 0, stdout: `${value}\n`, stderr: "" };
    }
    if (subcommand === "delete-generic-password") {
      const fail = failures.get("delete") ?? failures.get("all");
      if (fail) return fail;
      const deleted = entries.delete(keyFor(service, account));
      if (!deleted) return { status: 44, stdout: "", stderr: "The specified item could not be found in the keychain." };
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 2, stdout: "", stderr: `unexpected args: ${input.args.join(" ")}` };
  };

  return {
    runner,
    calls,
    entries,
    setFailure(operation, result) {
      failures.set(operation, result);
    },
    clearFailure(operation) {
      failures.delete(operation);
    },
  };
}

function createFakeLibsecret(): FakeKeyringHarness {
  const entries = new Map<string, string>();
  const calls: FakeKeyringCall[] = [];
  const failures = new Map<string, KeychainCommandResult>();
  const keyFor = (service: string, account: string) => `${service}\0${account}`;

  const attrValue = (args: readonly string[], name: string): string => {
    const index = args.indexOf(name);
    return index >= 0 ? (args[index + 1] ?? "") : "";
  };

  const runner: KeychainCommandRunner = (input: KeychainCommandInput): KeychainCommandResult => {
    calls.push({ command: input.command, args: [...input.args], stdin: input.stdin });
    const subcommand = input.args[0];
    const service = attrValue(input.args, "service");
    const account = attrValue(input.args, "account");
    if (subcommand === "store") {
      const fail = failures.get("set") ?? failures.get("all");
      if (fail) return fail;
      if (!input.args.includes("--label")) return { status: 2, stdout: "", stderr: "missing --label" };
      if (!service || !account || input.stdin === undefined) return { status: 2, stdout: "", stderr: "missing attributes or stdin" };
      entries.set(keyFor(service, account), input.stdin);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (subcommand === "lookup") {
      const fail = failures.get("get") ?? failures.get("all");
      if (fail) return fail;
      const value = entries.get(keyFor(service, account));
      if (value === undefined) return { status: 1, stdout: "", stderr: "" };
      return { status: 0, stdout: `${value}\n`, stderr: "" };
    }
    if (subcommand === "clear") {
      const fail = failures.get("delete") ?? failures.get("all");
      if (fail) return fail;
      const existed = entries.delete(keyFor(service, account));
      return { status: existed ? 0 : 1, stdout: "", stderr: "" };
    }
    return { status: 2, stdout: "", stderr: `unexpected subcommand: ${subcommand}` };
  };

  return {
    runner,
    calls,
    entries,
    setFailure(operation, result) {
      failures.set(operation, result);
    },
    clearFailure(operation) {
      failures.delete(operation);
    },
  };
}

function makeTempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-s4-keychain-"));
}

const CLEANUPS: string[] = [];

afterEach(() => {
  setKeychainEnvironmentForTests(undefined);
  while (CLEANUPS.length > 0) {
    const dir = CLEANUPS.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("S-4 backend detection and opt-out", () => {
  test("detects macOS keychain and Linux libsecret, and fails closed when disabled or headless", () => {
    assert.deepEqual(
      detectKeychainBackend({
        platform: "darwin",
        env: {},
        hasExecutable: (exe) => exe === "/usr/bin/security",
      }),
      { available: true, backend: "macos-keychain", executable: "/usr/bin/security" },
    );
    assert.deepEqual(
      detectKeychainBackend({
        platform: "darwin",
        env: {},
        hasExecutable: () => false,
      }),
      { available: false, reason: "missing-tool" },
    );

    assert.deepEqual(
      detectKeychainBackend({
        platform: "linux",
        env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
        hasExecutable: (exe) => exe === "secret-tool",
      }),
      { available: true, backend: "linux-libsecret", executable: "secret-tool" },
    );
    assert.deepEqual(
      detectKeychainBackend({
        platform: "linux",
        env: {},
        hasExecutable: () => true,
      }),
      { available: false, reason: "no-session-bus" },
    );
    assert.deepEqual(
      detectKeychainBackend({
        platform: "linux",
        env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
        hasExecutable: () => false,
      }),
      { available: false, reason: "missing-tool" },
    );
    assert.deepEqual(
      detectKeychainBackend({ platform: "win32", env: {}, hasExecutable: () => true }),
      { available: false, reason: "unsupported-platform" },
    );

    for (const flag of ["1", "true", "yes", "on", "TRUE"]) {
      assert.equal(isKeychainDisabled({ NEXUS_DISABLE_KEYCHAIN: flag }), true);
      assert.deepEqual(
        detectKeychainBackend({
          platform: "darwin",
          env: { NEXUS_DISABLE_KEYCHAIN: flag },
          hasExecutable: () => true,
        }),
        { available: false, reason: "disabled" },
      );
      assert.deepEqual(
        detectKeychainBackend({
          platform: "linux",
          env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", NEXUS_DISABLE_KEYCHAIN: flag },
          hasExecutable: () => true,
        }),
        { available: false, reason: "disabled" },
      );
    }
    assert.equal(isKeychainDisabled({ NEXUS_DISABLE_KEYCHAIN: "0" }), false);
  });

  test("derives deterministic home-scoped account identifiers", () => {
    const a1 = keychainAccountFor("/tmp/home-a", "openai");
    const a2 = keychainAccountFor("/tmp/home-a/.", "openai");
    const b1 = keychainAccountFor("/tmp/home-b", "openai");
    assert.equal(a1, a2);
    assert.notEqual(a1, b1);
    assert.ok(a1.endsWith(":openai"));
  });
});

describe("S-4 platform drivers avoid argv secret leakage", () => {
  test("macOS security passes secret over stdin (-i) with safe quoting, handles not-found vs locked", () => {
    const mac = createFakeMacKeyring();
    const env: KeychainEnvironment = {
      platform: "darwin",
      env: {},
      hasExecutable: (exe) => exe === "/usr/bin/security",
      runner: mac.runner,
    };
    const secret = 'sk-mac-"quote"\\slash-secret';
    const write = setKeychainSecret("acct-1", secret, env);
    assert.equal(write.stored, true);
    assert.equal(write.backend, "macos-keychain");
    assert.equal(mac.calls[0].command, "/usr/bin/security");
    assert.deepEqual(mac.calls[0].args, ["-i"]);
    assert.equal(mac.calls[0].args.join(" ").includes(secret), false, "secret must never be passed on argv");

    const read = getKeychainSecret("acct-1", env);
    assert.deepEqual(read, { status: "found", value: secret, backend: "macos-keychain" });

    mac.setFailure("get", { status: 36, stdout: "", stderr: "The user name or passphrase you entered is not correct." });
    const locked = getKeychainSecret("acct-1", env);
    assert.equal(locked.status, "error");
    assert.equal(locked.backend, "macos-keychain");
    assert.match(locked.error ?? "", /locked|denied|status 36/i);

    assert.equal(deleteKeychainSecret("acct-1", env).deleted, true);
    assert.equal(deleteKeychainSecret("acct-1", env).deleted, false);

    assert.throws(() => setKeychainSecret("acct-1", "bad\nline", env), /single-line/i);
    assert.throws(() => setKeychainSecret("acct-1", "", env), /non-empty/i);
  });

  test("Linux secret-tool passes secret over stdin and never invokes command without DBUS", () => {
    const lin = createFakeLibsecret();
    const headlessEnv: KeychainEnvironment = {
      platform: "linux",
      env: {},
      hasExecutable: (exe) => exe === "secret-tool",
      runner: lin.runner,
    };
    assert.equal(setKeychainSecret("acct-1", "sk-no-dbus", headlessEnv).stored, false);
    assert.equal(lin.calls.length, 0, "headless Linux without D-Bus must not spawn secret-tool");

    const dbusEnv: KeychainEnvironment = {
      platform: "linux",
      env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      hasExecutable: (exe) => exe === "secret-tool",
      runner: lin.runner,
    };
    const secret = "sk-linux-libsecret-secret-01";
    const write = setKeychainSecret("acct-1", secret, { ...dbusEnv, label: "Nexus OpenAI" });
    assert.equal(write.stored, true);
    assert.equal(write.backend, "linux-libsecret");
    assert.equal(lin.calls[0].command, "secret-tool");
    assert.equal(lin.calls[0].args.includes(secret), false, "secret must never appear in secret-tool argv");
    assert.equal(lin.calls[0].stdin, secret);

    assert.deepEqual(getKeychainSecret("acct-1", dbusEnv), {
      status: "found",
      value: secret,
      backend: "linux-libsecret",
    });
    assert.deepEqual(getKeychainSecret("missing", dbusEnv), {
      status: "not_found",
      backend: "linux-libsecret",
    });

    assert.equal(deleteKeychainSecret("acct-1", dbusEnv).deleted, true);
    assert.deepEqual(getKeychainSecret("acct-1", dbusEnv), {
      status: "not_found",
      backend: "linux-libsecret",
    });
  });
});

describe("S-4 API key store with config.env fallback", () => {
  test("does not fall back to a stale config.env key when an available keychain returns an error", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const env: KeychainEnvironment = {
      platform: "darwin",
      env: {},
      home,
      hasExecutable: () => true,
      runner: mac.runner,
    };
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-stale-fallback", home);
    mac.setFailure("get", { status: 36, stdout: "", stderr: "The keychain is locked." });

    assert.equal(readApiKey("OPENAI_API_KEY", env), undefined);
  });

  test("prefers keychain and removes stale config.env secret; falls back to private 0600 config.env when unavailable", () => {
    for (const [label, platform, harness, extraEnv] of [
      ["darwin", "darwin", createFakeMacKeyring(), {}],
      ["linux", "linux", createFakeLibsecret(), { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }],
    ] as const) {
      const home = makeTempHome();
      CLEANUPS.push(home);
      const env: KeychainEnvironment = {
        platform,
        env: extraEnv,
        home,
        hasExecutable: () => true,
        runner: harness.runner,
      };
      const cfgPath = path.join(home, ".config/nexus/config.env");
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(cfgPath, "NEXUS_PROVIDER=openai\nOPENAI_API_KEY=sk-stale-file-key\nNEXUS_MODEL=gpt-4o\n", { mode: 0o600 });

      const stored = storeApiKey("OPENAI_API_KEY", `sk-live-${label}`, env);
      assert.equal(stored.storage, "keychain");
      assert.deepEqual(readApiKey("OPENAI_API_KEY", env), {
        value: `sk-live-${label}`,
        storage: "keychain",
        backend: platform === "darwin" ? "macos-keychain" : "linux-libsecret",
      });
      const afterEnv = fs.readFileSync(cfgPath, "utf8");
      assert.equal(afterEnv.includes("sk-stale-file-key"), false, "stale config.env secret must be purged");
      assert.equal(parseDotenv(afterEnv).NEXUS_PROVIDER, "openai");
      assert.equal(parseDotenv(afterEnv).NEXUS_MODEL, "gpt-4o");

      const deleted = deleteApiKey("OPENAI_API_KEY", env);
      assert.equal(deleted.removedFromKeychain, true);
      assert.equal(readApiKey("OPENAI_API_KEY", env), undefined);
    }

    const fallbackHome = makeTempHome();
    CLEANUPS.push(fallbackHome);
    const fallbackEnv: KeychainEnvironment = {
      platform: "linux",
      env: {},
      home: fallbackHome,
      hasExecutable: () => true,
      runner: () => ({ status: 1, stdout: "", stderr: "unavailable" }),
    };
    const fallbackWrite = storeApiKey("ANTHROPIC_API_KEY", "sk-ant-fallback-01", fallbackEnv);
    assert.equal(fallbackWrite.storage, "config.env");
    const configEnvPath = path.join(fallbackHome, ".config/nexus/config.env");
    assert.equal(fs.statSync(path.dirname(configEnvPath)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(configEnvPath).mode & 0o777, 0o600);
    assert.deepEqual(readApiKey("ANTHROPIC_API_KEY", fallbackEnv), {
      value: "sk-ant-fallback-01",
      storage: "config.env",
      file: configEnvPath,
    });
    assert.equal(readConfigEnvSecret("ANTHROPIC_API_KEY", fallbackHome), "sk-ant-fallback-01");

    const cleared = deleteApiKey("ANTHROPIC_API_KEY", fallbackEnv);
    assert.equal(cleared.removedFromConfigEnv, true);
    assert.equal(readApiKey("ANTHROPIC_API_KEY", fallbackEnv), undefined);
  });

  test("refuses symlinked config.env and invalid names/values", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const target = path.join(home, "outside.env");
    fs.writeFileSync(target, "OPENAI_API_KEY=sk-outside\n", "utf8");
    const cfgDir = path.join(home, ".config/nexus");
    fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(target, path.join(cfgDir, "config.env"));

    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), undefined);
    assert.throws(() => writeConfigEnvSecret("OPENAI_API_KEY", "sk-new", home), /symlink|regular file/i);
    assert.throws(() => removeConfigEnvSecret("OPENAI_API_KEY", home), /symlink|regular file/i);
    assert.throws(() => writeConfigEnvSecret("bad-name", "sk-new", home), /invalid.*variable/i);
    assert.throws(() => writeConfigEnvSecret("OPENAI_API_KEY", "line1\nline2", home), /single-line/i);
  });
});

describe("S-4 credentials.ts keychain integration & fail-closed behavior", () => {
  test("saves API key in keychain without writing plaintext secret to credentials.json, and removes both on delete", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const mac = createFakeMacKeyring();
    setKeychainEnvironmentForTests({
      platform: "darwin",
      env: {},
      home,
      service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security",
      runner: mac.runner,
    });

    const apiKey = "sk-openai-keychain-only-secret";
    saveCredential("openai", { type: "api", key: apiKey, savedAt: "2026-12-10T00:00:00Z" });

    const credsFile = credentialsPath();
    const raw = fs.readFileSync(credsFile, "utf8");
    assert.equal(raw.includes(apiKey), false, "credentials.json must not hold plaintext secret when stored in keychain");
    assert.equal(fs.statSync(credsFile).mode & 0o777, 0o600);

    const resolved = resolveCredential("openai", "OPENAI_API_KEY");
    assert.equal(resolved?.source, "Nexus");
    assert.equal(resolved?.storage, "keychain");
    assert.equal(resolved?.backend, "macos-keychain");
    assert.equal(resolved?.credential.type, "api");
    if (resolved?.credential.type === "api") {
      assert.equal(resolved.credential.key, apiKey);
    }

    // Fail-closed: if the keychain becomes locked/unavailable, a keychain pointer never fabricates a fallback key.
    mac.setFailure("get", { status: 36, stdout: "", stderr: "locked" });
    assert.equal(resolveCredential("openai", "OPENAI_API_KEY"), undefined);
    mac.clearFailure("get");

    assert.equal(removeCredential("openai"), true);
    assert.equal(mac.entries.size, 0, "removeCredential must remove keychain entry too");
    assert.equal(resolveCredential("openai", "OPENAI_API_KEY"), undefined);
  });

  test("falls back to ~/.config/nexus/config.env in resolveCredential and rolls back keychain on local endpoint setup failure", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const lin = createFakeLibsecret();
    setKeychainEnvironmentForTests({
      platform: "linux",
      env: {},
      home,
      hasExecutable: () => true,
      runner: lin.runner,
    });

    // Simulate config.env fallback key when keychain is unavailable (headless Linux without D-Bus).
    writeConfigEnvSecret("ANTHROPIC_API_KEY", "sk-ant-cfg-fallback", home);
    const resolved = resolveCredential("anthropic", "ANTHROPIC_API_KEY");
    assert.equal(resolved?.storage, "config.env");
    assert.equal(resolved?.credential.type, "api");
    if (resolved?.credential.type === "api") {
      assert.equal(resolved.credential.key, "sk-ant-cfg-fallback");
    }

    // Now enable D-Bus keychain and test local endpoint setup + atomic rollback.
    setKeychainEnvironmentForTests({
      platform: "linux",
      env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      home,
      hasExecutable: () => true,
      runner: lin.runner,
    });

    const endpoint = "http://127.0.0.1:18765/v1";
    assert.equal(saveLocalEndpointCredential(endpoint, "sk-local-v1"), true);
    assert.equal(fs.readFileSync(credentialsPath(), "utf8").includes("sk-local-v1"), false);
    assert.deepEqual(localEndpointCredential(endpoint), { origin: "http://127.0.0.1:18765", key: "sk-local-v1" });
    assert.deepEqual(localEndpointCredentials(), [{ origin: "http://127.0.0.1:18765", key: "sk-local-v1" }]);

    assert.throws(
      () => commitLocalEndpointSetup(endpoint, "sk-local-v2", () => { throw new Error("settings boom"); }),
      /settings boom/,
    );
    assert.deepEqual(localEndpointCredential(endpoint), { origin: "http://127.0.0.1:18765", key: "sk-local-v1" });
  });

  test("removeCredential fails closed when deleting a keychain-backed secret fails or keychain is unavailable", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const mac = createFakeMacKeyring();
    const activeEnv: KeychainEnvironment = {
      platform: "darwin",
      env: {},
      home,
      service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security",
      runner: mac.runner,
    };
    setKeychainEnvironmentForTests(activeEnv);

    saveCredential("openai", { type: "api", key: "sk-openai-locked-remove", savedAt: "2026-12-10T00:00:00Z" });
    assert.equal(mac.entries.size, 1);

    // 1. Keychain locked/error during delete must keep reference in credentials.json and fail closed.
    mac.setFailure("delete", { status: 36, stdout: "", stderr: "locked" });
    assert.throws(() => removeCredential("openai"), /keychain/i);
    assert.equal(mac.entries.size, 1);
    const storeAfterErr = JSON.parse(fs.readFileSync(credentialsPath(), "utf8")) as { providers: Record<string, unknown> };
    assert.ok("openai" in storeAfterErr.providers, "reference must remain when keychain delete errors");
    mac.clearFailure("delete");

    // 2. Keychain unavailable during delete must keep reference in credentials.json and fail closed.
    setKeychainEnvironmentForTests({ ...activeEnv, env: { NEXUS_DISABLE_KEYCHAIN: "1" } });
    assert.throws(() => removeCredential("openai"), /keychain.*unavailable/i);
    assert.equal(mac.entries.size, 1);
    const storeAfterUnavail = JSON.parse(fs.readFileSync(credentialsPath(), "utf8")) as { providers: Record<string, unknown> };
    assert.ok("openai" in storeAfterUnavail.providers, "reference must remain when keychain is unavailable");

    // 3. Once keychain is accessible again, removeCredential removes both keychain entry and reference.
    setKeychainEnvironmentForTests(activeEnv);
    assert.equal(removeCredential("openai"), true);
    assert.equal(mac.entries.size, 0);
    const storeAfterOk = JSON.parse(fs.readFileSync(credentialsPath(), "utf8")) as { providers: Record<string, unknown> };
    assert.equal("openai" in storeAfterOk.providers, false);

    // 4. Out-of-band keychain removal still allows cleaning up the stale reference cleanly.
    saveCredential("anthropic", { type: "api", key: "sk-ant-stale-ref", savedAt: "2026-12-10T00:00:00Z" });
    mac.entries.clear();
    assert.equal(removeCredential("anthropic"), true);
    const storeAfterStale = JSON.parse(fs.readFileSync(credentialsPath(), "utf8")) as { providers: Record<string, unknown> };
    assert.equal("anthropic" in storeAfterStale.providers, false);
  });

  test("restores the previous keychain secret when saving its store reference fails", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const mac = createFakeMacKeyring();
    const dir = path.dirname(credentialsPath());
    const activeEnv: KeychainEnvironment = {
      platform: "darwin",
      env: {},
      home,
      service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security",
      runner: mac.runner,
    };
    setKeychainEnvironmentForTests(activeEnv);
    saveCredential("openai", { type: "api", key: "sk-before-failed-update", savedAt: "2026-12-10T00:00:00Z" });
    const previousStore = fs.readFileSync(credentialsPath(), "utf8");
    const previousAccount = keychainAccountFor(home, "openai");
    let sabotage = true;
    setKeychainEnvironmentForTests({
      ...activeEnv,
      runner(input) {
        if (input.args[0] === "-i" && !sabotage) fs.chmodSync(dir, 0o700);
        const result = mac.runner(input);
        if (input.args[0] === "-i" && sabotage) {
          sabotage = false;
          fs.chmodSync(dir, 0o500);
        }
        return result;
      },
    });

    try {
      assert.throws(
        () => saveCredential("openai", { type: "api", key: "sk-after-failed-update", savedAt: "2026-12-10T00:01:00Z" }),
        /permission|read.only|EACCES|EPERM/i,
      );
      assert.equal(mac.entries.get(`${DEFAULT_KEYCHAIN_SERVICE}\0${previousAccount}`), "sk-before-failed-update");
      assert.equal(fs.readFileSync(credentialsPath(), "utf8"), previousStore);
      assert.equal(resolveCredential("openai", "OPENAI_API_KEY")?.credential.type, "api");
      const resolved = resolveCredential("openai", "OPENAI_API_KEY");
      assert.equal(resolved?.credential.type === "api" ? resolved.credential.key : undefined, "sk-before-failed-update");
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  test("does not replace an existing keychain reference with plaintext when the keychain becomes unavailable", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const mac = createFakeMacKeyring();
    const activeEnv: KeychainEnvironment = {
      platform: "darwin",
      env: {},
      home,
      service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security",
      runner: mac.runner,
    };
    setKeychainEnvironmentForTests(activeEnv);
    saveCredential("openai", { type: "api", key: "sk-before-keychain-lock", savedAt: "2026-12-10T00:00:00Z" });
    const previousStore = fs.readFileSync(credentialsPath(), "utf8");
    setKeychainEnvironmentForTests({ ...activeEnv, env: { NEXUS_DISABLE_KEYCHAIN: "1" } });

    assert.throws(
      () => saveCredential("openai", { type: "api", key: "sk-must-not-be-written-plaintext", savedAt: "2026-12-10T00:01:00Z" }),
      /keychain.*unavailable|could not.*keychain/i,
    );
    assert.equal(fs.readFileSync(credentialsPath(), "utf8"), previousStore);
    assert.equal(mac.entries.get(`${DEFAULT_KEYCHAIN_SERVICE}\0${keychainAccountFor(home, "openai")}`), "sk-before-keychain-lock");
  });

  test("restores a deleted keychain secret when removing its store reference fails", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const mac = createFakeMacKeyring();
    const dir = path.dirname(credentialsPath());
    const activeEnv: KeychainEnvironment = {
      platform: "darwin",
      env: {},
      home,
      service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security",
      runner: mac.runner,
    };
    setKeychainEnvironmentForTests(activeEnv);
    saveCredential("openai", { type: "api", key: "sk-before-failed-remove", savedAt: "2026-12-10T00:00:00Z" });
    const previousStore = fs.readFileSync(credentialsPath(), "utf8");
    const previousAccount = keychainAccountFor(home, "openai");
    let sabotage = true;
    setKeychainEnvironmentForTests({
      ...activeEnv,
      runner(input) {
        if (input.args[0] === "-i" && !sabotage) fs.chmodSync(dir, 0o700);
        const result = mac.runner(input);
        if (input.args[0] === "delete-generic-password" && sabotage) {
          sabotage = false;
          fs.chmodSync(dir, 0o500);
        }
        return result;
      },
    });

    try {
      assert.throws(() => removeCredential("openai"), /permission|read.only|EACCES|EPERM/i);
      assert.equal(mac.entries.get(`${DEFAULT_KEYCHAIN_SERVICE}\0${previousAccount}`), "sk-before-failed-remove");
      assert.equal(fs.readFileSync(credentialsPath(), "utf8"), previousStore);
      const resolved = resolveCredential("openai", "OPENAI_API_KEY");
      assert.equal(resolved?.credential.type === "api" ? resolved.credential.key : undefined, "sk-before-failed-remove");
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });
});
