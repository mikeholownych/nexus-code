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
  const [report, ...commands] = output.split("# Ready-to-run");
  // XERJ generates these commands and their format is not fixed, so private data in them cannot be ruled out.
  if (commands.join("").trim())
    throw new Error("Feedback preview has generated commands that this check cannot verify. Read them yourself before you use them");
  const lines = report.split(/\r?\n/).filter(Boolean);
  const allowed = [
    /^> Written by an AI agent and sent automatically by that agent after using xerj\.$/,
    /^# public durable execution reference coding \(\d{4}-\d{2}-\d{2}\)$/,
    /^\*\*Agent:\*\* Codex  ·  \*\*XERJ:\*\* xerj v[0-9.]+(?:-[a-zA-Z0-9.]+)?  ·  \*\*Platform:\*\* (?:linux|darwin|win32) (?:x86_64|x64|arm64)$/,
    "**Pointed at:** public peer references",
    "**Used it for:** public durable execution reference coding",
    "**Verdict:** Lexical references useful; revision confirmation required",
    "**Numbers:** not measured",
    '**Filed alongside:** <link to the issue or PR you opened, or "nothing broke">',
  ];
  if (lines.length !== allowed.length || !allowed.every((rule, index) =>
    typeof rule === "string" ? rule === lines[index] : rule.test(lines[index]))) {
    throw new Error("Feedback preview contains private data or is unrecognized");
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length > 2) throw new Error("This command only previews feedback");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "xerj-public-"));
  try {
    const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache") };
    const preview = spawnSync("xerj", ["feedback", "--dry-run", ...publicFeedbackArgs],
      { cwd: home, env, encoding: "utf8", timeout: 30_000 });
    if (preview.status !== 0) throw new Error("XERJ preview failed");
    assertPublicFeedbackPreview(preview.stdout);
    console.log("Public feedback preview passed");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
