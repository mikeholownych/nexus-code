#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { runRepresentativeEngineeringSuite } from "../src/ceri/representative_suite.js";

async function main() {
  const args = process.argv.slice(2);
  let outDir = "";
  let taskIds: string[] | undefined;
  let liveLocalProvider = false;
  let liveLocalHomeDir: string | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out-dir" && args[i + 1]) {
      outDir = path.resolve(args[++i]);
    } else if (args[i] === "--tasks" && args[i + 1]) {
      taskIds = args[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (args[i] === "--live-local") {
      liveLocalProvider = true;
    } else if (args[i] === "--live-home" && args[i + 1]) {
      liveLocalHomeDir = path.resolve(args[++i]);
    }
  }

  if (!outDir) {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-v132-outcome-eval-"));
  }
  fs.mkdirSync(outDir, { recursive: true });

  const evidenceDir = path.join(outDir, "ceri-evidence");
  const result = await runRepresentativeEngineeringSuite({
    evidenceDir,
    ...(taskIds ? { taskIds } : {}),
    ...(liveLocalProvider ? { liveLocalProvider: true } : {}),
    ...(liveLocalHomeDir ? { liveLocalHomeDir } : {}),
  });

  fs.writeFileSync(path.join(outDir, "outcome-summary.json"), JSON.stringify(result.summary, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(outDir, "outcome-runs.json"), JSON.stringify(result.runs, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(outDir, "outcome-report.md"), result.summaryMarkdown, "utf8");
  fs.writeFileSync(path.join(outDir, "retrospectives.json"), JSON.stringify(result.retrospectives, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(outDir, "retrospectives.md"), result.retrospectivesMarkdown, "utf8");

  console.log(result.summaryMarkdown);
  console.log(`Artifacts written to: ${outDir}`);
  console.log(
    `Totals: passed=${result.summary.counts.passedWithEvidence}/${result.summary.totalRuns} ` +
      `(executed=${result.summary.executedRuns}), failed=${result.summary.counts.failedWithEvidence}, ` +
      `partial=${result.summary.counts.partialOrBlocked}, notRun=${result.summary.counts.notRun}, ` +
      `inconclusive=${result.summary.counts.inconclusiveOrUnavailable}, retrospectives=${result.retrospectives.length}`,
  );

  if (result.summary.counts.failedWithEvidence > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Engineering outcome evaluation failed:", err);
  process.exitCode = 2;
});
