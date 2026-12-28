import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const reporter = fileURLToPath(new URL("./reporter.mjs", import.meta.url));
const digest = text => createHash("sha256").update(text).digest("hex");
const safePath = name => typeof name === "string" && name.split("/").every(p => p && p !== "." && p !== ".." && !p.includes("\\"));
function sourceFile(root, name) {
  if (!safePath(name)) throw new Error("Invalid relative path");
  const target = path.join(root, name);
  if (fs.realpathSync(target) !== target || !fs.lstatSync(target).isFile()) throw new Error("Non-regular source");
  return target;
}
export function applyMutation(text, before, after) {
  if (typeof before !== "string" || typeof after !== "string" || !before ||
      occurrences(text, before) !== 1 || before === after) throw new Error("Invalid mutation");
  return text.replace(before, () => after);
}
function occurrences(text, needle) {
  if (typeof needle !== "string" || !needle) return 0;
  return text.split(needle).length - 1;
}
export function classify(baseline, mutant, restored, expected) {
  const target = r => r?.events?.filter(e => e.name === expected.name && !e.skip) ?? [];
  const healthy = r => r?.exit === 0 && !r.timeout && !r.overflow && Array.isArray(r.events) &&
    !r.events.some(e => e.type === "fail") && target(r).length === 1 && target(r)[0].type === "pass";
  if (!healthy(baseline)) return "BLOCKED";
  if (mutant?.timeout || mutant?.overflow) return "BLOCKED";
  if (!healthy(restored)) return "ERROR";
  if (healthy(mutant)) return "SURVIVED";
  if (mutant?.exit === 0 && target(mutant).length === 0) return "BLOCKED";
  const failures = mutant?.events?.filter(e => e.type === "fail") ?? [];
  if (mutant?.exit === 1 && failures.length === 1 && target(mutant).length === 1 &&
      failures[0].name === expected.name && failures[0].code === "ERR_ASSERTION" &&
      failures[0].message?.split("\n", 1)[0] === expected.marker) return "KILLED";
  return "ERROR";
}

/** Record a separately reviewed equivalence claim. It never counts as a kill. */
export function reviewEquivalent(result, review) {
  if (result.classification !== "SURVIVED" || !/^[a-f0-9]{64}$/.test(result.mutationDigest ?? "") ||
      review?.mutationDigest !== result.mutationDigest || typeof review.review !== "string" ||
      !review.review.trim() || typeof review.rationale !== "string" || !review.rationale.trim()) return result;
  return { ...result, classification: "EQUIVALENT", equivalenceReview: { review: review.review, rationale: review.rationale } };
}

/** Tests run with a read-only source mount and no host home, network or process namespace. */
function execute(snapshot, spec, options) {
  if (!safePath(spec.test)) throw new Error("Invalid test path");
  const cwd = spec.cwd ?? ".";
  if (cwd !== "." && !safePath(cwd)) throw new Error("Invalid working directory");
  const args = ["--unshare-all", "--die-with-parent", "--new-session",
    "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
    "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--ro-bind", "/usr/share/git-core/templates", "/usr/share/git-core/templates",
    "--symlink", "usr/bin", "/bin", "--proc", "/proc", "--dev", "/dev",
    "--tmpfs", "/tmp", "--dir", "/tmp/home", "--dir", "/home", "--dir", "/runtime",
    "--ro-bind", process.execPath, "/runtime/node", "--dir", "/harness",
    "--ro-bind", options.reporter ?? reporter, "/harness/reporter.mjs", "--ro-bind", snapshot, "/workspace",
    "--clearenv", "--setenv", "HOME", "/tmp/home", "--setenv", "XDG_CONFIG_HOME", "/tmp/home/config",
    "--setenv", "XDG_CACHE_HOME", "/tmp/home/cache", "--setenv", "PATH", "/runtime:/usr/bin:/bin",
    "--setenv", "GIT_CONFIG_NOSYSTEM", "1", "--setenv", "GIT_CONFIG_GLOBAL", "/dev/null",
    "--chdir", cwd === "." ? "/workspace" : "/workspace/" + cwd];
  if (options.dependencies) {
    if (!safePath(options.dependencyPath ?? "cli/node_modules")) throw new Error("Invalid dependency path");
    args.push("--ro-bind", options.dependencies, "/workspace/" + (options.dependencyPath ?? "cli/node_modules"));
  }
  args.push("/runtime/node", ...(spec.ts ? ["--import", "tsx"] : []), "--test",
    "--test-reporter=/harness/reporter.mjs", "--test-name-pattern=^" + spec.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
    "/workspace/" + spec.test);
  return new Promise(resolve => {
    let output = "", timeout = false, overflow = false;
    const child = spawn("/usr/bin/bwrap", args, { detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin" } });
    const stop = () => { if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} } };
    const timer = setTimeout(() => { timeout = true; stop(); }, options.timeoutMs ?? 120_000);
    const abort = () => { timeout = true; stop(); };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    child.stdout.on("data", chunk => {
      output += chunk.toString();
      if (output.length > 1_048_576) { overflow = true; stop(); }
    });
    child.stderr.resume();
    child.on("error", () => { clearTimeout(timer); options.signal?.removeEventListener("abort", abort);
      resolve({ exit: null, events: [] }); });
    child.on("close", exit => {
      clearTimeout(timer); options.signal?.removeEventListener("abort", abort);
      let events = [];
      try { const data = JSON.parse(output); if (Array.isArray(data.events)) events = data.events; } catch {}
      resolve({ exit, timeout, overflow, events });
    });
  });
}

/** Each run owns its temporary tree. The source tree is never written or mounted writable. */
export async function runMutation(source, spec, options = {}) {
  const result = { id: spec.id, classification: "ERROR", mutationDigest: digest(JSON.stringify([spec.file, spec.before, spec.after])) };
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-mutation-"));
  const snapshot = path.join(temp, "source");
  try {
    if (!spec.id || !spec.name || !spec.marker || typeof spec.after !== "string" || spec.before === spec.after ||
        !Array.isArray(options.files) || !options.files.includes(spec.file) || !options.files.includes(spec.test) ||
        new Set(options.files).size !== options.files.length) {
      result.classification = "INVALID";
    } else {
      const original = fs.readFileSync(sourceFile(source, spec.file), "utf8");
      result.sourceDigest = digest(original);
      if (occurrences(original, spec.before) !== 1) result.classification = "INVALID";
      else {
        fs.mkdirSync(snapshot);
        for (const name of options.files) {
          if (/(^|\/)(?:\.git|\.env[^/]*|\.npmrc|\.netrc|credentials(?:\.json|\.env)?|secrets(?:\.json|\.env)?|\.nexus)(?:\/|$)/i.test(name))
            throw new Error("Sensitive snapshot input");
          const from = sourceFile(source, name);
          const to = path.join(snapshot, name);
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
          fs.chmodSync(to, fs.statSync(from).mode & 0o777);
        }
        if (options.dependencies) {
          const depPath = options.dependencyPath ?? "cli/node_modules";
          if (!safePath(depPath)) throw new Error("Invalid dependency path");
          fs.mkdirSync(path.join(snapshot, depPath), { recursive: true });
        }
        const target = sourceFile(snapshot, spec.file);
        const summary = r => ({ exit: r.exit, timeout: Boolean(r.timeout), overflow: Boolean(r.overflow),
          targetPasses: r.events.filter(e => e.name === spec.name && e.type === "pass" && !e.skip).length,
          targetAssertion: r.events.some(e => e.name === spec.name && e.type === "fail" &&
            e.code === "ERR_ASSERTION" && e.message?.split("\n", 1)[0] === spec.marker),
          failures: r.events.filter(e => e.type === "fail").length });
        const baseline = await execute(snapshot, spec, options);
        result.baseline = summary(baseline);
        if (classify(baseline, baseline, baseline, spec) === "BLOCKED") result.classification = "BLOCKED";
        else {
          fs.writeFileSync(target, applyMutation(original, spec.before, spec.after));
          const mutant = await execute(snapshot, spec, options);
          fs.writeFileSync(target, original);
          const restored = await execute(snapshot, spec, options);
          result.mutant = summary(mutant);
          result.restored = summary(restored);
          result.classification = classify(baseline, mutant, restored, spec);
        }
        if (digest(fs.readFileSync(sourceFile(source, spec.file), "utf8")) !== result.sourceDigest)
          result.classification = "ERROR";
      }
    }
  } catch { result.classification = "ERROR"; }
  finally {
    try { (options.cleanup ?? (p => fs.rmSync(p, { recursive: true, force: true })))(temp); }
    catch { result.classification = "ERROR"; }
  }
  return spec.equivalenceReview ? reviewEquivalent(result, spec.equivalenceReview) : result;
}
