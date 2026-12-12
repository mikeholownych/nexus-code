import { test } from "node:test";
import assert from "node:assert/strict";
import { compileSeccompFilter, createSeccompFilterFd, seccompRulesForArchitecture } from "../src/seccomp.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync as spawnCompiler } from "node:child_process";
import { wrapSandboxedCommand } from "../src/sandbox.js";

test("seccomp BPF validates architecture and has architecture-specific syscall dispatch", () => {
  const x64 = seccompRulesForArchitecture("x86_64");
  const arm64 = seccompRulesForArchitecture("aarch64");
  assert.notDeepEqual(x64, arm64);
  assert.ok(x64.some((rule) => rule.name === "ptrace" && rule.number === 101));
  assert.ok(arm64.some((rule) => rule.name === "ptrace" && rule.number === 117));
  for (const arch of ["x86_64", "aarch64"] as const) {
    const bytes = compileSeccompFilter(arch);
    assert.ok(bytes.length >= 16);
    assert.equal(bytes.length % 8, 0);
  }
  assert.throws(() => compileSeccompFilter("riscv64" as never), /unsupported architecture/);
});

test("filter FD is anonymous, readable, and setup errors fail closed", () => {
  const filter = createSeccompFilterFd("x86_64");
  try {
    assert.ok(fs.fstatSync(filter.fd).isFile());
    assert.ok(filter.fd >= 3);
    assert.ok(filter.size > 0);
    assert.equal(fs.readSync(filter.fd, Buffer.alloc(filter.size), 0, filter.size, 0), filter.size);
  } finally { filter.close(); }
  assert.throws(() => createSeccompFilterFd("x86_64", { compile: () => { throw new Error("compile refused"); } }), /compile refused/);
  assert.throws(() => createSeccompFilterFd("x86_64", { createTempDirectory: () => { throw new Error("fd setup refused"); } }), /fd setup refused/);
});

test("Bubblewrap compilation failure refuses launch; successful launch carries FD 3", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seccomp-build-"));
  const dependencies = { resolveTrustedSystemTool: () => "/usr/bin/bwrap", bwrapSandboxAvailable: () => true };
  try {
    const refused = wrapSandboxedCommand("true", workspace, { mode: "bwrap" }, {
      ...dependencies, createSeccompFilter: () => { throw new Error("filter compile failure"); },
    });
    assert.equal(refused.sandboxed, false);
    assert.match(refused.warning ?? "", /filter setup failed/);
    const wrapped = wrapSandboxedCommand("true", workspace, { mode: "bwrap" }, {
      ...dependencies, createSeccompFilter: () => createSeccompFilterFd("x86_64"),
    });
    try {
      assert.equal(wrapped.sandboxed, true);
      assert.equal(wrapped.seccompFd !== undefined, true);
      assert.ok(wrapped.argv?.includes("--seccomp"));
      assert.equal(wrapped.argv?.[wrapped.argv.indexOf("--seccomp") + 1], "3");
    } finally { wrapped.cleanup?.(); }
  } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
});

test("live Bubblewrap installs the filter and denies ptrace with EPERM", { skip: !fs.existsSync("/usr/bin/bwrap") || os.platform() !== "linux" }, () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seccomp-"));
  let wrapped: ReturnType<typeof wrapSandboxedCommand> | undefined;
  try {
    const compiled = spawnCompiler("cc", ["-x", "c", "-o", path.join(workspace, "probe"), "-"], { input: String.raw`#include <errno.h>
#include <stdio.h>
#include <sys/ptrace.h>
int main(void) { errno=0; long r=ptrace(PTRACE_TRACEME,0,0,0); printf("%ld %d\n",r,errno); return r == -1 && errno == EPERM ? 0 : 7; }
` });
    assert.equal(compiled.status, 0, compiled.stderr?.toString());
    wrapped = wrapSandboxedCommand("./probe", workspace, { mode: "bwrap", network: false });
    assert.equal(wrapped.sandboxed, true, wrapped.warning);
    const probe = spawnSync(wrapped.argv![0], wrapped.argv!.slice(1), {
      cwd: workspace, stdio: ["ignore", "pipe", "pipe", wrapped.seccompFd!], encoding: "utf8",
    });
    assert.equal(probe.status, 0, `${probe.stderr}\n${probe.stdout}`);
    assert.match(probe.stdout, /-1 1/);
  } finally { wrapped?.cleanup?.(); fs.rmSync(workspace, { recursive: true, force: true }); }
});
