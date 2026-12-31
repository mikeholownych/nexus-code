// A forced zero exit can discard every queued node:test event. Arm only
// for test modules so a bare script can still exit successfully.
import { after } from "node:test";
import { registerHooks } from "node:module";
import { writeSync } from "node:fs";
import { isMainThread } from "node:worker_threads";

if (isMainThread && process.env.NODE_TEST_CONTEXT === "child-v8" && !process.send) {
  const hooks = registerHooks({
    resolve(id, context, next) {
      const resolved = next(id, context);
      if (resolved.url === "node:test") {
        hooks.deregister();
        let settled = false;
        after(() => { settled = true; });
        process.on("exit", code => {
          if (!settled && code === 0) {
            process.exitCode = 1;
            writeSync(2, "missing test result: process exited before suite settlement\n");
          }
        });
      }
      return resolved;
    },
  });
}
