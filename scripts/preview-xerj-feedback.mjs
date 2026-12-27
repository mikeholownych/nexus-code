import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

// Only fixed public fields are permitted. Never pass repository or user text.
export const publicFeedbackArgs = Object.freeze([
  "--no-autofill", "--agent", "Codex", "--used-for", "public durable execution reference coding",
  "--verdict", "Lexical references useful; revision confirmation required",
  "--pointed-at", "public peer references", "--numbers", "not measured",
]);

export function assertPublicFeedbackPreview(output) {
  const report = output.split("# Ready-to-run")[0];
  if (!report.includes("**Used it for:**") || !report.includes("**Verdict:**") ||
      /(?:\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:^|[\s"'(])(?:\/(?:home|Users|root|tmp|var|etc|mnt|private)\/|[A-Za-z]:\\)|\b(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]+|\b(?:password|token|secret)\s*[:=])/im.test(report)) {
    throw new Error("Feedback preview contains private data or is unrecognized");
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.slice(2).some(arg => arg !== "--submit")) throw new Error("Only --submit is supported");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "xerj-public-"));
  try {
    const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache") };
    const run = mode => spawnSync("xerj", ["feedback", mode, ...publicFeedbackArgs,
      ...(mode === "--submit" ? ["--no-github"] : [])], { cwd: home, env, encoding: "utf8", timeout: 30_000 });
    const preview = run("--dry-run");
    if (preview.status !== 0) throw new Error("XERJ preview failed");
    assertPublicFeedbackPreview(preview.stdout);
    if (process.argv.includes("--submit")) {
      const submitted = run("--submit");
      if (submitted.status !== 0) throw new Error("XERJ submission failed");
      console.log("Public feedback submitted");
    } else {
      console.log("Public feedback preview passed");
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
