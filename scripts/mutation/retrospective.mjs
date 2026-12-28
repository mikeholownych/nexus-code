import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { generateControlledRetrospective, mutationEvidenceFromReport } from "../../cli/src/ceri/retrospective.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
function readJson(file, limit) {
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw Error("Invalid input size");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw Error("Incomplete input");
      offset += n;
    }
    return JSON.parse(bytes.toString("utf8"));
  } finally { fs.closeSync(fd); }
}
try {
  const [reportPath, runsPath, ...extra] = process.argv.slice(2);
  if (!reportPath || !runsPath || extra.length) throw Error("Expected report and outcome runs");
  const registryBytes = fs.readFileSync(path.join(here, "registry.json"));
  const sha256 = createHash("sha256").update(registryBytes).digest("hex");
  if (sha256 !== fs.readFileSync(path.join(here, "registry.sha256"), "utf8").trim()) throw Error("Registry digest mismatch");
  const registry = JSON.parse(registryBytes);
  const expected = { sha256, requiredIds: registry.filter(r => r.status !== "future").map(r => r.id),
    futureIds: registry.filter(r => r.status === "future").map(r => r.id) };
  const evidence = mutationEvidenceFromReport(readJson(reportPath, 4_194_304), expected);
  const runs = readJson(runsPath, 16_777_216);
  if (!evidence || !Array.isArray(runs) || !runs.length || runs.length > 1000 ||
      runs.some(run => !run || run.providerMetadata?.repositoryRevision !== evidence.commit ||
        run.providerMetadata?.dirtyWorktree !== false)) throw Error("Incomplete or mismatched qualification evidence");
  const retros = runs.map(run => generateControlledRetrospective(run, { mutationEvidence: evidence }))
    .filter(Boolean);
  console.log(JSON.stringify(retros, null, 2));
} catch {
  console.error("Retrospective blocked: invalid or mismatched evidence");
  process.exitCode = 2;
}
