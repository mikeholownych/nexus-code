import * as path from "node:path";
import { existsSync } from "node:fs";
import { serve } from "./serve.js";

// Packaged hosts resolve their own runtime without consulting PATH or the checkout.
if (existsSync(path.join(__dirname, "sidecar.js"))) {
  process.env.NEXUS_DESKTOP_SIDECAR = path.join(__dirname, "sidecar.js");
  process.env.NEXUS_CORE_BIN = path.join(__dirname, process.platform === "win32" ? "harness-core.exe" : "harness-core");
}
serve();
