import { test, describe } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { onlyCodes } from "./helpers/expected_errors.js";

describe("WP-11: Security Lifecycle Gates & Segregation (INC-12, SCAN-001..005, REL-001..004, SEGR-001..003)", () => {
  const rootDir = path.resolve(import.meta.dirname, "../..");
  const scriptsDir = path.join(rootDir, "scripts");

  test("SCAN-001 & SCAN-004: Security gates script passes on clean codebase", () => {
    const scriptPath = path.join(scriptsDir, "security_gates.sh");
    assert.strictEqual(fs.existsSync(scriptPath), true, "security_gates.sh must exist");

    // Keep the gate test deterministic: the live npm advisory service is exercised by CI's
    // security-gates step, while this test verifies the gate's clean-result handling.
    const res = runGate(stubNpm("clean", true));
    assert.equal(res.status, 0, res.stderr);
    const out = res.stdout;

    assert.ok(out.includes("NEXUS CODE LIFECYCLE SECURITY SCANNING GATES"));
    assert.ok(out.includes("Gate 1"));
    assert.ok(out.includes("Gate 2"));
    assert.ok(out.includes("Gate 3"));
    assert.ok(out.includes("ALL SECURITY LIFECYCLE GATES PASSED CLEANLY"));
  });

  test("SCAN-002: Security gates reject bypass attempts (non-bypassable invariant)", () => {
    const scriptPath = path.join(scriptsDir, "security_gates.sh");

    // Attempt 1: SKIP_SECURITY_GATES=1
    assert.throws(
      () => {
        execFileSync("bash", [scriptPath], {
          cwd: rootDir,
          env: { ...process.env, SKIP_SECURITY_GATES: "1" },
          stdio: "pipe",
        });
      },
      (err: any) => {
        const stderr = err.stderr ? err.stderr.toString() : "";
        return stderr.includes("Security gates are non-bypassable");
      }
    );

    // Attempt 2: BYPASS_SECURITY_SCAN=true
    assert.throws(
      () => {
        execFileSync("bash", [scriptPath], {
          cwd: rootDir,
          env: { ...process.env, BYPASS_SECURITY_SCAN: "true" },
          stdio: "pipe",
        });
      },
      (err: any) => {
        const stderr = err.stderr ? err.stderr.toString() : "";
        return stderr.includes("Security gates are non-bypassable");
      }
    );
  });

  /**
   * A stand-in `npm` first on PATH, so Gate 1's outcome is fixed and a later gate's assertion cannot be masked by a
   * network or npm configuration problem. Like npm 11, it refuses an inherited npm_config_allow_scripts.
   */
  function stubNpm(report: "clean" | "findings" | "error", rustScannerAvailable = false): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-stub-npm-"));
    const bodies = {
      clean: `echo '{"metadata":{"vulnerabilities":{"info":0,"low":1,"moderate":0,"high":0,"critical":0}}}'; exit 0`,
      findings: `echo '{"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":2,"critical":1}}}'; exit 1`,
      error: `echo '{"error":{"code":"ENOTFOUND","summary":"request to https://registry.npmjs.org failed"}}'; echo 'npm error code ENOTFOUND' >&2; exit 1`,
    };
    fs.writeFileSync(
      path.join(dir, "npm"),
      `#!/bin/bash
if [[ -n "\${npm_config_allow_scripts:-}" ]]; then
  echo '{"error":{"code":"EALLOWSCRIPTS","summary":"--allow-scripts is not allowed in project-scoped installs."}}'
  exit 1
fi
${bodies[report]}
`,
      { mode: 0o755 },
    );
    fs.symlinkSync(process.execPath, path.join(dir, "node"));
    for (const utility of ["bash", "dirname", "env", "mktemp", "rm", "sed"]) {
      const source = (process.env.PATH || "")
        .split(path.delimiter)
        .map((entry) => path.join(entry, utility))
        .find((candidate) => {
          return onlyCodes(["ENOENT", "EACCES", "ENOTDIR"], () => { fs.accessSync(candidate, fs.constants.X_OK); return true; }, false);
        });
      assert.ok(source, `Required test utility ${utility} must be available`);
      fs.symlinkSync(fs.realpathSync(source), path.join(dir, utility));
    }
    if (rustScannerAvailable) {
      fs.writeFileSync(path.join(dir, "cargo-deny"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(dir, "cargo"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    }
    return dir;
  }

  function runGate(npmDir: string, extraEnv: Record<string, string> = {}): { status: number; stderr: string; stdout: string } {
    const res = spawnSync("bash", [path.join(scriptsDir, "security_gates.sh")], {
      cwd: rootDir,
      env: { ...process.env, PATH: `${npmDir}:${process.env.PATH}`, ...extraEnv },
      encoding: "utf-8",
    });
    fs.rmSync(npmDir, { recursive: true, force: true });
    return { status: res.status ?? -1, stderr: res.stderr, stdout: res.stdout };
  }

  test("SCAN-001 & SCAN-004: Rust vulnerability scanner unavailable fails closed", () => {
    // Gate 1 is pinned clean, so the failure can only come from the simulated Rust scanner.
    const res = runGate(stubNpm("clean"), { SIMULATE_RUST_SCANNER_UNAVAILABLE: "1" });
    assert.notEqual(res.status, 0);
    assert.ok(res.stdout.includes("[+] [Gate 1] Node.js dependencies clean"), res.stdout + res.stderr);
    assert.ok(res.stderr.includes("Rust vulnerability scanner unavailable"), res.stderr);
  });

  test("SCAN-005: an npm audit that cannot run is a scanner failure, not a vulnerability finding", () => {
    const res = runGate(stubNpm("error"));
    assert.notEqual(res.status, 0);
    assert.ok(res.stderr.includes("[SCAN-005]") && res.stderr.includes("scanner could not run"), res.stderr);
    assert.ok(res.stderr.includes("ENOTFOUND"), res.stderr);
    assert.ok(!res.stderr.includes("High or Critical vulnerability detected"), res.stderr);
  });

  test("SCAN-004: High/Critical npm audit findings fail the gate as findings", () => {
    const res = runGate(stubNpm("findings"));
    assert.notEqual(res.status, 0);
    assert.ok(res.stderr.includes("[SCAN-004]") && res.stderr.includes("high=2 critical=1"), res.stderr);
    assert.ok(!res.stderr.includes("[SCAN-005]"), res.stderr);
  });

  test("SCAN-005: an allow-scripts setting inherited from `npm test` does not reach npm audit", () => {
    // Under `npm test`, npm exports a user-level `allow-scripts` as npm_config_allow_scripts; npm 11 rejects it.
    const res = runGate(stubNpm("clean"), { npm_config_allow_scripts: "workerd", SIMULATE_RUST_SCANNER_UNAVAILABLE: "1" });
    assert.ok(res.stdout.includes("[+] [Gate 1] Node.js dependencies clean"), res.stdout + res.stderr);
    assert.ok(!res.stderr.includes("EALLOWSCRIPTS"), res.stderr);
  });

  test("ACC-SUP-04: PATH without cargo-audit or cargo-deny makes security_gates.sh exit non-zero", () => {
    // Use only the test stubs and required shell utilities; this cannot expose Rust scanners or call npm's service.
    const npmDir = stubNpm("clean");
    const res = runGate(npmDir, { PATH: npmDir, SIMULATE_RUST_SCANNER_UNAVAILABLE: "0" });
    assert.notEqual(res.status, 0);
    assert.ok(
      res.stderr.includes("Rust vulnerability scanner unavailable"),
      `Expected scanner unavailable message, got: ${res.stderr}`
    );
  });

  test("SCAN-003 & TEST-003: Secret scanning detects synthetic credentials in workspace", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-secret-scan-"));
    try {
      execFileSync("git", ["init"], { cwd: tmpDir });
      execFileSync("git", ["config", "user.name", "Tester"], { cwd: tmpDir });
      execFileSync("git", ["config", "user.email", "tester@nexus.local"], { cwd: tmpDir });

      // Write synthetic secret
      const leakFile = path.join(tmpDir, "credentials.txt");
      fs.writeFileSync(leakFile, "ghp_FAKEPERSONALACCESSTOKEN1234567890ABCDE\n");
      execFileSync("git", ["add", "."], { cwd: tmpDir });

      // Run secret pattern match against repo
      const pattern = "ghp_[A-Za-z0-9_]{36,}";
      // git grep exits 1 when nothing matches, which throws here and fails the test.
      const detected = execFileSync("git", ["grep", "-EI", pattern], {
          cwd: tmpDir,
          encoding: "utf-8",
        }).length > 0;

      assert.strictEqual(detected, true, "Secret scanner must detect synthetic GitHub token");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("DR165: Cargo inventories belong to one generator even on failure and interruption", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sbom-"));
    try {
      for (const sub of ["scripts", "core/src", "tmp"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
      const script = path.join(dir, "scripts/generate_sbom.sh");
      fs.copyFileSync(path.join(scriptsDir, "generate_sbom.sh"), script);
      for (const file of ["Cargo.toml", "Cargo.lock"]) {
        fs.copyFileSync(path.join(rootDir, "core", file), path.join(dir, "core", file));
      }
      const previous = path.join(dir, "core/harness-core.cdx.json");
      const bytes = Buffer.from([0, 255, 10, 13, 42]);
      fs.writeFileSync(previous, bytes);
      const stub = (name: string, body: string) =>
        fs.writeFileSync(path.join(dir, name), "#!/bin/bash\nset -eu\n" + body, { mode: 0o755 });
      stub("cargo", `
        if [[ $1 == tree ]]; then echo '0|sample v1'; exit; fi
        if [[ $MODE == fail ]]; then exit 29; fi
        echo '{"metadata":{"component":{"purl":"pkg:cargo/sample@1","bom-ref":"root"}}}' > harness-core.cdx.json
        if [[ $MODE == interrupt ]]; then kill -TERM "$$"; fi
        if [[ $MODE == a || $MODE == b ]]; then
          ref="path+file://$PWD#sample@1"
          echo '{"metadata":{"component":{"purl":"pkg:cargo/sample@1","bom-ref":"'"$ref"'","components":[{"bom-ref":"'"$ref"' bin"}]}},"dependencies":[{"ref":"'"$ref"'","dependsOn":["'"$ref"' bin"]}]}' > harness-core.cdx.json
          pwd > "$FIXTURE/$MODE.cwd"
          for i in {1..500}; do
            if [[ -s "$FIXTURE/a.cwd" && -s "$FIXTURE/b.cwd" ]]; then exit 0; fi
            sleep 0.01
          done
          exit 30
        fi
      `);
      stub("npm", "echo '{}'");
      stub("cyclonedx", 'if [[ $1 == merge ]]; then cp "$3" "$6"; fi');
      const run = (command: string) => spawnSync("bash", ["-c", command], {
        cwd: dir, encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TMPDIR: path.join(dir, "tmp"),
          FIXTURE: dir, SOURCE_DATE_EPOCH: "1" },
      });
      for (const [mode, expected] of [["fail", 29], ["interrupt", 143], ["success", 0]] as const) {
        const result = run(`MODE=${mode} bash scripts/generate_sbom.sh ${mode}.json`);
        assert.equal(result.status, expected, result.stderr);
        assert.deepEqual(fs.readFileSync(previous), bytes);
        assert.deepEqual(fs.readdirSync(path.join(dir, "tmp")), []);
      }
      const both = run(`
        MODE=a bash scripts/generate_sbom.sh a.json & a=$!
        MODE=b bash scripts/generate_sbom.sh b.json & b=$!
        wait "$a"; first=$?
        wait "$b" && exit "$first"
      `);
      assert.equal(both.status, 0, both.stderr);
      assert.notEqual(fs.readFileSync(path.join(dir, "a.cwd"), "utf8"), fs.readFileSync(path.join(dir, "b.cwd"), "utf8"));
      const inventory = fs.readFileSync(path.join(dir, "a.json"), "utf8");
      assert.equal(inventory, fs.readFileSync(path.join(dir, "b.json"), "utf8"));
      const { metadata, dependencies } = JSON.parse(inventory);
      assert.equal(metadata.component["bom-ref"], "pkg:cargo/sample@1");
      assert.equal(metadata.component.components[0]["bom-ref"], "pkg:cargo/sample@1 bin");
      assert.deepEqual(dependencies, [{ ref: "pkg:cargo/sample@1", dependsOn: ["pkg:cargo/sample@1 bin"] }]);
      for (const name of ["success", "a", "b"]) assert.ok(fs.existsSync(path.join(dir, name + ".json.sha256")));
      assert.deepEqual(fs.readFileSync(previous), bytes);
      assert.deepEqual(fs.readdirSync(path.join(dir, "tmp")), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("DR166 validates production edges and keeps retained non-Cargo dependencies", t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-graph-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const sub of ["scripts", "core/src"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    fs.copyFileSync(path.join(scriptsDir, "generate_sbom.sh"), path.join(dir, "scripts/generate_sbom.sh"));
    for (const file of ["Cargo.toml", "Cargo.lock"]) {
      fs.copyFileSync(path.join(rootDir, "core", file), path.join(dir, "core", file));
    }
    const stub = (name: string, body: string) =>
      fs.writeFileSync(path.join(dir, name), "#!/bin/bash\nset -eu\n" + body, { mode: 0o755 });
    stub("cargo", `
      if [[ $1 == tree ]]; then
        if [[ "$*" == *"--prefix depth"* ]]; then printf '0|sample v1\\n1|child v1\\n'
        else printf 'sample v1\\nchild v1\\n'; fi
      else cp "$FIXTURE/input.json" harness-core.cdx.json; fi
    `);
    stub("npm", "echo '{}'");
    stub("cyclonedx", 'if [[ $1 == merge ]]; then cp "$3" "$6"; fi');
    const component = (name: string) => ({ "bom-ref": name, purl: "pkg:cargo/" + name + "@1" });
    const run = (dependencies: { ref: string; dependsOn: string[] }[], extra = "native") => {
      fs.writeFileSync(path.join(dir, "input.json"), JSON.stringify({
        metadata: { component: component("sample") },
        components: [component("child"), component("excluded"), { "bom-ref": "foreign", name: extra }],
        dependencies,
      }));
      return spawnSync("bash", ["scripts/generate_sbom.sh", "out.json"], {
        cwd: dir, encoding: "utf8",
        env: { ...process.env, PATH: dir + ":" + process.env.PATH, FIXTURE: dir, SOURCE_DATE_EPOCH: "1" },
      });
    };
    const root = { ref: "sample", dependsOn: ["child", "foreign", "excluded"] };
    const foreign = { ref: "foreign", dependsOn: ["child", "excluded"] };
    for (const invalid of [[], [foreign], [{ ref: "sample", dependsOn: [] }],
      [{ ref: "sample", dependsOn: ["foreign"] }, foreign], [root, { ref: "foreign", dependsOn: ["missing"] }]]) {
      assert.notEqual(run(invalid).status, 0, JSON.stringify(invalid));
    }
    const read = () => fs.readFileSync(path.join(dir, "out.json"), "utf8");
    const valid = run([root, foreign]);
    assert.equal(valid.status, 0, valid.stderr);
    const first = read();
    const bom = JSON.parse(first);
    assert.deepEqual(bom.dependencies.find((d: any) => d.ref === "sample").dependsOn, ["child", "foreign"]);
    assert.deepEqual(bom.dependencies.find((d: any) => d.ref === "foreign").dependsOn, ["child"]);
    assert.equal(run([root, foreign]).status, 0);
    assert.equal(read(), first);
    assert.equal(run([root, foreign], "changed").status, 0);
    assert.notEqual(JSON.parse(read()).serialNumber, bom.serialNumber);
    assert.equal(run([root, { ref: "foreign", dependsOn: [] }]).status, 0);
    assert.notEqual(JSON.parse(read()).serialNumber, bom.serialNumber);
  });

  test("REL-001, REL-002, REL-003: SBOM generator creates CycloneDX specification and SHA-256 digest", () => {
    const scriptPath = path.join(scriptsDir, "generate_sbom.sh");
    assert.strictEqual(fs.existsSync(scriptPath), true, "generate_sbom.sh must exist");

    execFileSync("bash", [scriptPath], {
      cwd: rootDir,
      encoding: "utf-8",
      env: {
        ...process.env,
        npm_config_local_prefix: path.join(rootDir, "cli"),
        npm_config_prefix: path.join(rootDir, "cli"),
      },
    });

    const sbomPath = path.join(rootDir, "dist", "sbom.json");
    const checksumPath = path.join(rootDir, "dist", "sbom.json.sha256");

    assert.strictEqual(fs.existsSync(sbomPath), true, "dist/sbom.json must be generated");
    assert.strictEqual(fs.existsSync(checksumPath), true, "dist/sbom.json.sha256 must be generated");

    const sbomContent = fs.readFileSync(sbomPath, "utf-8");
    const sbom = JSON.parse(sbomContent);

    assert.strictEqual(sbom.bomFormat, "CycloneDX");
    assert.strictEqual(sbom.specVersion, "1.5");
    assert.ok(sbom.metadata);
    assert.strictEqual(sbom.metadata.component.name, "nexus-code");
    assert.ok(Array.isArray(sbom.components));
    assert.ok(sbom.components.length >= 10, "Must capture components from Node and Rust manifests");

    // Verify component purls
    const componentNames = sbom.components.map((c: any) => c.name);
    assert.ok(componentNames.includes("commander"), "Must include commander from cli/package.json");
    assert.ok(componentNames.includes("serde"), "Must include serde from core/Cargo.toml");

    // The release SBOM must describe the lockfile production closure that the
    // shipped Linux binaries use, not every compile-only Cargo component.
    const cargoTree = execFileSync(
      "cargo",
      [
        "tree",
        "--locked",
        "--manifest-path",
        path.join(rootDir, "core/Cargo.toml"),
        "--target",
        "x86_64-unknown-linux-gnu",
        "--edges",
        "normal,build",
        "--prefix",
        "none",
        "--format",
        "{p}",
      ],
      { cwd: rootDir, encoding: "utf-8" }
    );
    const rustIdentity = (name: string, version: string) =>
      `${name.replaceAll("-", "_").toLowerCase()}@${version}`;
    const cargoTreeEntries = cargoTree
      .trim()
      .split(/\r?\n/)
      .map((entry) => {
        const match = entry.match(/^(.+?) v([^\s]+)(?:\s|$)/);
        assert.ok(match, `Unparseable Cargo production dependency: ${entry}`);
        return rustIdentity(match[1], match[2]);
      });
    const cargoRoot = cargoTreeEntries[0];
    assert.ok(cargoRoot, "Cargo production tree must identify the root package");
    const expectedCargoClosure = new Set(cargoTreeEntries.slice(1));
    const actualCargoEntries = sbom.components
      .filter((component: any) => component.purl?.startsWith("pkg:cargo/"))
      .map((component: any) => rustIdentity(component.name, component.version));
    assert.strictEqual(
      actualCargoEntries.filter((identity: string) => identity === cargoRoot).length,
      1,
      "Merged SBOM must contain exactly one Cargo root package component"
    );
    const actualCargoClosure = new Set(actualCargoEntries.filter((identity: string) => identity !== cargoRoot));
    assert.deepStrictEqual(
      [...actualCargoClosure].sort(),
      [...expectedCargoClosure].sort(),
      "Cargo SBOM components must exactly match the locked shipped-target normal/build closure"
    );

    // Verify checksum
    const checksumLine = fs.readFileSync(checksumPath, "utf-8").trim();
    assert.ok(checksumLine.endsWith("sbom.json"));

    // Cleanup generated dist
    fs.rmSync(path.join(rootDir, "dist"), { recursive: true, force: true });
  });

  test("SEGR-001 & SEGR-003: Rust core segregation and CLI invocation boundary", () => {
    const coreExe = path.join(rootDir, "core/target/release/harness-core");
    const coreDebugExe = path.join(rootDir, "core/target/debug/harness-core");
    const exe = fs.existsSync(coreExe) ? coreExe : coreDebugExe;

    if (fs.existsSync(exe)) {
      // Execute version check via core CLI
      const versionOut = execFileSync(exe, ["--help"], { encoding: "utf-8" });
      assert.ok(versionOut.includes("High-performance Core Engine for Coding Harness"));
      assert.ok(versionOut.includes("call"));
      assert.ok(versionOut.includes("rpc"));
    }
  });
});
