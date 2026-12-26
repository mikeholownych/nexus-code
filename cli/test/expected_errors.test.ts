import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { completeJsonLines, exitZero, isAlive, onlyCodes, onlyError, procText, signalIfAlive } from "./helpers/expected_errors.js";

const fail = (code?: string) => () => { throw Object.assign(new Error(code ?? "boom"), code ? { code } : {}); };

test("a listed code returns the fallback; anything else is thrown", () => {
  assert.equal(onlyCodes(["ENOENT"], fail("ENOENT"), "none"), "none");
  assert.equal(onlyCodes(["ENOENT"], () => "value", "none"), "value");
  assert.throws(() => onlyCodes(["ENOENT"], fail("EACCES"), "none"), { code: "EACCES" });
  assert.throws(() => onlyCodes(["ENOENT"], fail(), "none"), /boom/);
});

test("a rejection handler accepts only the expected error", async () => {
  assert.equal(await Promise.reject(new Error("socket hang up")).catch(onlyError(/socket hang up/)), undefined);
  await assert.rejects(Promise.reject(new TypeError("x is not a function")).catch(onlyError(/socket hang up/)), /x is not a function/);
});

test("process probes treat only a missing process as gone", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  assert.equal(isAlive(child.pid!), true);
  assert.equal(signalIfAlive(child.pid!, "SIGKILL"), true);
  await exited;
  assert.equal(isAlive(child.pid!), false);
  assert.equal(signalIfAlive(child.pid!, "SIGKILL"), false);
  assert.throws(() => signalIfAlive(child.pid!, "SIGNOPE" as NodeJS.Signals), { code: "ERR_UNKNOWN_SIGNAL" });
});

test("a command's non-zero exit is an answer; a command that cannot run is an error", () => {
  const node = (code: number) => () => execFileSync(process.execPath, ["-e", `process.exit(${code})`], { stdio: "ignore" });
  assert.equal(exitZero(node(0)), true);
  assert.equal(exitZero(node(1)), false);
  assert.equal(exitZero(node(1), 1), false);
  assert.throws(() => exitZero(node(2), 1), { status: 2 });
  assert.throws(() => exitZero(() => execFileSync("nexus-no-such-command", { stdio: "ignore" })), { code: "ENOENT" });
});

test("only an unfinished last line of a JSON-lines file is left out", () => {
  assert.deepEqual(completeJsonLines('{"a":1}\n{"a":2}\n{"a":'), [{ a: 1 }, { a: 2 }]);
  assert.throws(() => completeJsonLines('{"a":\n{"a":2}\n'), SyntaxError);
});

test("an exited process group is gone, also where the kernel answers EPERM for it", (t) => {
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); });
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  t.after(() => Object.defineProperty(process, "platform", platform));
  // macOS answers EPERM for a group whose members have all exited but are not yet reaped.
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  assert.equal(signalIfAlive(-4242, "SIGKILL"), false);
  assert.throws(() => signalIfAlive(4242, "SIGKILL"), { code: "EPERM" }, "a single process: a real refusal");
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  assert.throws(() => signalIfAlive(-4242, "SIGKILL"), { code: "EPERM" }, "elsewhere: a real refusal");
});

test("a process that exits while its /proc file is being read is gone, not an error", { skip: process.platform !== "linux" && "/proc is Linux-only" }, async (t) => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const fd = fs.openSync(`/proc/${child.pid}/status`, "r");
  t.after(() => fs.closeSync(fd));
  const exited = new Promise((resolve) => child.on("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  assert.throws(() => fs.readFileSync(fd), { code: "ESRCH" }, "precondition: the kernel answers ESRCH");
  assert.equal(procText(fd), "");
  assert.equal(procText("/proc/2147483647/cmdline"), "");
  assert.throws(() => procText("/proc/self"), { code: "EISDIR" });
});
