// tsc does not emit data files: copy the JSON data read at runtime (models.dev snapshot, host pins) next to the compiled code.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
fs.mkdirSync(path.join(cli, "dist"), { recursive: true });
for (const name of fs.readdirSync(path.join(cli, "src")).filter((f) => f.endsWith(".json"))) {
  fs.copyFileSync(path.join(cli, "src", name), path.join(cli, "dist", name));
}
const qualityPrompts = path.resolve(cli, "../docs/v1.3.2/engineering-quality-prompts/v1");
const packagedQualityPrompts = path.join(cli, "dist", "data", "quality-prompts", "v1");
fs.mkdirSync(packagedQualityPrompts, { recursive: true });
for (const name of ["ai-slop.md", "security.md", "code.md"]) {
  fs.copyFileSync(path.join(qualityPrompts, name), path.join(packagedQualityPrompts, name));
}
