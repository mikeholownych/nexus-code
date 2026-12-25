// Test preload (node --import): the first read of a "sessions" directory stalls for NEXUS_TEST_STALL_MS, standing in for a
// starved runner (coverage instrumentation, a loaded host) so a bounded pass can be shown to run out of budget.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const stallMs = Number(process.env.NEXUS_TEST_STALL_MS ?? 0);
const original = fs.readdirSync;
let stalled = false;
fs.readdirSync = function (target, ...rest) {
  if (!stalled && stallMs > 0 && typeof target === "string" && target.endsWith(`${"/"}sessions`)) {
    stalled = true;
    const until = Date.now() + stallMs;
    while (Date.now() < until) { /* busy wait: the budget clock keeps running */ }
  }
  return original.call(this, target, ...rest);
};
syncBuiltinESMExports();
