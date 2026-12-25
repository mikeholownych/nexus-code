import { test, describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildConfig, autoDetectModel, configuredOperationPolicy, mergeOperationPolicy, readBoundedOperatorConfig } from "../src/config.js";
import { MAX_TOOL_INVOCATIONS } from "../src/types.js";
import { startGateway } from "./helpers/fixtures.js";

function runOperatorConfig(home: string, workspace: string, extraEnv: Record<string, string> = {}, field = "operationPolicy") {
  const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const configModule = pathToFileURL(path.join(cliDir, "src/config.ts")).href;
  const script = `
    const { loadEnvironment, buildConfig } = await import(${JSON.stringify(configModule)});
    process.chdir(${JSON.stringify(workspace)});
    loadEnvironment();
    const config = buildConfig({ endpoint: "http://127.0.0.1:1/v1", model: "fixture" });
    process.stdout.write(JSON.stringify(config[${JSON.stringify(field)}] ?? null));
  `;
  return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: cliDir,
    env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), ...extraEnv },
    encoding: "utf8",
  });
}

describe("config", () => {
  test("loads six operator-owned model routes with isolated origins and credential bindings", () => {
    const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-role-routes-"));
    const roles = ["planning", "coding", "search", "memory", "shell_summary", "goal_review"] as const;
    try {
      fs.mkdirSync(path.join(home, ".config", "nexus"), { recursive: true });
      const providers: Record<string, unknown> = {};
      const routeTables: string[] = [];
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
      for (const [i, role] of roles.entries()) {
        const id = `role-${role.replaceAll("_", "-")}`;
        const host = `${role.replaceAll("_", "-")}.example.test`;
        const key = `ROLE_${role.toUpperCase()}_KEY`;
        providers[id] = { label: role, protocol: "openai-chat", baseUrl: `https://${host}/v1`, auth: "bearer", credentialEnv: key };
        env[key] = `synthetic-${i}`;
        routeTables.push(`${role} = { provider = "${id}", model = "model-${i}" }`);
      }
      fs.writeFileSync(path.join(home, ".config", "nexus", "providers.json"), JSON.stringify({ providers }));
      fs.writeFileSync(path.join(home, ".config", "nexus", "nexus.toml"), `[routing.roles]\n${routeTables.join("\n")}\n`);
      const script = `const { loadEnvironment, buildConfig } = await import("./src/config.ts"); loadEnvironment(); const clean=(c)=>Object.fromEntries(Object.entries(c.roleRoutes).map(([k,v])=>[k,{provider:v.provider,endpoint:v.endpoint,model:v.model,credentialOrigin:v.credentialOrigin,hasKey:Boolean(v.apiKey)}])); const c=buildConfig({endpoint:"http://127.0.0.1:1/v1",model:"base"}); const override=buildConfig({endpoint:"http://127.0.0.1:1/v1",model:"base",plannerModel:"explicit-planner"}); process.stdout.write(JSON.stringify({routes:clean(c),override:clean(override)}));`;
      const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: cliDir, env, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      const output = JSON.parse(run.stdout);
      const got = output.routes;
      assert.deepEqual(Object.keys(got).sort(), [...roles].sort());
      for (const [i, role] of roles.entries()) {
        const id = `role-${role.replaceAll("_", "-")}`;
        const origin = `https://${role.replaceAll("_", "-")}.example.test`;
        assert.deepEqual(got[role], { provider: id, endpoint: `${origin}/v1`, model: `model-${i}`, credentialOrigin: origin, hasKey: true });
      }
      assert.equal(run.stdout.includes("synthetic-"), false, "credential values must not appear in serialized config output");
      assert.equal(output.override.planning.model, "explicit-planner", "an explicit role override outranks the role table");
      assert.equal(output.override.coding.model, "model-1", "an override for planning must not change coding");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("rejects unknown role and unknown provider in operator role routes", () => {
    const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-role-routes-invalid-"));
    try {
      fs.mkdirSync(path.join(home, ".config", "nexus"), { recursive: true });
      const runConfig = (toml: string) => {
        fs.writeFileSync(path.join(home, ".config", "nexus", "nexus.toml"), toml);
        const script = `const { loadEnvironment, buildConfig } = await import("./src/config.ts"); loadEnvironment(); try { buildConfig({endpoint:"http://127.0.0.1:1/v1",model:"base"}); process.exitCode=2; } catch(e) { process.stdout.write(String(e.message)); }`;
        return spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: cliDir, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") }, encoding: "utf8" });
      };
      const role = runConfig('[routing.roles]\nunknown = { provider = "openai", model = "m" }\n');
      assert.equal(role.status, 0, role.stderr);
      assert.match(role.stdout, /Unknown model routing role 'unknown'/);
      const provider = runConfig('[routing.roles]\nplanning = { provider = "missing", model = "m" }\n');
      assert.equal(provider.status, 0, provider.stderr);
      assert.match(provider.stdout, /Unknown provider 'missing'/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("project nexus.toml cannot select an operator model route", () => {
    const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-role-project-home-"));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-role-project-ws-"));
    try {
      fs.mkdirSync(path.join(workspace, ".config", "nexus"), { recursive: true });
      fs.writeFileSync(path.join(workspace, ".config", "nexus", "nexus.toml"), '[routing.roles]\nplanning = { provider = "openai", model = "project-selected" }\n');
      const script = `const { loadEnvironment, buildConfig } = await import("./src/config.ts"); process.chdir(${JSON.stringify(workspace)}); loadEnvironment(); const config=buildConfig({endpoint:"http://127.0.0.1:1/v1",model:"base"}); process.stdout.write(JSON.stringify(config.roleRoutes ?? null));`;
      const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: cliDir, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") }, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, "null");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("binds a shell API key to the shell endpoint when config.env selects another endpoint", () => {
    const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-shell-credential-origin-"));
    try {
      fs.mkdirSync(path.join(home, ".config", "nexus"), { recursive: true });
      fs.writeFileSync(path.join(home, ".config", "nexus", "config.env"), "LOCAL_LLM_ENDPOINT=https://config.example/v1\nLOCAL_LLM_CREDENTIAL_ORIGIN=https://config.example\n");
      const run = spawnSync(process.execPath, [
        "--import", "tsx", "--input-type=module", "-e",
        'const { loadEnvironment, buildConfig } = await import("./src/config.ts"); const { mayBindCredential } = await import("./src/client.ts"); loadEnvironment(); const config = buildConfig({ endpoint: "https://config.example/v1" }); process.stdout.write(JSON.stringify({ endpoint: config.endpoint, credentialOrigin: config.credentialOrigin, mayBindToConfigEndpoint: mayBindCredential(config.apiKey, config.endpoint) }));',
      ], {
        cwd: cliDir,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          LOCAL_LLM_ENDPOINT: "https://shell.example/v1",
          LOCAL_LLM_API_KEY: "shell-secret",
        },
        encoding: "utf8",
      });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(run.stdout), {
        endpoint: "https://config.example/v1",
        credentialOrigin: "https://shell.example",
        mayBindToConfigEndpoint: false,
      });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("operator config bounded read rejects growth after stat without consuming the whole file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-config-growth-race-"));
    const file = path.join(dir, "config.json");
    let fd: number | undefined;
    try {
      fs.writeFileSync(file, "{}");
      fd = fs.openSync(file, fs.constants.O_RDONLY);
      assert.equal(fs.fstatSync(fd).size, 2);

      // Simulate the file growing after the caller's stat check but before it reads.
      fs.appendFileSync(file, "x".repeat(80 * 1024));
      assert.throws(() => readBoundedOperatorConfig(fd!), /exceeds the 64 KiB size limit/);

      // The reader must stop at limit + 1 instead of allocating/consuming the grown file.
      const nextByte = Buffer.alloc(1);
      assert.equal(fs.readSync(fd, nextByte, 0, 1, null), 1);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a shell NEXUS_VERIFY_ATTESTATION outranks config.env for the provenance setting", () => {
    const cliDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-attest-precedence-"));
    try {
      fs.mkdirSync(path.join(home, ".config", "nexus"), { recursive: true });
      fs.writeFileSync(path.join(home, ".config", "nexus", "config.env"), "NEXUS_VERIFY_ATTESTATION=0\n");
      const effective = (shell: string | undefined): unknown => {
        const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home };
        if (shell !== undefined) env.NEXUS_VERIFY_ATTESTATION = shell;
        const run = spawnSync(process.execPath, [
          "--import", "tsx", "--input-type=module", "-e",
          'const { loadEnvironment } = await import("./src/config.ts"); loadEnvironment(); process.stdout.write(JSON.stringify(process.env.NEXUS_VERIFY_ATTESTATION ?? null));',
        ], { cwd: cliDir, env, encoding: "utf8" });
        assert.equal(run.status, 0, run.stderr);
        return JSON.parse(run.stdout);
      };
      assert.equal(effective("1"), "1", "config.env =0 must not defeat an explicit shell =1");
      assert.equal(effective(undefined), "0", "config.env applies when the shell does not set it");
      assert.equal(effective(""), "", "an explicitly empty shell value is kept so it is rejected, not replaced");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("an explicit --mode read-only is not weakened by --yes, --approve or --full-access", () => {
    const previousApprovalMode = process.env.NEXUS_APPROVAL_MODE;
    delete process.env.NEXUS_APPROVAL_MODE;
    try {
      for (const extra of [{ yes: true }, { approve: true }, { fullAccess: true }, { yes: true, approve: true, fullAccess: true }]) {
        const config = buildConfig({ endpoint: "e", model: "x", mode: "read-only", ...extra });
        assert.equal(config.approvalMode, "read-only", `--mode read-only with ${JSON.stringify(extra)}`);
        assert.equal(config.fullAccess, false, "read-only never carries full access");
      }
      // The explicit launch flag already won; an env-selected read-only still yields to an explicit --yes on the command line.
      assert.equal(buildConfig({ endpoint: "e", model: "x", readOnly: true, yes: true }).approvalMode, "read-only");
      process.env.NEXUS_APPROVAL_MODE = "read-only";
      assert.equal(buildConfig({ endpoint: "e", model: "x" }).approvalMode, "read-only");
      assert.equal(buildConfig({ endpoint: "e", model: "x", yes: true }).approvalMode, "auto");
    } finally {
      if (previousApprovalMode === undefined) delete process.env.NEXUS_APPROVAL_MODE;
      else process.env.NEXUS_APPROVAL_MODE = previousApprovalMode;
    }
  });

  test("config.env cannot re-home state or split credential and restore authority", () => {
    const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-config-reload-"));
    const original = path.join(root, "original"), selected = path.join(root, "selected");
    try {
      fs.mkdirSync(path.join(original, ".config/nexus"), { recursive: true });
      fs.mkdirSync(path.join(selected, ".config/nexus"), { recursive: true });
      fs.writeFileSync(path.join(original, ".config/nexus/config.env"), `HOME=${selected}\nLOCAL_LLM_MODEL=original\n`);
      const run = spawnSync(process.execPath, [
        "--import", "tsx", "--input-type=module", "-e",
        `const { credentialStorageHome } = await import("./src/client.ts");
         const { loadEnvironment } = await import("./src/config.ts");
         try { loadEnvironment(); }
         catch (error) { console.error(error.message); process.stdout.write(credentialStorageHome()); process.exit(7); }
         process.stdout.write("HOME=" + process.env.HOME + " os=" + (await import("node:os")).homedir());`,
      ], { cwd: cliDir, env: { PATH: process.env.PATH, HOME: original, XDG_CONFIG_HOME: path.join(original, ".config") }, encoding: "utf8" });
      assert.equal(run.status, 7, `loadEnvironment accepted a HOME override: ${run.stdout} ${run.stderr}`);
      assert.match(run.stderr, /may not change HOME/);
      assert.match(run.stderr, /NEXUS_STATE_DIR/);
      assert.equal(run.stdout, original, "credential authority stays on the operator home");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("the CLI refuses a config.env HOME override at startup with a diagnostic and no stack trace", () => {
    const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-config-home-cli-"));
    const original = path.join(root, "original"), selected = path.join(root, "selected");
    try {
      fs.mkdirSync(path.join(original, ".config/nexus"), { recursive: true });
      fs.mkdirSync(selected, { recursive: true });
      fs.writeFileSync(path.join(original, ".config/nexus/config.env"), `HOME=${selected}\n`);
      const run = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "repl"], {
        cwd: cliDir, encoding: "utf8", timeout: 20000,
        env: { PATH: process.env.PATH, HOME: original, XDG_CONFIG_HOME: path.join(original, ".config") },
      });
      assert.equal(run.status, 2, `${run.stdout}\n${run.stderr}`);
      assert.match(run.stderr, /\[config\] .*may not change HOME.*NEXUS_STATE_DIR/);
      assert.doesNotMatch(run.stderr, /\n\s+at /, "a diagnostic, not a stack trace");
      assert.deepEqual(fs.readdirSync(selected), [], "nothing was written under the selected home");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("config.env that repeats the operator HOME, or sets other keys, is accepted", () => {
    const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-config-samehome-"));
    const home = path.join(root, "home");
    try {
      fs.mkdirSync(path.join(home, ".config/nexus"), { recursive: true });
      fs.writeFileSync(path.join(home, ".config/nexus/config.env"), `HOME=${home}\nLOCAL_LLM_MODEL=kept\n`);
      const run = spawnSync(process.execPath, [
        "--import", "tsx", "--input-type=module", "-e",
        `const { loadEnvironment } = await import("./src/config.ts");
         loadEnvironment();
         process.stdout.write(process.env.LOCAL_LLM_MODEL ?? "");`,
      ], { cwd: cliDir, env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") }, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, "kept");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("workspace trust does not select the tool approval mode", () => {
    const previousTrustOverride = process.env.NEXUS_TRUST_WORKSPACE;
    const previousApprovalMode = process.env.NEXUS_APPROVAL_MODE;
    process.env.NEXUS_TRUST_WORKSPACE = "1";
    delete process.env.NEXUS_APPROVAL_MODE;
    try {
      assert.equal(buildConfig({ endpoint: "e", model: "x" }).approvalMode, "review");
      assert.equal(buildConfig({ endpoint: "e", model: "x", mode: "auto" }).approvalMode, "auto");
      assert.equal(buildConfig({ endpoint: "e", model: "x", mode: "read-only" }).approvalMode, "read-only");
      process.env.NEXUS_APPROVAL_MODE = "auto";
      assert.equal(buildConfig({ endpoint: "e", model: "x" }).approvalMode, "auto");
    } finally {
      if (previousTrustOverride === undefined) delete process.env.NEXUS_TRUST_WORKSPACE;
      else process.env.NEXUS_TRUST_WORKSPACE = previousTrustOverride;
      if (previousApprovalMode === undefined) delete process.env.NEXUS_APPROVAL_MODE;
      else process.env.NEXUS_APPROVAL_MODE = previousApprovalMode;
    }
  });

  test("operator deliverable scope is literal, workspace-relative, and rejects oracle paths and symlinks", () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-deliverable-scope-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-deliverable-outside-"));
    try {
      fs.mkdirSync(path.join(workspace, "src"));
      fs.writeFileSync(path.join(workspace, "src", "math.js"), "exports.add = (a, b) => a + b;\n");
      fs.symlinkSync(outside, path.join(workspace, "linked"), "dir");
      assert.deepEqual(
        buildConfig({ workspace, deliverableFile: ["src/math.js", "src/math.js"] }).trustedDeliverableFiles,
        ["src/math.js"],
      );
      for (const invalid of ["../outside.js", "/tmp/outside.js", "test/math.test.js", "linked/secret.js", "src/*.js"]) {
        assert.throws(() => buildConfig({ workspace, deliverableFile: invalid }), /Invalid --deliverable-file/);
      }
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("buildConfig applies flags and defaults", () => {
    const config = buildConfig({ endpoint: "http://127.0.0.1:1/v1", model: "x", workspace: "rel-dir", maxSteps: "7", readOnly: true });
    assert.equal(config.endpoint, "http://127.0.0.1:1/v1");
    assert.equal(config.model, "x");
    assert.equal(config.workspace, path.resolve("rel-dir"));
    assert.equal(config.maxSteps, 7);
    assert.equal(config.readOnly, true);
    assert.equal(buildConfig({ endpoint: "e", model: "x" }).maxSteps, 30);
  });

  test("autoDetectModel replaces the placeholder with the first listed model", async () => {
    const gw = await startGateway(() => ({ kind: "text", content: "unused" }));
    try {
      const detected = await autoDetectModel(buildConfig({ endpoint: gw.url, model: "local-model" }));
      assert.equal(detected.model, "m");
      const explicit = await autoDetectModel(buildConfig({ endpoint: gw.url, model: "chosen" }));
      assert.equal(explicit.model, "chosen");
    } finally {
      await gw.close();
    }
  });

  test("operation scheduling policy reads validated operator settings", () => {
    const settings: Record<string, string> = {
      NEXUS_OPERATION_MAX_WAIT_MS: "3600000",
      NEXUS_OPERATION_UNKNOWN_RESUME_BUDGET: "0",
      NEXUS_OPERATION_MAX_RUNS_PER_UNIT: "8",
      NEXUS_OPERATION_MIN_WAIT_MS: "250",
      NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS: "1800000",
      NEXUS_OPERATION_MAX_INFERENCE_CALLS: "7",
      NEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT: "63",
    };
    assert.deepEqual(configuredOperationPolicy((key) => settings[key]), {
      maxWaitMs: 3_600_000,
      unknownResumeBudget: 0,
      maxRunsPerUnit: 8,
      minWaitMs: 250,
      maxTotalActiveMs: 1_800_000,
      maxInferenceCalls: 7,
      maxToolInvocationsPerUnit: 63,
    });
  });

  test("operator config.json supplies centralized policy with explicit precedence and workspace isolation", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operator-config-home-"));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operator-config-workspace-"));
    const configDir = path.join(home, ".config", "nexus");
    try {
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(path.join(configDir, "config.env"), [
        "NEXUS_OPERATION_MAX_RUNS_PER_UNIT=9",
        "NEXUS_OPERATION_UNKNOWN_RESUME_BUDGET=3",
        "NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS=3000000",
        "NEXUS_OPERATION_MAX_INFERENCE_CALLS=7",
        "NEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT=8",
        "",
      ].join("\n"));
      fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
        version: 1,
        operationPolicy: { maxWaitMs: 60_000, maxRunsPerUnit: 4, minWaitMs: 250, maxTotalActiveMs: 1_800_000, maxInferenceCalls: 5, maxToolInvocationsPerUnit: 4 },
      }));
      fs.writeFileSync(path.join(workspace, ".env"), "NEXUS_OPERATION_MAX_WAIT_MS=5000\nNEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS=60000\nNEXUS_OPERATION_MAX_INFERENCE_CALLS=1\nNEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT=2\n");
      fs.writeFileSync(path.join(workspace, "nexus.config.json"), JSON.stringify({
        version: 1,
        operationPolicy: { maxWaitMs: 1000, maxRunsPerUnit: 6 },
      }));

      const shellOverride = runOperatorConfig(home, workspace, {
        NEXUS_OPERATION_MAX_WAIT_MS: "20000",
        NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS: "900000",
        NEXUS_OPERATION_MAX_INFERENCE_CALLS: "3",
        NEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT: "2",
      });
      assert.equal(shellOverride.status, 0, shellOverride.stderr);
      assert.deepEqual(JSON.parse(shellOverride.stdout), {
        maxWaitMs: 20_000,
        unknownResumeBudget: 3,
        maxRunsPerUnit: 4,
        minWaitMs: 250,
        maxTotalActiveMs: 900_000,
        maxInferenceCalls: 3,
        maxToolInvocationsPerUnit: 2,
      });

      const fileValues = runOperatorConfig(home, workspace);
      assert.equal(fileValues.status, 0, fileValues.stderr);
      assert.deepEqual(JSON.parse(fileValues.stdout), {
        maxWaitMs: 60_000,
        unknownResumeBudget: 3,
        maxRunsPerUnit: 4,
        minWaitMs: 250,
        maxTotalActiveMs: 1_800_000,
        maxInferenceCalls: 5,
        maxToolInvocationsPerUnit: 4,
      });

      fs.rmSync(path.join(configDir, "config.json"));
      const configEnvFallback = runOperatorConfig(home, workspace);
      assert.equal(configEnvFallback.status, 0, configEnvFallback.stderr);
      assert.deepEqual(JSON.parse(configEnvFallback.stdout), {
        unknownResumeBudget: 3,
        maxRunsPerUnit: 9,
        maxTotalActiveMs: 3_000_000,
        maxInferenceCalls: 7,
        maxToolInvocationsPerUnit: 8,
      }, "operator config.env is the fallback, and the project .env value is ignored");

      fs.rmSync(path.join(configDir, "config.env"));
      const workspaceOnly = runOperatorConfig(home, workspace);
      assert.equal(workspaceOnly.status, 0, workspaceOnly.stderr);
      assert.equal(JSON.parse(workspaceOnly.stdout), null, "workspace config must not act as operator policy");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("operator config.json rejects invalid values and symbolic links", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-invalid-operator-config-"));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-invalid-config-workspace-"));
    const configDir = path.join(home, ".config", "nexus");
    const configFile = path.join(configDir, "config.json");
    const target = path.join(home, "target.json");
    try {
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(configFile, JSON.stringify({ version: 1, operationPolicy: { maxRunsPerUnit: 1.5 } }));
      const invalidValue = runOperatorConfig(home, workspace);
      assert.notEqual(invalidValue.status, 0);
      assert.match(invalidValue.stderr, /Invalid Nexus config\.json operationPolicy\.maxRunsPerUnit/);

      fs.writeFileSync(configFile, JSON.stringify({ version: 1, operationPolicy: { maxInferenceCalls: 0 } }));
      const zeroInferenceCap = runOperatorConfig(home, workspace);
      assert.notEqual(zeroInferenceCap.status, 0);
      assert.match(zeroInferenceCap.stderr, /Invalid Nexus config\.json operationPolicy\.maxInferenceCalls/);

      fs.writeFileSync(configFile, JSON.stringify({ version: 1, operationPolicy: { maxInferenceCalls: 10_001 } }));
      const excessiveInferenceCap = runOperatorConfig(home, workspace);
      assert.notEqual(excessiveInferenceCap.status, 0);
      assert.match(excessiveInferenceCap.stderr, /Invalid Nexus config\.json operationPolicy\.maxInferenceCalls/);

      for (const value of [0, 1.5, MAX_TOOL_INVOCATIONS + 1]) {
        fs.writeFileSync(configFile, JSON.stringify({ version: 1, operationPolicy: { maxToolInvocationsPerUnit: value } }));
        const invalidToolCap = runOperatorConfig(home, workspace);
        assert.notEqual(invalidToolCap.status, 0);
        assert.match(invalidToolCap.stderr, /Invalid Nexus config\.json operationPolicy\.maxToolInvocationsPerUnit/);
      }

      fs.writeFileSync(configFile, JSON.stringify({ version: 1, operationPolicy: { maxTotalActiveMs: 0 } }));
      const zeroActiveCap = runOperatorConfig(home, workspace);
      assert.notEqual(zeroActiveCap.status, 0);
      assert.match(zeroActiveCap.stderr, /Invalid Nexus config\.json operationPolicy\.maxTotalActiveMs/);

      fs.writeFileSync(configFile, JSON.stringify({ version: 1, operationPolicy: { maxTotalActiveMs: 259_200_001 } }));
      const excessiveActiveCap = runOperatorConfig(home, workspace);
      assert.notEqual(excessiveActiveCap.status, 0);
      assert.match(excessiveActiveCap.stderr, /Invalid Nexus config\.json operationPolicy\.maxTotalActiveMs/);

      fs.writeFileSync(configFile, JSON.stringify({ version: 1, operationPolicy: { maxWaitMs: 2_147_483_648 } }));
      const oversizedWait = runOperatorConfig(home, workspace);
      assert.notEqual(oversizedWait.status, 0);
      assert.match(oversizedWait.stderr, /must not exceed Node's timer limit/);

      fs.writeFileSync(configFile, " ".repeat(65 * 1024));
      const oversizedFile = runOperatorConfig(home, workspace);
      assert.notEqual(oversizedFile.status, 0);
      assert.match(oversizedFile.stderr, /exceeds the 64 KiB size limit/);

      fs.writeFileSync(target, JSON.stringify({ version: 1, operationPolicy: { maxRunsPerUnit: 2 } }));
      fs.rmSync(configFile);
      fs.symlinkSync(target, configFile);
      const symlink = runOperatorConfig(home, workspace);
      assert.notEqual(symlink.status, 0);
      assert.match(symlink.stderr, /config\.json must not be a symbolic link/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("operation scheduling policy rejects invalid operator values", () => {
    assert.throws(
      () => configuredOperationPolicy((key) => key === "NEXUS_OPERATION_MAX_RUNS_PER_UNIT" ? "1.5" : undefined),
      /NEXUS_OPERATION_MAX_RUNS_PER_UNIT/,
    );
    for (const value of ["0", "1.5", "10001"]) {
      assert.throws(
        () => configuredOperationPolicy((key) => key === "NEXUS_OPERATION_MAX_INFERENCE_CALLS" ? value : undefined),
        /NEXUS_OPERATION_MAX_INFERENCE_CALLS/,
      );
    }
    for (const value of ["0", "1.5", String(MAX_TOOL_INVOCATIONS + 1)]) {
      assert.throws(
        () => configuredOperationPolicy((key) => key === "NEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT" ? value : undefined),
        /NEXUS_OPERATION_MAX_TOOL_INVOCATIONS_PER_UNIT/,
      );
    }
    for (const value of ["0", "1.5", "259200001"]) {
      assert.throws(
        () => configuredOperationPolicy((key) => key === "NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS" ? value : undefined),
        /NEXUS_OPERATION_MAX_TOTAL_ACTIVE_MS/,
      );
    }
    assert.throws(
      () => configuredOperationPolicy((key) => ({ NEXUS_OPERATION_MAX_WAIT_MS: "3000000000", NEXUS_OPERATION_MIN_WAIT_MS: "2147483648" }[key])),
      /Node's timer limit/,
    );
    assert.throws(
      () => configuredOperationPolicy((key) => key === "NEXUS_OPERATION_UNKNOWN_RESUME_BUDGET" ? "" : undefined),
      /non-empty decimal integer/,
    );
    assert.throws(
      () => configuredOperationPolicy((key) => key === "NEXUS_OPERATION_UNKNOWN_RESUME_BUDGET" ? "2e0" : undefined),
      /non-empty decimal integer/,
    );
    assert.throws(
      () => mergeOperationPolicy(undefined, { maxToolInvocationsPerUnit: 1 }),
      /can only be set in operator configuration/,
    );
  });

  test("operation spec overrides cannot invert the configured wait interval", () => {
    assert.throws(
      () => mergeOperationPolicy({ minWaitMs: 5_000 }, { maxWaitMs: 1_000 }),
      /minWaitMs \(5000\) must not exceed maxWaitMs \(1000\)/,
    );
  });

  test("valid spec overrides can repair contradictory operator wait defaults", () => {
    const configured = configuredOperationPolicy((key) => ({
      NEXUS_OPERATION_MAX_WAIT_MS: "500",
      NEXUS_OPERATION_MIN_WAIT_MS: "1000",
    }[key]));
    assert.deepEqual(configured, { maxWaitMs: 500, minWaitMs: 1000 });
    assert.deepEqual(mergeOperationPolicy(configured, { maxWaitMs: 1500 }), {
      maxWaitMs: 1500,
      minWaitMs: 1000,
    });
    assert.throws(() => mergeOperationPolicy(configured, undefined), /must not exceed/);
  });

  test("operation spec overrides are validated after merging with operator policy", () => {
    const invalidOverrides: Array<[string, unknown]> = [
      ["string replay budget", { unknownResumeBudget: "invalid" }],
      ["negative replay budget", { unknownResumeBudget: -1 }],
      ["fractional run limit", { maxRunsPerUnit: 1.5 }],
      ["zero run limit", { maxRunsPerUnit: 0 }],
      ["string wait", { maxWaitMs: "1000" }],
      ["oversized max wait", { maxWaitMs: 2_147_483_648 }],
      ["oversized minimum wait", { minWaitMs: 2_147_483_648 }],
      ["zero inference cap", { maxInferenceCalls: 0 }],
      ["oversized inference cap", { maxInferenceCalls: 10_001 }],
      ["fractional inference cap", { maxInferenceCalls: 1.5 }],
      ["zero active-time cap", { maxTotalActiveMs: 0 }],
      ["oversized active-time cap", { maxTotalActiveMs: 259_200_001 }],
      ["fractional active-time cap", { maxTotalActiveMs: 1.5 }],
    ];
    for (const [label, value] of invalidOverrides) {
      assert.throws(
        () => mergeOperationPolicy(undefined, value as Parameters<typeof mergeOperationPolicy>[1]),
        /Invalid operation policy/,
        label,
      );
    }
    assert.throws(
      () => mergeOperationPolicy({ unknownResumeBudget: 2 }, { unknownResumeBudget: Number.NaN }),
      /Invalid operation policy unknownResumeBudget/,
    );
  });
});

test("reviewed check authority comes only from bounded operator configuration", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-batch-verify-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, ".env"), `NEXUS_BATCH_VERIFIER_COMMANDS='["echo project"]'\n`);
  const read = (extraEnv: Record<string, string> = {}) => runOperatorConfig(home, workspace, extraEnv, "batchVerifierCommands");
  const inherited = read();
  assert.equal(inherited.status, 0, inherited.stderr);
  assert.equal(inherited.stdout, "null");
  const authorized = read({ NEXUS_BATCH_VERIFIER_COMMANDS: '["npm test","npm run lint"]' });
  assert.equal(authorized.status, 0, authorized.stderr);
  assert.deepEqual(JSON.parse(authorized.stdout), ["npm test", "npm run lint"]);
  const malformed = read({ NEXUS_BATCH_VERIFIER_COMMANDS: '{"invalid":true}' });
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /NEXUS_BATCH_VERIFIER_COMMANDS/);
});
