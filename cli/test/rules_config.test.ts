import assert from "node:assert/strict";
import "./helpers/leak_guard.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { loadRulesConfig, readBoundedToml, RULES_CONFIG_DEFAULTS, RulesConfigError } from "../src/rules/config.js";
import { buildConfig, reloadRulesConfigForWorkspace } from "../src/config.js";

function fixture(): { home: string; workspace: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rules-config-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(path.join(home, ".config", "nexus"), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  return { home, workspace, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function operatorToml(f: { home: string }, body: string): void {
  fs.writeFileSync(path.join(f.home, ".config", "nexus", "nexus.toml"), body);
}

function projectToml(f: { workspace: string }, body: string): void {
  fs.writeFileSync(path.join(f.workspace, "nexus.toml"), body);
}

test("rules config defaults: legacy filenames, 32768 bytes and 4096 tokens", () => {
  const f = fixture();
  try {
    const config = loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true });
    assert.equal(config.instructionFiles, undefined);
    assert.equal(config.maxBytes, RULES_CONFIG_DEFAULTS.maxBytes);
    assert.equal(config.maxTokens, RULES_CONFIG_DEFAULTS.maxTokens);
    assert.equal(config.origins.instructionFiles, "default");
    assert.equal(config.origins.maxBytes, "default");
    assert.equal(config.origins.maxTokens, "default");
    assert.match(config.digest, /^[0-9a-f]{64}$/);
    assert.ok(Object.isFrozen(config));
  } finally {
    f.cleanup();
  }
});

test("operator rules apply and a trusted project narrows files and limits but cannot raise them", () => {
  const f = fixture();
  try {
    operatorToml(f, `
[execution]
max_turns = 7

[rules]
instruction_files = ["AGENTS.md", "CLAUDE.md", "TEAM.md"]
max_bytes = 16384
max_tokens = 2048
`);
    projectToml(f, `
[rules]
instruction_files = ["AGENTS.md", "CLAUDE.md"]
max_bytes = 8192
max_tokens = 1024
`);
    const config = loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true });
    assert.deepEqual(config.instructionFiles, ["AGENTS.md", "CLAUDE.md"]);
    assert.equal(config.origins.instructionFiles, "project");
    assert.equal(config.maxBytes, 8192);
    assert.equal(config.origins.maxBytes, "project");
    assert.equal(config.maxTokens, 1024);
    assert.equal(config.origins.maxTokens, "project");
    assert.equal(config.digest, loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }).digest);
  } finally {
    f.cleanup();
  }
});

test("an untrusted project nexus.toml is not read and cannot affect config", () => {
  const f = fixture();
  try {
    operatorToml(f, `[rules]\nmax_bytes = 2048\n`);
    projectToml(f, `not valid toml [[[`);
    const config = loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: false });
    assert.equal(config.maxBytes, 2048);
    assert.equal(config.maxTokens, RULES_CONFIG_DEFAULTS.maxTokens);
  } finally {
    f.cleanup();
  }
});

test("project cannot expand the operator instruction allowlist, raise a limit, or use a symlink", () => {
  const f = fixture();
  try {
    operatorToml(f, `[rules]\ninstruction_files = ["AGENTS.md", "CLAUDE.md"]\nmax_bytes = 1024\nmax_tokens = 512\n`);
    projectToml(f, `[rules]\ninstruction_files = ["AGENTS.md", "TEAM.md"]\n`);
    assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }),
      (error: unknown) => error instanceof RulesConfigError && error.field === "rules.instruction_files");

    projectToml(f, `[rules]\nmax_bytes = 2048\n`);
    assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }),
      (error: unknown) => error instanceof RulesConfigError && error.field === "rules.max_bytes");

    projectToml(f, `[rules]\nmax_tokens = 1024\n`);
    assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }),
      (error: unknown) => error instanceof RulesConfigError && error.field === "rules.max_tokens");

    fs.rmSync(path.join(f.workspace, "nexus.toml"));
    const outside = path.join(path.dirname(f.workspace), "outside.toml");
    fs.writeFileSync(outside, `[rules]\nmax_bytes = 100\n`);
    fs.symlinkSync(outside, path.join(f.workspace, "nexus.toml"));
    assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }),
      (error: unknown) => error instanceof RulesConfigError && /symlink/i.test(error.message));
  } finally {
    f.cleanup();
  }
});

test("malformed, unknown, duplicate, out-of-range and oversize rules configuration fails with field diagnostics", () => {
  const f = fixture();
  const bad: Array<[string, RegExp]> = [
    [`[rules]\nunknown = 1\n`, /unknown key/i],
    [`[rules]\nmax_bytes = 0\n`, /rules\.max_bytes/],
    [`[rules]\nmax_bytes = 262145\n`, /rules\.max_bytes/],
    [`[rules]\nmax_tokens = -1\n`, /rules\.max_tokens/],
    [`[rules]\nmax_tokens = 32769\n`, /rules\.max_tokens/],
    [`[rules]\nmax_bytes = "12"\n`, /rules\.max_bytes/],
    [`[rules]\ninstruction_files = ["CLAUDE.md"]\n`, /rules\.instruction_files/],
    [`[rules]\ninstruction_files = ["AGENTS.md", "../AGENTS.md"]\n`, /rules\.instruction_files/],
    [`[rules]\ninstruction_files = ["AGENTS.md", ".env"]\n`, /rules\.instruction_files/],
    [`[rules]\ninstruction_files = ["AGENTS.md", "credentials.md"]\n`, /rules\.instruction_files/],
    [`[rules]\nmax_bytes = 1\nmax_bytes = 2\n`, /malformed|duplicate|rules/i],
    [`[rules\nmax_bytes = 1\n`, /toml/i],
  ];
  try {
    for (const [body, expected] of bad) {
      operatorToml(f, body);
      assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }), expected, body);
    }
    operatorToml(f, `# ${"x".repeat(300_000)}\n`);
    assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }), /256 KiB/);
  } finally {
    f.cleanup();
  }
});

test("unrelated tables are ignored; explicit operator flags override limits and reject invalid values", () => {
  const f = fixture();
  try {
    operatorToml(f, `
[other]
anything = "allowed"

[rules]
max_bytes = 2048
max_tokens = 512
`);
    projectToml(f, `[rules]\nmax_bytes = 1024\n`);
    const config = loadRulesConfig({
      workspace: f.workspace, homeDir: f.home, trustedWorkspace: true,
      flags: { maxBytes: 4096, maxTokens: "256" },
    });
    assert.equal(config.maxBytes, 4096);
    assert.equal(config.origins.maxBytes, "flag");
    assert.equal(config.maxTokens, 256);
    assert.equal(config.origins.maxTokens, "flag");
    for (const flags of [{ maxBytes: 0 }, { maxBytes: "abc" }, { maxBytes: 262145 }, { maxTokens: -2 }, { maxTokens: true }]) {
      assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true, flags }),
        (error: unknown) => error instanceof RulesConfigError && /command line|rules-max/.test(error.message), JSON.stringify(flags));
    }
  } finally {
    f.cleanup();
  }
});

test("operator nexus.toml may be a symlink to a bounded regular file; rules validation still applies", () => {
  const f = fixture();
  try {
    const target = path.join(path.dirname(f.home), "operator-nexus.toml");
    fs.writeFileSync(target, `[rules]\nmax_tokens = 1000\n`);
    fs.symlinkSync(target, path.join(f.home, ".config", "nexus", "nexus.toml"));
    const config = loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true });
    assert.equal(config.maxTokens, 1000);
    fs.writeFileSync(target, `[rules]\nmax_tokens = 0\n`);
    assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }), /rules\.max_tokens/);
  } finally {
    f.cleanup();
  }
});

test("buildConfig exposes effective rules configuration and rejects invalid rule flags", () => {
  const f = fixture();
  try {
    const config = buildConfig({ workspace: f.workspace, rulesMaxBytes: "4096", rulesMaxTokens: "512" });
    assert.equal(config.rules?.maxBytes, 4096);
    assert.equal(config.rules?.maxTokens, 512);
    assert.equal(config.rules?.origins.maxBytes, "flag");
    assert.throws(() => buildConfig({ workspace: f.workspace, rulesMaxBytes: "0" }), /rules-max-bytes|command line/);
    assert.throws(() => buildConfig({ workspace: f.workspace, rulesMaxTokens: "99999" }), /rules-max-tokens|command line/);
  } finally {
    f.cleanup();
  }
});

test("a FIFO or non-regular project config is rejected without blocking", () => {
  const f = fixture();
  try {
    const fifo = path.join(f.workspace, "nexus.toml");
    execFileSync("mkfifo", [fifo]);
    assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }),
      (error: unknown) => error instanceof RulesConfigError && /regular file/.test(error.message));
  } finally {
    f.cleanup();
  }
});

test("a project cannot choose non-legacy instruction filenames without an operator allowlist", () => {
  const f = fixture();
  try {
    projectToml(f, `[rules]\ninstruction_files = ["AGENTS.md", "TEAM.md"]\n`);
    assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }),
      (error: unknown) => error instanceof RulesConfigError && error.field === "rules.instruction_files" && /legacy filenames/.test(error.message));
    operatorToml(f, `[rules]\ninstruction_files = ["AGENTS.md", "TEAM.md"]\n`);
    const allowed = loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true });
    assert.deepEqual(allowed.instructionFiles, ["AGENTS.md", "TEAM.md"]);
    operatorToml(f, `[rules]\ninstruction_files = ["AGENTS.md", ".env"]\n`);
    assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }), /rules\.instruction_files/);
  } finally {
    f.cleanup();
  }
});

test("malformed TOML reports only line and column, never file contents", () => {
  const f = fixture();
  try {
    operatorToml(f, `[rules]\nmax_bytes = SECRET-TOML-CONTENT-12345\n`);
    assert.throws(() => loadRulesConfig({ workspace: f.workspace, homeDir: f.home, trustedWorkspace: true }),
      (error: unknown) => error instanceof RulesConfigError
        && /malformed TOML at line 2/.test(error.message)
        && !error.message.includes("SECRET-TOML-CONTENT-12345")
        && !error.message.includes("max_bytes"));
  } finally {
    f.cleanup();
  }
});

test("config reader rejects an opened file whose identity differs from lstat", () => {
  const f = fixture();
  try {
    operatorToml(f, `[rules]\nmax_bytes = 2048\n`);
    const other = path.join(path.dirname(f.home), "other.toml");
    fs.writeFileSync(other, `[rules]\nmax_bytes = 1024\n`);
    const file = path.join(f.home, ".config", "nexus", "nexus.toml");
    assert.throws(() => readBoundedToml(file, "operator nexus.toml", true, {
      ...fs,
      openSync: (() => fs.openSync(other, fs.constants.O_RDONLY)) as typeof fs.openSync,
    }), (error: unknown) => error instanceof RulesConfigError && /changed during read/.test(error.message));
  } finally {
    f.cleanup();
  }
});

test("rules configuration errors leave inspection available and block agent turns instead of stopping startup", async () => {
  const f = fixture();
  const saved = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  try {
    projectToml(f, `[rules]\nmax_bytes = 999999\n`);
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model" });
    assert.equal(config.rules, undefined);
    assert.equal(config.rulesConfigError?.field, "rules.max_bytes");
    assert.equal(config.rulesConfigError?.source, "project nexus.toml");
    const { executeRulesCommand } = await import("../src/rules/command.js");
    const diagnostic = executeRulesCommand("list", { workspace: f.workspace, homeDir: f.home, trusted: true, configError: config.rulesConfigError });
    assert.equal(diagnostic.success, false);
    assert.match(diagnostic.output, /Rules configuration invalid in project nexus\.toml \(rules\.max_bytes\)/);
    const { AutonomousAgent } = await import("../src/agent.js");
    const agent = new AutonomousAgent(config, 0, { durable: false });
    try {
      await assert.rejects(() => agent.runTurn("must be blocked"), (error: unknown) => error instanceof Error && /RULES_CONFIG_INVALID/.test(error.message));
    } finally {
      agent.shutdown();
    }
  } finally {
    if (saved === undefined) delete process.env.NEXUS_TRUST_WORKSPACE;
    else process.env.NEXUS_TRUST_WORKSPACE = saved;
    f.cleanup();
  }
});

test("workspace switch reloads project rules config while preserving explicit flags", () => {
  const f = fixture();
  const saved = process.env.NEXUS_TRUST_WORKSPACE;
  process.env.NEXUS_TRUST_WORKSPACE = "1";
  try {
    const second = path.join(path.dirname(f.workspace), "second");
    fs.mkdirSync(second, { recursive: true });
    projectToml(f, `[rules]\nmax_bytes = 4096\n`);
    fs.writeFileSync(path.join(second, "nexus.toml"), `[rules]\nmax_bytes = 2048\nmax_tokens = 512\n`);
    operatorToml(f, `[rules]\nmax_bytes = 8192\n`);
    const config = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model" });
    assert.equal(config.rules?.maxBytes, 4096);
    config.workspace = second;
    reloadRulesConfigForWorkspace(config);
    assert.equal(config.rules?.maxBytes, 2048);
    assert.equal(config.rules?.maxTokens, 512);
    assert.equal(config.rulesConfigError, undefined);
    const flagged = buildConfig({ workspace: f.workspace, endpoint: "http://127.0.0.1:9/v1", model: "fixture-model", rulesMaxBytes: "1024" });
    assert.equal(flagged.rules?.origins.maxBytes, "flag");
    flagged.workspace = second;
    reloadRulesConfigForWorkspace(flagged);
    assert.equal(flagged.rules?.maxBytes, 1024);
    assert.equal(flagged.rules?.origins.maxBytes, "flag");
  } finally {
    if (saved === undefined) delete process.env.NEXUS_TRUST_WORKSPACE;
    else process.env.NEXUS_TRUST_WORKSPACE = saved;
    f.cleanup();
  }
});
