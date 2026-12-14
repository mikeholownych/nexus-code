// Entry point of the child process that `inspectGateAsync` starts. It runs the synchronous gate inspection away from
// the sidecar's event loop and prints the result as one JSON document.
import { inspectGate } from "./verification.js";

const [cwd, branch] = process.argv.slice(2);
process.stdout.write(JSON.stringify(inspectGate(cwd, branch || undefined)));
