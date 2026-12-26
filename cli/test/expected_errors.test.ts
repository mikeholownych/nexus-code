import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { isAlive, onlyCodes, onlyError, signalIfAlive } from "./helpers/expected_errors.js";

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
