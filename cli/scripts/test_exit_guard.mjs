// A forced zero exit can discard every queued node:test event. Watch for
// test imports in the child, while allowing bare scripts to exit normally.
import { tracingChannel } from "node:diagnostics_channel";
import * as modules from "node:module";
import { writeSync } from "node:fs";
import { isMainThread } from "node:worker_threads";

if (isMainThread && process.env.NODE_TEST_CONTEXT === "child-v8" && !process.send) {
  let registered = false;
  let drained = false;
  let signal;
  if (modules.registerHooks) {
    const hooks = modules.registerHooks({
      resolve(id, context, next) {
        const resolved = next(id, context);
        if (resolved.url === "node:test") {
          registered = true;
          hooks.deregister();
        }
        return resolved;
      },
    });
  } else {
    // Node 22 before 22.15 runs module hooks on the loader thread.
    // A message might still be queued at process.exit(), so share one bit.
    signal = new Int32Array(new SharedArrayBuffer(4));
    modules.register(import.meta.url, { data: signal });
    // The asynchronous loader does not see CommonJS require() calls.
    tracingChannel("module.require").start.subscribe(({ id }) => {
      if (id === "node:test") registered = true;
    });
  }
  process.once("beforeExit", () => { drained = true; });
  process.on("exit", code => {
    if (code === 0 && !drained && (registered || (signal && Atomics.load(signal, 0)))) {
      process.exitCode = 86; // Incomplete file, reported by run_tests_driver.
      writeSync(2, "missing test result: process exited before suite settlement\n");
    }
  });
}

let imported;
export function initialize(signal) {
  imported = signal;
}
export async function resolve(id, context, next) {
  const resolved = await next(id, context);
  if (resolved.url === "node:test") Atomics.store(imported, 0, 1);
  return resolved;
}
