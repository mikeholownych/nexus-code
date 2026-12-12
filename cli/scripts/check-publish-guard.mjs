import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packagePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));

if (pkg.private === true) {
  console.error("npm publishing is disabled while cli/package.json is private");
  process.exit(1);
}

if (process.env.NEXUS_NPM_PUBLISH_AUTHORIZED !== "1") {
  console.error("npm publishing requires the owner-set NEXUS_NPM_PUBLISH_AUTHORIZED=1 marker");
  process.exit(1);
}
