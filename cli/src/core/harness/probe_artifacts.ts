import * as path from "node:path";
import { ensurePrivateDir } from "../durable_file.js";
import { writeProtectedTextFile } from "../persistence_protection.js";
import { HarnessStore } from "./store.js";
import type { ProbeResult } from "./types.js";

export function writeProbeArtifacts(store: HarnessStore, result: ProbeResult, artifacts: { stdout?: string; stderr?: string; trajectory?: string; diff?: string }): ProbeResult {
  const dir = store.probeDir(result.id);
  ensurePrivateDir(dir);
  const out: ProbeResult = { ...result, artifacts: { ...result.artifacts } };
  if (typeof artifacts.stdout === "string") {
    const p = path.join(dir, "stdout.txt");
    writeProtectedTextFile(p, artifacts.stdout);
    out.artifacts.stdoutRef = p;
  }
  if (typeof artifacts.stderr === "string") {
    const p = path.join(dir, "stderr.txt");
    writeProtectedTextFile(p, artifacts.stderr);
    out.artifacts.stderrRef = p;
  }
  if (typeof artifacts.trajectory === "string") {
    const p = path.join(dir, "trajectory.jsonl");
    writeProtectedTextFile(p, artifacts.trajectory);
    out.artifacts.trajectoryRef = p;
  }
  if (typeof artifacts.diff === "string") {
    const p = path.join(dir, "diff.txt");
    writeProtectedTextFile(p, artifacts.diff);
    out.artifacts.diffRef = p;
  }
  return out;
}
