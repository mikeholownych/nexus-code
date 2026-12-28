import { test } from "node:test";
import assert from "node:assert/strict";
import { compileSeccompFilter, createSeccompFilterFd, seccompRulesForArchitecture } from "../src/seccomp.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync as spawnCompiler } from "node:child_process";
import { wrapSandboxedCommand } from "../src/sandbox.js";
import { ValidationCommandManager } from "../src/core/validation_commands.js";
import { onlyCodes } from "./helpers/expected_errors.js";

function evaluateFilter(program: Buffer, arch: number, syscall: number, arg0 = 0): number {
  let accumulator = 0;
  for (let pc = 0, steps = 0; pc < program.length / 8 && steps++ < 10_000;) {
    const offset = pc * 8;
    const code = program.readUInt16LE(offset);
    const jt = program[offset + 2];
    const jf = program[offset + 3];
    const k = program.readUInt32LE(offset + 4);
    if (code === 0x20) {
      accumulator = k === 0 ? syscall : k === 4 ? arch : k === 16 ? arg0 >>> 0 : 0;
      pc++;
    } else if (code === 0x15) {
      pc += 1 + (accumulator === k ? jt : jf);
    } else if (code === 0x45) {
      pc += 1 + ((accumulator & k) !== 0 ? jt : jf);
    } else if (code === 0x06) {
      return k;
    } else {
      throw new Error(`unexpected BPF opcode 0x${code.toString(16)} at instruction ${pc}`);
    }
  }
  throw new Error("BPF filter did not return within its instruction bound");
}

function filterInstructionCount(program: Buffer): number {
  assert.equal(program.length % 8, 0);
  const count = program.length / 8;
  for (let pc = 0; pc < count; pc++) {
    const offset = pc * 8;
    const code = program.readUInt16LE(offset);
    if (code === 0x15 || code === 0x45) {
      for (const jump of [program[offset + 2], program[offset + 3]]) {
        assert.ok(pc + 1 + jump < count, `jump from ${pc} leaves the filter`);
      }
    }
  }
  return count;
}

test("seccomp BPF validates architecture and has architecture-specific syscall dispatch", () => {
  const x64 = seccompRulesForArchitecture("x86_64");
  const arm64 = seccompRulesForArchitecture("aarch64");
  assert.notDeepEqual(x64, arm64);
  assert.ok(x64.some((rule) => rule.name === "ptrace" && rule.number === 101));
  assert.ok(arm64.some((rule) => rule.name === "ptrace" && rule.number === 117));
  assert.ok(x64.some((rule) => rule.name === "add_key" && rule.number === 248));
  assert.ok(arm64.some((rule) => rule.name === "add_key" && rule.number === 217));
  for (const arch of ["x86_64", "aarch64"] as const) {
    const bytes = compileSeccompFilter(arch);
    assert.ok(bytes.length >= 16);
    assert.equal(bytes.length % 8, 0);
    assert.ok(filterInstructionCount(bytes) > 1);
    const abi = arch === "x86_64" ? 0xc000003e : 0xc00000b7;
    const ptrace = arch === "x86_64" ? 101 : 117;
    const getpid = arch === "x86_64" ? 39 : 172;
    const clone = arch === "x86_64" ? 56 : 220;
    assert.equal(evaluateFilter(bytes, abi, ptrace), 0x00050001, `${arch} ptrace should return ERRNO(EPERM)`);
    assert.equal(evaluateFilter(bytes, abi, 435), 0x00050026, `${arch} clone3 should return ERRNO(ENOSYS)`);
    assert.equal(evaluateFilter(bytes, abi, getpid), 0x7fff0000, `${arch} getpid should be allowed`);
    assert.equal(evaluateFilter(bytes, abi, clone), 0x7fff0000, `${arch} ordinary clone should remain allowed`);
    const CLONE_VM = 0x100, CLONE_THREAD = 0x10000, SIGCHLD = 17;
    assert.equal(evaluateFilter(bytes, abi, clone, CLONE_VM | CLONE_THREAD | 0x00000200 | 0x00000400), 0x7fff0000, `${arch} thread-style clone should remain allowed`);
    assert.equal(evaluateFilter(bytes, abi, clone, SIGCHLD), 0x7fff0000, `${arch} fork-style clone should remain allowed`);
    for (const [name, flag] of [["NEWNS", 0x00020000], ["NEWCGROUP", 0x02000000], ["NEWUTS", 0x04000000], ["NEWIPC", 0x08000000], ["NEWUSER", 0x10000000], ["NEWPID", 0x20000000], ["NEWNET", 0x40000000], ["NEWTIME", 0x80]] as const) {
      assert.equal(evaluateFilter(bytes, abi, clone, SIGCHLD | flag), 0x00050001, `${arch} clone(CLONE_${name}) should return ERRNO(EPERM)`);
    }
    for (const call of [428, 429, 430, 431, 432, 433, 442]) assert.equal(evaluateFilter(bytes, abi, call), 0x00050001, `${arch} mount API syscall ${call} should return ERRNO(EPERM)`);
    if (arch === "x86_64") assert.equal(evaluateFilter(bytes, abi, 217), 0x7fff0000, "x86_64 getdents64 should remain allowed");
    if (arch === "x86_64") assert.equal(evaluateFilter(bytes, abi, 57), 0x7fff0000, "x86_64 fork should remain allowed");
    assert.equal(evaluateFilter(bytes, abi === 0xc000003e ? 0xc00000b7 : 0xc000003e, ptrace), 0x80000000, `${arch} must kill a mismatched syscall ABI`);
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
    const benign = wrapSandboxedCommand("printf benign-ok", workspace, { mode: "bwrap", network: false });
    try {
      assert.equal(benign.sandboxed, true, benign.warning);
      const allowed = spawnSync(benign.argv![0], benign.argv!.slice(1), {
        cwd: workspace, stdio: ["ignore", "pipe", "pipe", benign.seccompFd!], encoding: "utf8",
      });
      assert.equal(allowed.status, 0, `${allowed.stderr}\n${allowed.stdout}`);
      assert.equal(allowed.stdout, "benign-ok");
    } finally { benign.cleanup?.(); }
  } finally { wrapped?.cleanup?.(); fs.rmSync(workspace, { recursive: true, force: true }); }
});

test("live Bubblewrap denies clone(CLONE_NEWUSER) and the new mount API", { skip: !fs.existsSync("/usr/bin/bwrap") || os.platform() !== "linux" }, () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seccomp-ns-"));
  let wrapped: ReturnType<typeof wrapSandboxedCommand> | undefined;
  try {
    const compiled = spawnCompiler("cc", ["-x", "c", "-o", path.join(workspace, "probe"), "-"], { input: String.raw`#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <sys/syscall.h>
#include <unistd.h>
int main(void) {
  errno = 0; long c = syscall(SYS_clone, 0x10000000 | SIGCHLD, 0, 0, 0, 0); int ce = errno;
  errno = 0; long f = syscall(430, "tmpfs", 1); int fe = errno;
  printf("%ld %d %ld %d\n", c, ce, f, fe);
  return c == -1 && ce == EPERM && f == -1 && fe == EPERM ? 0 : 7;
}
` });
    assert.equal(compiled.status, 0, compiled.stderr?.toString());
    wrapped = wrapSandboxedCommand("./probe", workspace, { mode: "bwrap", network: false });
    assert.equal(wrapped.sandboxed, true, wrapped.warning);
    const probe = spawnSync(wrapped.argv![0], wrapped.argv!.slice(1), { cwd: workspace, stdio: ["ignore", "pipe", "pipe", wrapped.seccompFd!], encoding: "utf8" });
    assert.equal(probe.status, 0, `${probe.stderr}\n${probe.stdout}`);
  } finally { wrapped?.cleanup?.(); fs.rmSync(workspace, { recursive: true, force: true }); }
});

test("detached validation supervisor does not retain the parent's seccomp filter FD", { skip: !fs.existsSync("/usr/bin/bwrap") || os.platform() !== "linux", timeout: 15_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seccomp-supervisor-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filterFds = () => fs.readdirSync("/proc/self/fd").flatMap((entry) => {

      const target = onlyCodes(["ENOENT"], () => fs.readlinkSync(`/proc/self/fd/${entry}`), "");
      return target.includes("nexus-seccomp-") ? [target] : [];
  });
  const before = filterFds();
  const manager = new ValidationCommandManager({ baseDir: path.join(root, "validation") });
  const started = await manager.startCheck({
    taskId: "seccomp-fd-lifecycle",
    workspace,
    command: "sleep 10",
    sandbox: "bwrap",
    waitMs: 20,
    authorize: async () => ({ allowed: true }),
  });
  try {
    assert.equal(started.record.outcome, "running");
    assert.deepEqual(filterFds(), before, "the descriptor inherited by the detached supervisor must be closed in its parent");
  } finally {
    await manager.cancelCheck("seccomp-fd-lifecycle", started.record.checkId, { workspace, graceMs: 100 });
  }
});
