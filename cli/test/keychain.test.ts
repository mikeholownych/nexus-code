import { describe, test, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseDotenv } from "dotenv";
import {
  ApiKeyDeletionError,
  DEFAULT_KEYCHAIN_SERVICE,
  deleteApiKey,
  deleteKeychainSecret,
  detectKeychainBackend,
  getKeychainSecret,
  isKeychainDisabled,
  keychainAccountFor,
  keychainNotice,
  readApiKey,
  readConfigEnvSecret,
  removeConfigEnvSecret,
  setKeychainEnvironmentForTests,
  setConfigEnvWriteChunkLimitForTests,
  setConfigEnvRemoveFailureForTests,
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
  hasUnavailableLocalEndpointCredential,
  localEndpointCredential,
  localEndpointCredentials,
  removeCredential,
  replaceCredential,
  resolveCredential,
  saveCredential,
  saveLocalEndpointCredential,
  setCredentialStoreWriteForTests,
} from "../src/credentials.js";
import { environmentCredential, mayBindCredential, setCredentialAuthority, storedCredentialFor } from "../src/client.js";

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
const API_KEY_ENV = [
  "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY", "GROQ_API_KEY", "TOGETHER_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY",
  "FIREWORKS_API_KEY", "CEREBRAS_API_KEY", "PERPLEXITY_API_KEY", "CLOUDFLARE_API_KEY", "AZURE_OPENAI_API_KEY",
  "LOCAL_LLM_API_KEY", "NEXUS_API_KEY",
];
let priorApiKeyEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  priorApiKeyEnv = Object.fromEntries(API_KEY_ENV.map((name) => [name, process.env[name]]));
  for (const name of API_KEY_ENV) delete process.env[name];
});

afterEach(() => {
  setKeychainEnvironmentForTests(undefined);
  setConfigEnvWriteChunkLimitForTests(undefined);
  setConfigEnvRemoveFailureForTests(undefined);
  setCredentialStoreWriteForTests(undefined);
  for (const name of API_KEY_ENV) {
    const value = priorApiKeyEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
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
        hasExecutable: (exe) => exe === "/usr/bin/secret-tool",
      }),
      { available: true, backend: "linux-libsecret", executable: "/usr/bin/secret-tool" },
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

  test("does not fall back to plaintext when an available keychain rejects a write", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    mac.setFailure("set", { status: 1, stdout: "", stderr: "keychain locked" });
    const options: KeychainEnvironment = {
      platform: "darwin", env: {}, home, hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    setKeychainEnvironmentForTests(options);
    assert.throws(() => storeApiKey("OPENAI_API_KEY", "sk-operational-failure", options), /keychain helper failed/i);
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), undefined);
  });

  test("reports a failed keychain replacement without hiding the prior key as a successful update", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const options: KeychainEnvironment = {
      platform: "darwin", env: {}, home, hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    setKeychainEnvironmentForTests(options);
    storeApiKey("OPENAI_API_KEY", "sk-existing-keychain", options);
    mac.setFailure("set", { status: 1, stdout: "", stderr: "keychain locked" });
    assert.throws(() => storeApiKey("OPENAI_API_KEY", "sk-replacement", options), /available OS keychain/i);
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), undefined);
    mac.clearFailure("set");
    assert.equal(readApiKey("OPENAI_API_KEY", options)?.value, "sk-existing-keychain");
  });

  test("treats an empty keychain item as an error and never uses plaintext fallback", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const options: KeychainEnvironment = {
      platform: "darwin", env: {}, home, hasExecutable: (exe) => exe === "/usr/bin/security",
      runner(input) {
        if (input.args[0] === "find-generic-password") return { status: 0, stdout: "\n", stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      },
    };
    setKeychainEnvironmentForTests(options);
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-stale-plaintext", home);
    assert.equal(getKeychainSecret(keychainAccountFor(home, "OPENAI_API_KEY"), options).status, "error");
    assert.equal(readApiKey("OPENAI_API_KEY", options), undefined);
  });

  test("serializes dotenv values containing a comment marker without truncation", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-part#tail", home);
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), "sk-part#tail");
  });

  test("round-trips quotes and literal backslash escapes through config.env unchanged", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    for (const secret of ['sk-"quoted"-tail', String.raw`sk-literal-\n-tail`, String.raw`sk-literal-\r-tail`]) {
      writeConfigEnvSecret("OPENAI_API_KEY", secret, home);
      assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), secret);
    }
    assert.throws(
      () => writeConfigEnvSecret("OPENAI_API_KEY", "sk-'double-\"-backtick-`", home),
      /cannot be represented safely/i,
    );
  });

  test("writes the complete fallback value across short filesystem writes", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setConfigEnvWriteChunkLimitForTests(2);
    writeConfigEnvSecret("OPENAI_API_KEY", `sk-${"x".repeat(64)}`, home);
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), `sk-${"x".repeat(64)}`);
    assert.equal(fs.statSync(path.join(home, ".config", "nexus", "config.env")).mode & 0o777, 0o600);
  });

  test("removes dotenv colon assignments and preserves key-like text inside multiline values", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const file = path.join(home, ".config", "nexus", "config.env");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, 'OTHER="first line\nOPENAI_API_KEY=not-an-assignment\nlast line"\nOPENAI_API_KEY: sk-colon-value\n', { mode: 0o600 });
    assert.equal(removeConfigEnvSecret("OPENAI_API_KEY", home), true);
    const retained = fs.readFileSync(file, "utf8");
    assert.match(retained, /OPENAI_API_KEY=not-an-assignment/);
    assert.doesNotMatch(retained, /OPENAI_API_KEY: sk-colon-value/);
  });

  test("removes a multiline key whose closing quote starts at column zero without dropping later settings", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const file = path.join(home, ".config", "nexus", "config.env");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, 'OPENAI_API_KEY="first line\nsecond line\n"\nNEXUS_MODEL=keep-me\n', { mode: 0o600 });

    assert.equal(removeConfigEnvSecret("OPENAI_API_KEY", home), true);
    const retained = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(retained, /OPENAI_API_KEY|first line|second line/);
    assert.match(retained, /NEXUS_MODEL=keep-me/);
  });

  test("rejects an oversized macOS interactive key before invoking security", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const options: KeychainEnvironment = {
      platform: "darwin", env: {}, home, hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    const result = setKeychainSecret("account", `sk-${"x".repeat(2048)}`, options);
    assert.equal(result.stored, false);
    assert.equal(result.reason, "locked-or-error");
    assert.equal(mac.calls.length, 0);
  });

  test("rejects a Linux secret-tool key at its input limit before invoking the helper", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const linux = createFakeLibsecret();
    const options: KeychainEnvironment = {
      platform: "linux", env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, home,
      hasExecutable: () => true, runner: linux.runner,
    };
    const result = setKeychainSecret("account", "x".repeat(8192), options);
    assert.equal(result.stored, false);
    assert.equal(result.reason, "locked-or-error");
    assert.equal(linux.calls.length, 0, "oversized input must never reach secret-tool");
  });

  test("accepts a Linux key below the secret-tool input limit without changing its bytes", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const linux = createFakeLibsecret();
    const options: KeychainEnvironment = {
      platform: "linux", env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, home,
      hasExecutable: () => true, runner: linux.runner,
    };
    const secret = "x".repeat(8190);
    const result = setKeychainSecret("account", secret, options);
    assert.equal(result.stored, true);
    assert.equal(linux.entries.get(`${DEFAULT_KEYCHAIN_SERVICE}\0account`), secret);
  });

  test("refuses config.env paths whose parent directory is a symlink", () => {
    const home = makeTempHome();
    const outside = makeTempHome();
    CLEANUPS.push(home, outside);
    fs.mkdirSync(path.join(home, ".config"), { mode: 0o700 });
    fs.symlinkSync(outside, path.join(home, ".config", "nexus"));
    assert.throws(() => writeConfigEnvSecret("OPENAI_API_KEY", "sk-must-not-escape", home), /must not be symlinks/i);
    assert.equal(fs.existsSync(path.join(outside, "config.env")), false);
  });

  test("keeps a symlinked HOME contained at its resolved home directory", () => {
    const realHome = makeTempHome();
    const homeAlias = makeTempHome();
    CLEANUPS.push(realHome, homeAlias);
    fs.rmSync(homeAlias, { recursive: true, force: true });
    fs.symlinkSync(realHome, homeAlias, "dir");
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-home-alias", homeAlias);
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", homeAlias), "sk-home-alias");
    assert.equal(fs.existsSync(path.join(realHome, ".config", "nexus", "config.env")), true);
  });

  test("rolls back a keychain save when stale plaintext cleanup fails", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-old-plaintext", home);
    const mac = createFakeMacKeyring();
    const options: KeychainEnvironment = {
      platform: "darwin", env: {}, home, hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    setKeychainEnvironmentForTests(options);
    setConfigEnvRemoveFailureForTests(() => { throw new Error("injected fallback cleanup failure"); });
    assert.throws(() => storeApiKey("OPENAI_API_KEY", "sk-new-keychain", options), /old plaintext fallback/i);
    assert.equal(mac.entries.size, 0, "the keychain write must be rolled back when the fallback cannot be removed");
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), "sk-old-plaintext");
  });

  test("putting a key back leaves a key that another process saved in the same millisecond", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    setKeychainEnvironmentForTests({ platform: "darwin", env: {}, home, hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner });
    const key = (value: string) => ({ type: "api" as const, key: value, savedAt: "2026-12-28T00:00:00.000Z" });
    const stored = () => [...mac.entries.values()];
    replaceCredential("openai", key("first"))();
    assert.deepEqual(stored(), []);
    saveCredential("openai", key("first"));
    replaceCredential("openai", key("second"))();
    assert.deepEqual(stored(), ["first"]);
    const undo = replaceCredential("openai", key("second"));
    saveCredential("openai", key("from another process"));
    undo();
    assert.deepEqual(stored(), ["from another process"]);

    const unread = replaceCredential("openai", key("third"));
    mac.setFailure("get", { status: 1, stdout: "", stderr: "keychain locked" });
    assert.throws(unread, /cannot be read, so it was left as it is/);
    assert.deepEqual(stored(), ["third"]);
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
      hasExecutable: (exe) => exe === "/usr/bin/secret-tool",
      runner: lin.runner,
    };
    assert.equal(setKeychainSecret("acct-1", "sk-no-dbus", headlessEnv).stored, false);
    assert.equal(lin.calls.length, 0, "headless Linux without D-Bus must not spawn secret-tool");

    const dbusEnv: KeychainEnvironment = {
      platform: "linux",
      env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      hasExecutable: (exe) => exe === "/usr/bin/secret-tool",
      runner: lin.runner,
    };
    const secret = "sk-linux-libsecret-secret-01";
    const write = setKeychainSecret("acct-1", secret, { ...dbusEnv, label: "Nexus OpenAI" });
    assert.equal(write.stored, true);
    assert.equal(write.backend, "linux-libsecret");
    assert.equal(lin.calls[0].command, "/usr/bin/secret-tool");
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

    assert.throws(() => deleteApiKey("ANTHROPIC_API_KEY", fallbackEnv), (error: unknown) => {
      assert.ok(error instanceof ApiKeyDeletionError);
      assert.match(error.message, /OS keychain is unavailable/i);
      assert.deepEqual(error.result, { removedFromKeychain: false, removedFromConfigEnv: true });
      return true;
    });
    assert.equal(readApiKey("ANTHROPIC_API_KEY", fallbackEnv), undefined);
  });

  test("migrates a legacy config.env API key into an available OS keychain when it is read", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const options: KeychainEnvironment = {
      platform: "darwin", env: {}, home,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    const configEnv = path.join(home, ".config/nexus/config.env");
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-legacy-config-key", home);
    writeConfigEnvSecret("NEXUS_MODEL", "gpt-4o", home);

    assert.deepEqual(readApiKey("OPENAI_API_KEY", options), {
      value: "sk-legacy-config-key", storage: "keychain", backend: "macos-keychain",
    });
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), undefined);
    assert.equal(parseDotenv(fs.readFileSync(configEnv, "utf8")).NEXUS_MODEL, "gpt-4o");
    assert.equal(mac.entries.get(`${DEFAULT_KEYCHAIN_SERVICE}\0${keychainAccountFor(home, "OPENAI_API_KEY")}`), "sk-legacy-config-key");
  });

  // #1640: a locked keyring answers "not found" to a lookup and refuses the store. The key is already on disk, and
  // nothing says the keyring holds another one, so it is used; withholding it sent every request without a credential.
  test("uses a legacy config.env key when a locked keyring refuses to take it, and says so", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const options: KeychainEnvironment = {
      platform: "linux", env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" }, home,
      hasExecutable: () => true,
      runner: (input) => ({ status: 1, stdout: "", stderr: input.args[0] === "store" ? "Cannot create an item in a locked collection" : "" }),
    };
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-legacy-keychain-write-fails", home);
    const file = path.join(home, ".config/nexus/config.env");

    assert.deepEqual(readApiKey("OPENAI_API_KEY", options), { value: "sk-legacy-keychain-write-fails", storage: "config.env", file });
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), "sk-legacy-keychain-write-fails", "the only copy is kept");
    const notice = keychainNotice("OPENAI_API_KEY") ?? "";
    assert.match(notice, /OPENAI_API_KEY/);
    assert.match(notice, /keychain.*locked/i);
    assert.doesNotMatch(notice, /sk-legacy/, "a notice never carries the key");
  });

  test("a file fallback Nexus wrote is still used when the keyring comes back locked", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    assert.equal(storeApiKey("OPENAI_API_KEY", "sk-headless", { platform: "darwin", env: { NEXUS_DISABLE_KEYCHAIN: "1" }, home }).storage, "config.env");
    const mac = createFakeMacKeyring();
    mac.setFailure("all", { status: 36, stdout: "", stderr: "User interaction is not allowed." });

    const read = readApiKey("OPENAI_API_KEY", { platform: "darwin", env: {}, home, hasExecutable: () => true, runner: mac.runner });
    assert.equal(read?.value, "sk-headless");
    assert.equal(read?.storage, "config.env");
    assert.match(keychainNotice("OPENAI_API_KEY") ?? "", /did not accept OPENAI_API_KEY/);

    // The advice the notice gives works, and following it clears the notice.
    assert.equal(readApiKey("OPENAI_API_KEY", { platform: "darwin", env: { NEXUS_DISABLE_KEYCHAIN: "1" }, home })?.value, "sk-headless");
    assert.equal(keychainNotice("OPENAI_API_KEY"), undefined);
  });

  test("says why a config.env key is withheld when the keychain cannot be read, and forgets it once it can", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const options: KeychainEnvironment = { platform: "darwin", env: {}, home, hasExecutable: () => true, runner: mac.runner };
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-maybe-stale", home);
    mac.setFailure("get", { status: 36, stdout: "", stderr: "The keychain is locked." });

    assert.equal(readApiKey("OPENAI_API_KEY", options), undefined);
    assert.match(keychainNotice("OPENAI_API_KEY") ?? "", /OPENAI_API_KEY was not sent/);
    assert.doesNotMatch(keychainNotice("OPENAI_API_KEY") ?? "", /sk-maybe-stale/);
    assert.equal(keychainNotice("ANTHROPIC_API_KEY"), undefined, "a notice belongs to one variable");

    assert.equal(readApiKey("OPENAI_API_KEY", { ...options, env: { NEXUS_DISABLE_KEYCHAIN: "1" } })?.value, "sk-maybe-stale");
    assert.equal(keychainNotice("OPENAI_API_KEY"), undefined, "disabling the keychain clears the notice");
    assert.equal(readApiKey("OPENAI_API_KEY", options), undefined);
    assert.ok(keychainNotice("OPENAI_API_KEY"));

    mac.clearFailure("get");
    assert.equal(readApiKey("OPENAI_API_KEY", options)?.value, "sk-maybe-stale");
    assert.equal(keychainNotice("OPENAI_API_KEY"), undefined);
  });

  // The lookup said "not found", then the one storeApiKey repeats before it writes failed: the keychain may hold a newer key.
  test("withholds an unmarked config.env key when the keychain stops answering before the move, but not a marked one", () => {
    const run = (marked: boolean) => {
      const home = makeTempHome();
      CLEANUPS.push(home);
      const mac = createFakeMacKeyring();
      let lookups = 0;
      const options: KeychainEnvironment = {
        platform: "darwin", env: {}, home, hasExecutable: () => true,
        runner: (input) => {
          if (input.args[0] === "find-generic-password" && ++lookups > (marked ? 0 : 1)) return { status: 36, stdout: "", stderr: "The keychain is locked." };
          return mac.runner(input);
        },
      };
      if (marked) storeApiKey("OPENAI_API_KEY", "sk-in-the-file", { platform: "darwin", env: { NEXUS_DISABLE_KEYCHAIN: "1" }, home });
      else writeConfigEnvSecret("OPENAI_API_KEY", "sk-in-the-file", home);
      const read = readApiKey("OPENAI_API_KEY", options);
      assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), "sk-in-the-file");
      assert.equal(mac.entries.size, 0);
      return read;
    };
    assert.equal(run(false), undefined);
    assert.match(keychainNotice("OPENAI_API_KEY") ?? "", /OPENAI_API_KEY was not sent/);
    assert.equal(run(true)?.value, "sk-in-the-file", "the marker says the file is the authority");
  });

  // The keychain was unlocked, or another Nexus saved a key, between the first lookup and the move.
  test("never replaces a keychain key that appears while an unmarked config.env key is being moved", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const entry = `${DEFAULT_KEYCHAIN_SERVICE}\0${keychainAccountFor(home, "OPENAI_API_KEY")}`;
    let lookups = 0;
    const options: KeychainEnvironment = {
      platform: "darwin", env: {}, home, hasExecutable: () => true,
      runner: (input) => {
        if (input.args[0] === "find-generic-password" && ++lookups === 2) mac.entries.set(entry, "sk-newer-in-keychain");
        return mac.runner(input);
      },
    };
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-older-in-file", home);

    assert.deepEqual(readApiKey("OPENAI_API_KEY", options), { value: "sk-newer-in-keychain", storage: "keychain", backend: "macos-keychain" });
    assert.equal(mac.entries.get(entry), "sk-newer-in-keychain");
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), undefined, "the older copy is removed, as for any key found in the keychain");
  });

  test("prints a notice once while nothing changes, and drops it when config.env no longer has the key", (t) => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    mac.setFailure("get", { status: 36, stdout: "", stderr: "The keychain is locked." });
    const options: KeychainEnvironment = { platform: "darwin", env: {}, home, hasExecutable: () => true, runner: mac.runner };
    const printed: string[] = [];
    t.mock.method(process.stderr, "write", (chunk: string) => { printed.push(chunk); return true; });
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-locked-away", home);

    readApiKey("OPENAI_API_KEY", options);
    readApiKey("OPENAI_API_KEY", options);
    assert.equal(printed.length, 1);
    assert.match(printed[0], /^nexus: OPENAI_API_KEY was not sent/);

    // Every way to have no usable file key: the line is gone, or its fallback marker is invalid or has no key.
    const file = path.join(home, ".config/nexus/config.env");
    const marker = "NEXUS_KEYCHAIN_FALLBACK_OPENAI_API_KEY";
    for (const content of ["", `${marker}=2\nOPENAI_API_KEY=sk-locked-away\n`, `${marker}=1\n`]) {
      fs.rmSync(file);
      writeConfigEnvSecret("OPENAI_API_KEY", "sk-locked-away", home);
      readApiKey("OPENAI_API_KEY", options);
      assert.ok(keychainNotice("OPENAI_API_KEY"));
      fs.writeFileSync(file, content, { mode: 0o600 });
      assert.equal(readApiKey("OPENAI_API_KEY", options), undefined);
      assert.equal(keychainNotice("OPENAI_API_KEY"), undefined, `advice to use a copy that is not there: ${JSON.stringify(content)}`);
    }
  });

  test("does not blame the keychain when config.env is what could not be updated", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const options: KeychainEnvironment = { platform: "darwin", env: {}, home, hasExecutable: () => true, runner: mac.runner };
    const file = path.join(home, ".config/nexus/config.env");
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-kept-in-file", home);
    setConfigEnvRemoveFailureForTests(() => { throw new Error("injected cleanup failure"); });

    // Rolled back completely: the file still holds the key and the keychain holds nothing.
    assert.deepEqual(readApiKey("OPENAI_API_KEY", options), { value: "sk-kept-in-file", storage: "config.env", file });
    assert.equal(mac.entries.size, 0);
    assert.match(keychainNotice("OPENAI_API_KEY") ?? "", /config\.env could not be updated/);
    assert.doesNotMatch(keychainNotice("OPENAI_API_KEY") ?? "", /did not accept|Unlock/);

    // The rollback failed as well: nothing says which copy is right, so no key is sent and the user is told.
    mac.setFailure("delete", { status: 36, stdout: "", stderr: "The keychain is locked." });
    assert.equal(readApiKey("OPENAI_API_KEY", options), undefined);
    assert.match(keychainNotice("OPENAI_API_KEY") ?? "", /OPENAI_API_KEY was not sent.*part way/);
    assert.doesNotMatch(keychainNotice("OPENAI_API_KEY") ?? "", /did not accept|sk-kept/);

    // The keychain now holds the key, but the copy in config.env cannot be removed: still no key, and still said.
    assert.equal(mac.entries.size, 1);
    assert.equal(readApiKey("OPENAI_API_KEY", options), undefined);
    assert.match(keychainNotice("OPENAI_API_KEY") ?? "", /OPENAI_API_KEY was not sent.*could not be removed/);
  });

  test("reads a marked file fallback without rewriting it when the OS keychain is unavailable", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const options: KeychainEnvironment = {
      platform: "darwin", env: { NEXUS_DISABLE_KEYCHAIN: "1" }, home,
    };
    const stored = storeApiKey("OPENAI_API_KEY", "sk-explicit-file-fallback", options);
    assert.equal(stored.storage, "config.env");
    const file = path.join(home, ".config/nexus/config.env");
    const before = fs.statSync(file, { bigint: true });

    assert.deepEqual(readApiKey("OPENAI_API_KEY", options), {
      value: "sk-explicit-file-fallback", storage: "config.env", file,
    });
    const after = fs.statSync(file, { bigint: true });
    assert.equal(after.ino, before.ino, "a read does not replace the file while the OS keychain is unavailable");
  });

  test("routes the legacy LOCAL_LLM_API_KEY through the keychain-bound gateway credential path", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    setKeychainEnvironmentForTests({
      platform: "darwin", env: {}, home,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    });
    const endpoint = "https://gateway.example.test/v1";
    setCredentialAuthority({ LOCAL_LLM_ENDPOINT: endpoint, LOCAL_LLM_API_KEY: "sk-legacy-gateway-key" }, home, {});
    writeConfigEnvSecret("LOCAL_LLM_API_KEY", "sk-legacy-gateway-key", home);
    process.env.LOCAL_LLM_API_KEY = "sk-legacy-gateway-key"; // as loadEnvironment leaves the legacy dotenv value in process.env

    assert.equal(storedCredentialFor(endpoint), "sk-legacy-gateway-key");
    assert.equal(readConfigEnvSecret("LOCAL_LLM_API_KEY", home), undefined);
    assert.equal(environmentCredential(endpoint), undefined, "a config.env value is not reclassified as a shell credential");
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

  test("reports keychain deletion failures instead of returning a misleading result", () => {
    const keychainHome = makeTempHome();
    CLEANUPS.push(keychainHome);
    const mac = createFakeMacKeyring();
    const keychainEnv: KeychainEnvironment = {
      platform: "darwin", env: {}, home: keychainHome, hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    storeApiKey("OPENAI_API_KEY", "sk-delete-error", keychainEnv);
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-fallback-for-partial-delete", keychainHome);
    mac.setFailure("delete", { status: 36, stdout: "", stderr: "keychain locked" });
    assert.throws(() => deleteApiKey("OPENAI_API_KEY", keychainEnv), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /OS keychain deletion failed/i);
      assert.deepEqual((error as AggregateError & { result?: unknown }).result, { removedFromKeychain: false, removedFromConfigEnv: true });
      return true;
    });
    assert.equal(mac.entries.size, 1, "failed keychain deletion leaves the OS credential available for retry");
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", keychainHome), undefined, "the removed fallback is reported");
  });

  test("reports partial deletion when config.env is removed but an unavailable keychain may retain an orphaned key", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const available: KeychainEnvironment = {
      platform: "darwin", env: {}, home, hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    storeApiKey("OPENAI_API_KEY", "sk-orphaned-keychain-secret", available);
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-fallback-secret", home);
    const unavailable = { ...available, env: { NEXUS_DISABLE_KEYCHAIN: "1" } };

    assert.throws(() => deleteApiKey("OPENAI_API_KEY", unavailable), (error: unknown) => {
      assert.ok(error instanceof ApiKeyDeletionError);
      assert.match(error.message, /keychain.*unavailable/i);
      assert.deepEqual(error.result, { removedFromKeychain: false, removedFromConfigEnv: true });
      return true;
    });
    assert.equal(mac.entries.size, 1, "an inaccessible orphan must never be claimed as deleted");
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), undefined, "the fallback cleanup is reported as partial");
    setKeychainEnvironmentForTests(available);
    assert.equal(readApiKey("OPENAI_API_KEY", available), undefined, "an orphan must not become readable after keychain recovery");
  });

  test("allows a replacement keychain credential after an unconfirmed deletion", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const available: KeychainEnvironment = {
      platform: "darwin", env: {}, home, hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    storeApiKey("OPENAI_API_KEY", "sk-before-delete", available);
    const unavailable = { ...available, env: { NEXUS_DISABLE_KEYCHAIN: "1" } };
    assert.throws(() => deleteApiKey("OPENAI_API_KEY", unavailable), /keychain.*unavailable/i);

    assert.equal(storeApiKey("OPENAI_API_KEY", "sk-after-delete", available).storage, "keychain");
    assert.equal(readApiKey("OPENAI_API_KEY", available)?.value, "sk-after-delete");
  });

  test("reports an unavailable keychain when no config.env fallback can confirm deletion", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const keychainEnv: KeychainEnvironment = {
      platform: "darwin", env: {}, home, hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    storeApiKey("OPENAI_API_KEY", "sk-keychain-now-unavailable", keychainEnv);
    const unavailable = { ...keychainEnv, env: { NEXUS_DISABLE_KEYCHAIN: "1" } };

    assert.throws(() => deleteApiKey("OPENAI_API_KEY", unavailable), /OS keychain.*unavailable/i);
    assert.equal(mac.entries.size, 1, "the inaccessible keychain item is not claimed to be deleted");
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), undefined);
  });

  test("does not report deletion success when secret-tool returns no error but the key remains", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const linux = createFakeLibsecret();
    const env: KeychainEnvironment = {
      platform: "linux", env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, home,
      service: DEFAULT_KEYCHAIN_SERVICE, hasExecutable: () => true, runner: linux.runner,
    };
    storeApiKey("OPENAI_API_KEY", "sk-keychain-still-present", env);
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-fallback", home);
    linux.setFailure("delete", { status: 1, stdout: "", stderr: "" });

    assert.throws(() => deleteApiKey("OPENAI_API_KEY", env), /confirm.*keychain|keychain.*confirm/i);
    assert.deepEqual([...linux.entries.values()], ["sk-keychain-still-present"]);
  });

  test("reports config.env cleanup failures instead of returning a misleading result", () => {
    const fileHome = makeTempHome();
    CLEANUPS.push(fileHome);
    const fileEnv: KeychainEnvironment = { platform: "linux", env: {}, home: fileHome, hasExecutable: () => false };
    storeApiKey("ANTHROPIC_API_KEY", "sk-config-cleanup-error", fileEnv);
    setConfigEnvRemoveFailureForTests(() => { throw new Error("injected config cleanup failure"); });
    assert.throws(() => deleteApiKey("ANTHROPIC_API_KEY", fileEnv), /config\.env cleanup failed/i);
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
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-stale-plaintext-copy", home);
    saveCredential("openai", { type: "api", key: apiKey, savedAt: "2026-12-10T00:00:00Z" });
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), undefined, "keychain migration removes stale plaintext fallback");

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

    writeConfigEnvSecret("OPENAI_API_KEY", "sk-stale-plaintext-before-disconnect", home);
    assert.equal(removeCredential("openai"), true);
    assert.equal(mac.entries.size, 0, "removeCredential must remove keychain entry too");
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), undefined, "disconnect removes a stale fallback too");
    assert.equal(resolveCredential("openai", "OPENAI_API_KEY"), undefined);
  });

  test("rolls back provider keychain migration when stale config.env cleanup fails", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const mac = createFakeMacKeyring();
    setKeychainEnvironmentForTests({
      platform: "darwin", env: {}, home, service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    });
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-existing-file-key", home);
    setConfigEnvRemoveFailureForTests(() => { throw new Error("injected cleanup failure"); });

    assert.throws(
      () => saveCredential("openai", { type: "api", key: "sk-new-keychain-key", savedAt: "2026-12-10T00:00:00Z" }),
      /migration was rolled back/i,
    );

    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), "sk-existing-file-key");
    assert.deepEqual(JSON.parse(fs.readFileSync(credentialsPath(), "utf8")).providers, {});
    assert.equal(mac.entries.size, 0);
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
    let writes = 0;
    setCredentialStoreWriteForTests(() => {
      writes += 1;
      if (writes === 1) throw new Error("injected credential store write failure");
    });
    assert.throws(
      () => saveCredential("openai", { type: "api", key: "sk-after-failed-update", savedAt: "2026-12-10T00:01:00Z" }),
      /injected credential store write failure/,
    );
    assert.equal(writes, 2, "the compensation path must persist the unchanged credential record");
    assert.equal(mac.entries.get(`${DEFAULT_KEYCHAIN_SERVICE}\0${previousAccount}`), "sk-before-failed-update");
    assert.equal(fs.readFileSync(credentialsPath(), "utf8"), previousStore);
    const resolved = resolveCredential("openai", "OPENAI_API_KEY");
    assert.equal(resolved?.credential.type === "api" ? resolved.credential.key : undefined, "sk-before-failed-update");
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

  test("allows a saved keychain reference to reconnect after the helper confirms its old item is absent", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const mac = createFakeMacKeyring();
    setKeychainEnvironmentForTests({
      platform: "darwin", env: {}, home, service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    });
    saveCredential("openai", { type: "api", key: "sk-old", savedAt: "2026-12-10T00:00:00Z" });
    mac.entries.clear();
    assert.doesNotThrow(() => saveCredential("openai", { type: "api", key: "sk-reconnected", savedAt: "2026-12-10T00:01:00Z" }));
    const resolved = resolveCredential("openai", "OPENAI_API_KEY");
    assert.equal(resolved?.credential.type === "api" ? resolved.credential.key : undefined, "sk-reconnected");
  });

  test("local endpoint setup can replace a stale keychain reference only after confirmed absence", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const mac = createFakeMacKeyring();
    const active: KeychainEnvironment = {
      platform: "darwin", env: {}, home, service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    setKeychainEnvironmentForTests(active);
    const endpoint = "http://127.0.0.1:18765/v1";
    assert.equal(saveLocalEndpointCredential(endpoint, "sk-stale-endpoint-key"), true);
    mac.entries.clear(); // The keychain helper now returns confirmed not_found.

    assert.equal(commitLocalEndpointSetup(endpoint, "sk-reconnected-endpoint-key", () => undefined), true);
    assert.deepEqual(localEndpointCredential(endpoint), { origin: "http://127.0.0.1:18765", key: "sk-reconnected-endpoint-key" });
    assert.equal(mac.entries.size, 1);

    const beforeUnavailable = fs.readFileSync(credentialsPath(), "utf8");
    setKeychainEnvironmentForTests({ ...active, env: { NEXUS_DISABLE_KEYCHAIN: "1" } });
    assert.throws(
      () => commitLocalEndpointSetup(endpoint, "sk-must-not-replace-unavailable-reference", () => undefined),
      /could not safely update/i,
    );
    assert.equal(fs.readFileSync(credentialsPath(), "utf8"), beforeUnavailable);

    setKeychainEnvironmentForTests(active);
    mac.setFailure("get", { status: 1, stdout: "", stderr: "keychain locked" });
    assert.throws(
      () => commitLocalEndpointSetup(endpoint, "sk-must-not-replace-locked-reference", () => undefined),
      /could not safely update/i,
    );
    assert.equal(fs.readFileSync(credentialsPath(), "utf8"), beforeUnavailable);
  });

  test("does not persist a new Nexus credential in plaintext after an operational keychain write error", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const mac = createFakeMacKeyring();
    mac.setFailure("set", { status: 1, stdout: "", stderr: "keychain locked" });
    setKeychainEnvironmentForTests({
      platform: "darwin", env: {}, home, service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    });
    assert.throws(
      () => saveCredential("openai", { type: "api", key: "sk-never-plaintext", savedAt: "2026-12-10T00:00:00Z" }),
      (error: unknown) => error instanceof Error && /available OS keychain/i.test(error.message) && !error.message.includes("sk-never-plaintext"),
    );
    assert.throws(() => fs.readFileSync(credentialsPath(), "utf8"), { code: "ENOENT" });
  });

  test("restores the original file-backed tier after endpoint setup fails", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const endpoint = "http://127.0.0.1:18765/v1";
    setKeychainEnvironmentForTests({ platform: "darwin", env: { NEXUS_DISABLE_KEYCHAIN: "1" }, home });
    assert.equal(saveLocalEndpointCredential(endpoint, "sk-file-before"), true);
    const before = fs.readFileSync(credentialsPath(), "utf8");
    const mac = createFakeMacKeyring();
    setKeychainEnvironmentForTests({
      platform: "darwin", env: {}, home, service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    });
    assert.throws(() => commitLocalEndpointSetup(endpoint, "sk-replacement", () => { throw new Error("settings write failed"); }), /settings write failed/);
    assert.equal(fs.readFileSync(credentialsPath(), "utf8"), before);
    assert.equal(mac.entries.size, 0);
  });

  test("refuses to bind a supplied key when a saved endpoint reference is malformed", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const endpoint = "http://127.0.0.1:18765/v1";
    setKeychainEnvironmentForTests({ platform: "darwin", env: { NEXUS_DISABLE_KEYCHAIN: "1" }, home });
    saveLocalEndpointCredential(endpoint, "sk-original");
    const stored = JSON.parse(fs.readFileSync(credentialsPath(), "utf8")) as { providers: Record<string, unknown> };
    const id = Object.keys(stored.providers)[0];
    stored.providers[id] = { type: "api", storage: "keychain", backend: "invalid", account: "\n", savedAt: "bad" };
    fs.writeFileSync(credentialsPath(), `${JSON.stringify(stored)}\n`);
    assert.equal(mayBindCredential("sk-caller-supplied", endpoint), false);
  });

  test("refuses to overwrite or remove a malformed keychain marker", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    setKeychainEnvironmentForTests({ platform: "darwin", env: { NEXUS_DISABLE_KEYCHAIN: "1" }, home });
    const stored = {
      version: 1,
      providers: {
        openai: { type: "api", storage: "keychain", backend: "macos-keychain", account: "other-account", savedAt: "2026-12-10T00:00:00Z" },
      },
    } as { version: number; providers: Record<string, unknown> };
    fs.mkdirSync(path.dirname(credentialsPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(credentialsPath(), `${JSON.stringify(stored)}\n`, { mode: 0o600 });
    assert.throws(() => saveCredential("openai", { type: "api", key: "sk-new", savedAt: "2026-12-10T00:01:00Z" }), /reference is malformed/i);
    assert.throws(() => removeCredential("openai"), /reference is malformed/i);
    assert.deepEqual(JSON.parse(fs.readFileSync(credentialsPath(), "utf8")), stored);
    stored.providers.openai = { type: "oauth", storage: "keychain", access: "sk-not-a-file-credential", savedAt: "2026-12-10T00:00:00Z" };
    fs.writeFileSync(credentialsPath(), `${JSON.stringify(stored)}\n`, { mode: 0o600 });
    assert.equal(resolveCredential("openai", "OPENAI_API_KEY"), undefined);
    assert.throws(() => removeCredential("openai"), /reference is malformed/i);
  });

  test("refuses to bind a supplied key when the saved endpoint secret cannot be read", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const endpoint = "http://127.0.0.1:18765/v1";
    const mac = createFakeMacKeyring();
    const active: KeychainEnvironment = {
      platform: "darwin", env: {}, home, service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    setKeychainEnvironmentForTests(active);
    saveLocalEndpointCredential(endpoint, "sk-original");
    mac.setFailure("get", { status: 1, stdout: "", stderr: "keychain locked" });
    assert.equal(mayBindCredential("sk-caller-supplied", endpoint), false);
    assert.equal(
      mayBindCredential("sk-original", "http://127.0.0.1:18766/v1"),
      false,
      "an unreadable saved key must not be mistaken for an unrelated key at another origin",
    );
  });

  test("preserves a keychain reference when deletion was not confirmed", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const linux = createFakeLibsecret();
    const active: KeychainEnvironment = {
      platform: "linux", env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, home,
      hasExecutable: (exe) => exe === "/usr/bin/secret-tool", runner: linux.runner,
    };
    setKeychainEnvironmentForTests(active);
    saveCredential("openai", { type: "api", key: "sk-preserve", savedAt: "2026-12-10T00:00:00Z" });
    const before = fs.readFileSync(credentialsPath(), "utf8");
    setKeychainEnvironmentForTests({
      ...active,
      runner(input) {
        if (input.args[0] === "clear") return { status: 1, stdout: "", stderr: "" };
        return linux.runner(input);
      },
    });
    assert.throws(() => removeCredential("openai"), /preserving its stored reference/i);
    assert.equal(fs.readFileSync(credentialsPath(), "utf8"), before);
    assert.equal(linux.entries.size, 1);
  });

  test("restores a deleted keychain secret when removing its store reference fails", () => {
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
    saveCredential("openai", { type: "api", key: "sk-before-failed-remove", savedAt: "2026-12-10T00:00:00Z" });
    const previousStore = fs.readFileSync(credentialsPath(), "utf8");
    const previousAccount = keychainAccountFor(home, "openai");
    let writes = 0;
    setCredentialStoreWriteForTests(() => {
      writes += 1;
      if (writes === 1) throw new Error("injected credential store write failure");
    });
    assert.throws(() => removeCredential("openai"), /injected credential store write failure/);
    assert.equal(writes, 2, "the compensation path must persist the unchanged credential record");
    assert.equal(mac.entries.get(`${DEFAULT_KEYCHAIN_SERVICE}\0${previousAccount}`), "sk-before-failed-remove");
    assert.equal(fs.readFileSync(credentialsPath(), "utf8"), previousStore);
    const resolved = resolveCredential("openai", "OPENAI_API_KEY");
    assert.equal(resolved?.credential.type === "api" ? resolved.credential.key : undefined, "sk-before-failed-remove");
  });

  test("keeps a file fallback authoritative if an orphan keychain item becomes readable later", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const mac = createFakeMacKeyring();
    const available: KeychainEnvironment = {
      platform: "darwin", env: {}, home, service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    setKeychainEnvironmentForTests(available);
    assert.equal(storeApiKey("OPENAI_API_KEY", "sk-orphaned-old-key", available).storage, "keychain");

    const unavailable = { ...available, env: { NEXUS_DISABLE_KEYCHAIN: "1" } };
    setKeychainEnvironmentForTests(unavailable);
    assert.equal(storeApiKey("OPENAI_API_KEY", "sk-new-file-fallback", unavailable).storage, "config.env");

    setKeychainEnvironmentForTests(available);
    assert.equal(readApiKey("OPENAI_API_KEY", available)?.value, "sk-new-file-fallback");
  });

  test("stores a provider API key in config.env when the OS keychain is unavailable", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    setKeychainEnvironmentForTests({ platform: "darwin", env: { NEXUS_DISABLE_KEYCHAIN: "1" }, home });
    const secret = "sk-config-env-fallback-only";

    saveCredential("openai", { type: "api", key: secret, savedAt: "2026-12-10T00:00:00Z" });

    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), secret);
    assert.equal(fs.existsSync(credentialsPath()), false, "provider API keys must not fall back to credentials.json");
    const resolved = resolveCredential("openai", "OPENAI_API_KEY");
    assert.equal(resolved?.storage, "config.env");
    assert.equal(resolved?.credential.type === "api" ? resolved.credential.key : undefined, secret);
    assert.throws(() => removeCredential("openai"), (error: unknown) => {
      assert.ok(error instanceof ApiKeyDeletionError);
      assert.match(error.message, /OS keychain is unavailable/i);
      assert.deepEqual(error.result, { removedFromKeychain: false, removedFromConfigEnv: true });
      return true;
    });
    assert.equal(readConfigEnvSecret("OPENAI_API_KEY", home), undefined);
  });

  test("prefers the keychain over a config.env value already loaded into process.env", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({ OPENAI_API_KEY: "sk-stale-config-env" }, home, {});
    const mac = createFakeMacKeyring();
    setKeychainEnvironmentForTests({
      platform: "darwin", env: {}, home, service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    });
    writeConfigEnvSecret("OPENAI_API_KEY", "sk-stale-config-env", home);
    process.env.OPENAI_API_KEY = "sk-stale-config-env";
    saveCredential("openai", { type: "api", key: "sk-keychain-wins", savedAt: "2026-12-10T00:00:00Z" });

    const resolved = resolveCredential("openai", "OPENAI_API_KEY");

    assert.equal(resolved?.storage, "keychain");
    assert.equal(resolved?.credential.type === "api" ? resolved.credential.key : undefined, "sk-keychain-wins");
  });

  test("ignores an unreadable or symlinked config.env during credential discovery", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    const directory = path.join(home, ".config", "nexus");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = path.join(home, "outside-config.env");
    fs.writeFileSync(target, "OPENAI_API_KEY=sk-outside\n", { mode: 0o600 });
    fs.symlinkSync(target, path.join(directory, "config.env"));
    const options: KeychainEnvironment = { platform: "darwin", env: { NEXUS_DISABLE_KEYCHAIN: "1" }, home };

    assert.equal(readApiKey("OPENAI_API_KEY", options), undefined);
  });

  test("fails closed on a malformed credential store when checking endpoint credential binding", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const endpoint = "http://127.0.0.1:18765/v1";
    fs.mkdirSync(path.dirname(credentialsPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(credentialsPath(), "{ malformed", { mode: 0o600 });

    assert.equal(hasUnavailableLocalEndpointCredential(endpoint), true);
    assert.equal(mayBindCredential("sk-caller-supplied", endpoint), false);
  });

  test("reports a keychain rollback when deletion returns not-found but the uncommitted secret remains", () => {
    const home = makeTempHome();
    CLEANUPS.push(home);
    setCredentialAuthority({}, home);
    const mac = createFakeMacKeyring();
    const activeEnv: KeychainEnvironment = {
      platform: "darwin", env: {}, home, service: DEFAULT_KEYCHAIN_SERVICE,
      hasExecutable: (exe) => exe === "/usr/bin/security", runner: mac.runner,
    };
    setKeychainEnvironmentForTests(activeEnv);
    let writes = 0;
    setCredentialStoreWriteForTests(() => {
      writes += 1;
      if (writes === 1) throw new Error("injected credential store write failure");
    });
    setKeychainEnvironmentForTests({
      ...activeEnv,
      runner(input) {
        if (input.args[0] === "delete-generic-password") {
          return { status: 44, stdout: "", stderr: "item not found" };
        }
        return mac.runner(input);
      },
    });

    assert.throws(
      () => saveCredential("openai", { type: "api", key: "sk-uncommitted", savedAt: "2026-12-10T00:00:00Z" }),
      (error: unknown) => error instanceof AggregateError && /previous keychain state could not be restored/i.test(error.message),
    );
    assert.equal(mac.entries.get(`${DEFAULT_KEYCHAIN_SERVICE}\0${keychainAccountFor(home, "openai")}`), "sk-uncommitted");
    assert.equal(fs.existsSync(credentialsPath()), false);
  });
});
