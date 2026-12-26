import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { operatorSetting } from "./client.js";
import { buildMcpEnvironment } from "./mcp.js";
import { extractCompilerDiagnostics, Diagnostic } from "./diagnostics.js";
import { pathEscapesRoot } from "./path_within.js";
import { runProbeProcess } from "./core/harness/probe_process.js";

export interface TestRunResult {
  command: string;
  success: boolean;
  /** The verifier hit its deadline (runner `timed_out`, or the bridge got no answer). Never combined with success. */
  timedOut?: boolean;
  /** The verifier process's exit code, when the runner reported one. */
  exitCode?: number;
  /** The executor itself failed (it returned failure, threw, or gave no exit status): the command may never have run. */
  executorFailed?: boolean;
  /** The executor returned a malformed envelope, so its partial output cannot classify the candidate. */
  evidenceMissing?: boolean;
  /** The run was cancelled (operator interrupt or abort). Distinct from a timeout; never passing evidence. */
  cancelled?: boolean;
  /** Digest and completeness of the whole output, when the executor captured it. `rawOutput` may be shortened. */
  streams?: OutputStreams;
  rawOutput: string;
  failures: string[];
  diagnostics: Diagnostic[];
}

export type TestCommandExecutor = (command: string) => Promise<{ success: boolean; output: string; error?: string; timedOut?: boolean; cancelled?: boolean }>;

export const DEFAULT_VERIFIER_TIMEOUT_SECS = 300;

const VERIFIER_CLEANUP_MS = 5_000;
const MAX_VERIFIER_MS = 2_147_483_647 - VERIFIER_CLEANUP_MS;

export function verifierTimeoutSecs(configured?: number): number {
  for (const value of [configured, Number(process.env.NEXUS_VERIFIER_TIMEOUT_SECS)]) {
    if (value !== undefined && Number.isSafeInteger(value) && value > 0 && value * 1000 <= MAX_VERIFIER_MS) return value;
  }
  return DEFAULT_VERIFIER_TIMEOUT_SECS;
}

function validateFilterPattern(filterPattern?: string): string | undefined {
  if (!filterPattern) return undefined;
  // The filter is interpolated into a shell command: letters, digits and `_ : . / -` with single spaces only (no
  // newline, quote or shell metacharacter), and it may not start with `-` (it would become a runner flag).
  const trimmed = filterPattern.trim();
  if (!trimmed) return undefined;
  if (!/^[A-Za-z0-9_:./ -]+$/.test(trimmed) || trimmed.startsWith("-")) {
    throw new Error(`Invalid test filter pattern '${filterPattern}': contains unsafe characters.`);
  }
  return trimmed;
}

/**
 * Python tests with no project configuration (no pyproject.toml / setup.py): `test_*.py` files in `tests/` or at the
 * root, run with the standard library's unittest (always present, unlike pytest).
 */
function unittestLayout(root: string): DiscoveredVerifier | null {
  const testFiles = (dir: string) => {
    try {
      return fs.readdirSync(path.join(root, dir)).filter((name) => /^test_.*\.py$/.test(name));
    } catch {
      return [];
    }
  };
  if (testFiles("tests").length) return { command: "python3 -m unittest discover -s tests", evidence: `tests/${testFiles("tests")[0]}` };
  if (testFiles("test").length) return { command: "python3 -m unittest discover -s test", evidence: `test/${testFiles("test")[0]}` };
  if (testFiles(".").length) return { command: "python3 -m unittest discover", evidence: testFiles(".")[0] };
  return null;
}

function selectPytestConfig(root: string): string | null | undefined {
  const present = (file: string): boolean => {
    try {
      fs.lstatSync(path.join(root, file));
      return true;
    } catch {
      return false;
    }
  };
  const hasSection = (file: string, matcher: RegExp): boolean => {
    try {
      return fs.readFileSync(path.join(root, file), "utf8").split(/\r?\n/).some((line) => matcher.test(line.trim()));
    } catch {
      return false;
    }
  };
  for (const [file, matcher] of [
    ["pytest.ini", null],
    [".pytest.ini", null],
    ["pyproject.toml", /^\[tool\.pytest(?:\.ini_options)?\](?:\s*#.*)?$/],
    ["tox.ini", /^\[pytest\](?:\s*#.*)?$/],
    ["setup.cfg", /^\[tool:pytest\](?:\s*#.*)?$/],
  ] as const) {
    if (!present(file)) continue;
    if (!isSafeWorkspaceFile(root, file)) return null;
    if (matcher === null || hasSection(file, matcher)) return file;
  }
  for (const fallback of ["pyproject.toml", "setup.py"]) {
    if (!present(fallback)) continue;
    if (!isSafeWorkspaceFile(root, fallback)) return null;
    return fallback;
  }
  return undefined;
}

export interface DiscoveredVerifier {
  command: string;
  /** Repository file that justifies selecting this verifier. */
  evidence: string;
}

/**
 * Select a verifier only when repository files justify one. There is no `npm test` fallback:
 * a workspace with no applicable verifier has none (returns null).
 */
export function discoverVerifier(workspace: string, filterPattern?: string): DiscoveredVerifier | null {
  const root = path.resolve(workspace);
  const filter = validateFilterPattern(filterPattern);
  const has = (p: string) => fs.existsSync(path.join(root, p));

  if (has("Makefile")) {
    try {
      if (/^test:/m.test(fs.readFileSync(path.join(root, "Makefile"), "utf-8"))) {
        return {
          command: filter ? `make test FILTER="${filter}"` : "make test",
          evidence: "Makefile:test",
        };
      }
    } catch {}
  }
  if (has("Cargo.toml")) {
    return {
      command: filter ? `cargo test -- ${filter}` : "cargo test",
      evidence: "Cargo.toml",
    };
  }
  if (has("core/Cargo.toml")) {
    return {
      command: filter
        ? `cargo test --manifest-path core/Cargo.toml -- ${filter}`
        : "cargo test --manifest-path core/Cargo.toml",
      evidence: "core/Cargo.toml",
    };
  }

  for (const pkgRel of ["package.json", "cli/package.json"]) {
    if (!has(pkgRel)) continue;
    let script: unknown;
    try {
      script = JSON.parse(fs.readFileSync(path.join(root, pkgRel), "utf-8"))?.scripts?.test;
    } catch {
      continue;
    }
    if (typeof script !== "string" || !script.trim() || /no test specified/i.test(script)) continue;
    const command = pkgRel === "package.json" ? "npm test" : "npm --prefix cli test";
    const evidence = pkgRel + ":scripts.test";
    if (!filter) return { command, evidence };
    // npm appends arguments. A Node flag after a positional path would be
    // interpreted as another file, and a compound script may target a different runner.
    if (/^node\s+--test(?:\s+--(?:test-reporter|test-concurrency|import|require)(?:=|\s+)[\w./-]+)*$/.test(script.trim())) {
      return { command: command + ' -- --test-name-pattern="' + filter + '"', evidence };
    }
    if (/^(?:jest|vitest)(?:\s+[\w./=-]+)*$/.test(script.trim())) {
      return { command: command + ' -- -t "' + filter + '"', evidence };
    }
    throw new Error("Test filtering is unavailable for " + evidence + ". Run the full suite without a filter.");
  }

  const pytestConfig = selectPytestConfig(root);
  if (pytestConfig === null) return null;
  if (pytestConfig) {
    return {
      command: filter ? 'python3 -m pytest -k "' + filter + '"' : "python3 -m pytest",
      evidence: pytestConfig,
    };
  }
  if (has("go.mod")) {
    return {
      command: filter ? `go test ./... -run "${filter}"` : "go test ./...",
      evidence: "go.mod",
    };
  }
  const unittest = unittestLayout(root);
  if (unittest) {
    return {
      command: filter ? `${unittest.command} -k "${filter}"` : unittest.command,
      evidence: unittest.evidence,
    };
  }
  return null;
}

export type TypecheckMode = "off" | "record" | "enforce";

/** NEXUS_TYPECHECK (off | enforce) overrides the configured mode; a configured verifier makes the check record-only by default. */
export function typecheckMode(configured: TypecheckMode | undefined, hasConfiguredVerifier: boolean): TypecheckMode {
  const env = process.env.NEXUS_TYPECHECK?.trim().toLowerCase();
  if (env === "off" || env === "enforce") return env;
  return configured ?? (hasConfiguredVerifier ? "record" : "enforce");
}

export interface DiscoveredTypecheck {
  tool: "tsc" | "cargo" | "go" | "pyright" | "mypy";
  /** The tool is on no search path the check would use here: reported UNAVAILABLE without running or asking approval. */
  missingTool?: boolean;
  /** Prints the tool version; run as its own call so no shell operator is assumed. */
  probe: string;
  command: string;
  /** Workspace-relative configuration file the check ran under. */
  configPath: string;
  /** Workspace-relative project directory, including for projects nested inside a monorepo. */
  projectRoot?: string;
  configSha256: string;
  /** Hash of the resolved tool launcher, so an approval binds to the binary that runs. */
  toolSha256?: string;
  /** Set when the configuration is not one a type-check can stand for (e.g. a solution-style tsconfig). */
  skipReason?: string;
  /** Discovery hit a hard safety cap, so the set of project checks is incomplete. */
  discoveryIncomplete?: boolean;
}

const sha256File = (file: string): string | undefined => {
  try {
    return createHash("sha256").update(fs.readFileSync(fs.realpathSync(file))).digest("hex");
  } catch {
    return undefined;
  }
};

function resolveOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return undefined;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const shellPath = (value: string) => /^[A-Za-z0-9_./-]+$/.test(value) ? value : shellQuote(value);

/** Discover one check per configured project, including nested packages in a monorepo. */
export function discoverTypechecks(workspace: string): DiscoveredTypecheck[] {
  const root = path.resolve(workspace);
  const result: DiscoveredTypecheck[] = [];
  const ignored = new Set([".git", "node_modules", "target", "dist", "build", "coverage", ".venv", "venv", "vendor"]);
  const queue = [root];
  const seen = new Set<string>();
  // Bound repository-controlled traversal. If this limit is reached, callers get all checks found so far;
  // the explicit cap prevents a generated or hostile workspace from turning verification into an unbounded scan.
  const maxDirectories = 20_000;
  const maxChecks = 32;
  let capped = false;
  while (queue.length && seen.size < maxDirectories) {
    const project = queue.shift()!;
    let real: string;
    try { real = fs.realpathSync(project); } catch { continue; }
    if (seen.has(real) || (real !== root && !real.startsWith(`${root}${path.sep}`))) continue;
    seen.add(real);
    const checks = discoverTypechecksAtRoot(root, project);
    if (checks.length) {
      const available = maxChecks - result.length;
      result.push(...checks.slice(0, available));
      if (checks.length > available) { capped = true; break; }
    }
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(project, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || ignored.has(entry.name)) continue;
      queue.push(path.join(project, entry.name));
    }
  }
  if (queue.length) capped = true;
  if (capped) result.push({ tool: "tsc", probe: "", command: "<bounded project discovery>", configPath: "<workspace project scan>", configSha256: "", skipReason: "workspace contains more projects than the bounded type-check discovery limit permits", discoveryIncomplete: true });
  return result;
}

/** Compatibility helper for callers that need the workspace-root project's check. */
export function discoverTypecheck(workspace: string): DiscoveredTypecheck | null {
  const root = path.resolve(workspace);
  return discoverTypecheckAtRoot(root, root) ?? discoverTypecheckAtRoot(root, path.join(root, "core"));
}

function discoverTypecheckAtRoot(root: string, project: string): DiscoveredTypecheck | null {
  return discoverTypechecksAtRoot(root, project)[0] ?? null;
}

function discoverTypechecksAtRoot(root: string, project: string): DiscoveredTypecheck[] {
  const projectRelative = path.relative(root, project).split(path.sep).join("/");
  const prefix = projectRelative ? `cd ${shellQuote(projectRelative)} && ` : "";
  const read = (rel: string): string | null => {
    try {
      return fs.readFileSync(path.join(project, rel), "utf-8");
    } catch {
      return null;
    }
  };
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const checks: DiscoveredTypecheck[] = [];
  const tsconfig = read("tsconfig.json");
  if (tsconfig !== null) {
    const local = path.join(project, "node_modules/.bin/tsc");
    const useLocal = fs.existsSync(local);
    const tsc = useLocal ? "./node_modules/.bin/tsc" : "tsc";
    const solution = /"(?:references|composite)"\s*:/.test(tsconfig);
    checks.push({
      tool: "tsc",
      probe: `${prefix}${tsc} --version`,
      command: `${prefix}${tsc} --noEmit --incremental false -p tsconfig.json`,
      configPath: [projectRelative, "tsconfig.json"].filter(Boolean).join("/"),
      ...(projectRelative ? { projectRoot: projectRelative } : {}),
      configSha256: sha(tsconfig),
      toolSha256: sha256File(useLocal ? local : resolveOnPath("tsc") ?? ""),
      ...(useLocal || resolveOnPath("tsc") ? {} : { missingTool: true }),
      ...(solution ? { skipReason: "tsconfig.json is solution-style or composite (references/composite), so a plain tsc run does not check it" } : {}),
    });
  }
  const cargo = read("Cargo.toml");
  if (cargo !== null) {
    const target = path.join(os.tmpdir(), `nexus-typecheck-${sha(project).slice(0, 16)}`);
    const manifestPath = [projectRelative, "Cargo.toml"].filter(Boolean).join("/");
    const manifestArg = projectRelative ? ` --manifest-path ${shellPath(manifestPath)}` : "";
    const executable = resolveOnPath("cargo");
    checks.push({
      tool: "cargo",
      probe: "cargo --version",
      command: `CARGO_TARGET_DIR=${shellQuote(target)} cargo check --offline --locked${manifestArg}`,
      configPath: manifestPath,
      ...(projectRelative ? { projectRoot: projectRelative } : {}),
      configSha256: sha(cargo),
      toolSha256: sha256File(executable ?? ""),
      ...(executable ? {} : { missingTool: true }),
    });
  }
  const gomod = read("go.mod");
  if (gomod !== null) {
    const go = resolveOnPath("go");
    checks.push({
      tool: "go",
      probe: `${prefix}go version`,
      // Offline: a module that is not already downloaded is an environment problem, never a fetch.
      command: `${prefix}GOPROXY=off GOFLAGS=-mod=mod go vet ./...`,
      configPath: [projectRelative, "go.mod"].filter(Boolean).join("/"),
      ...(projectRelative ? { projectRoot: projectRelative } : {}),
      configSha256: sha(gomod),
      toolSha256: sha256File(go ?? ""),
      ...(go ? {} : { missingTool: true }),
    });
  }
  for (const python of discoverPythonTypechecks(project, read, sha)) {
    checks.push({
      ...python,
      probe: `${prefix}${python.probe}`,
      command: `${prefix}${python.command}`,
      configPath: [projectRelative, python.configPath].filter(Boolean).join("/"),
      ...(projectRelative ? { projectRoot: projectRelative } : {}),
    });
  }
  return checks;
}

/** Python is checked only when the project configures pyright or mypy; the tool comes from the project's virtualenv or PATH. */
function discoverPythonTypechecks(root: string, read: (rel: string) => string | null, sha: (text: string) => string): DiscoveredTypecheck[] {
  const pyproject = read("pyproject.toml") ?? "";
  const setupCfg = read("setup.cfg") ?? "";
  const candidates: Array<{ tool: "pyright" | "mypy"; configPath: string; text: string }> = [];
  const pyrightJson = read("pyrightconfig.json");
  if (pyrightJson !== null) candidates.push({ tool: "pyright", configPath: "pyrightconfig.json", text: pyrightJson });
  if (/^\[tool\.pyright\]/m.test(pyproject)) candidates.push({ tool: "pyright", configPath: "pyproject.toml", text: pyproject });
  for (const rel of ["mypy.ini", ".mypy.ini"]) {
    const text = read(rel);
    if (text !== null) candidates.push({ tool: "mypy", configPath: rel, text });
  }
  if (/^\[tool\.mypy\]/m.test(pyproject)) candidates.push({ tool: "mypy", configPath: "pyproject.toml", text: pyproject });
  if (/^\[mypy\]/m.test(setupCfg)) candidates.push({ tool: "mypy", configPath: "setup.cfg", text: setupCfg });
  return candidates.map((candidate) => {
    const local = [".venv/bin", "venv/bin"].map((d) => path.join(root, d, candidate.tool)).find((f) => fs.existsSync(f));
    const resolved = local ?? resolveOnPath(candidate.tool);
    const launcher = local ? `./${path.relative(root, local)}` : candidate.tool;
    return {
      tool: candidate.tool,
      probe: `${launcher} --version`,
      command: candidate.tool === "mypy" ? `${launcher} .` : launcher,
      configPath: candidate.configPath,
      configSha256: sha(candidate.text),
      toolSha256: sha256File(resolved ?? ""),
      ...(resolved ? {} : { missingTool: true }),
    };
  });
}

export interface TypecheckDiagnostics {
  errorCount: number;
  /** Files (as printed by the tool) that carry at least one located error. */
  files: string[];
  /** Error codes of diagnostics with no source location (configuration errors). */
  unlocatedCodes: string[];
  first: string[];
  /** Every located error as file (as printed) and the message without its line and column. */
  located: Array<{ file: string; text: string }>;
}

/** tsc `path(line,col): error TSxxxx` and `path:line:col - error TSxxxx`; cargo `error...` followed by `--> path:line:col`. */
/** Terminal escape sequences (CSI, such as colours, and OSC): presentation only, never part of a diagnostic. */
const TYPECHECK_ANSI = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

export function parseTypecheckDiagnostics(output: string): TypecheckDiagnostics {
  const files = new Set<string>();
  const unlocatedCodes: string[] = [];
  const first: string[] = [];
  const located: Array<{ file: string; text: string }> = [];
  let errorCount = 0;
  let cargoError: string | undefined;
  const note = (line: string, file?: string, text?: string) => {
    errorCount++;
    if (file !== undefined) located.push({ file, text: (text ?? line).trim().slice(0, 240) });
    if (first.length < 5) first.push(line.trim().slice(0, 240));
  };
  // A type-checker colours its output when the environment asks for it (FORCE_COLOR, a pretty default): the file, line
  // and column are then wrapped in escape sequences and no pattern below would match, so a failing check would be read
  // as "could not run" (ENVIRONMENT) and stop blocking. Colour carries no meaning here; it is removed first.
  for (const raw of output.replace(TYPECHECK_ANSI, "").split("\n")) {
    const line = raw.replace(/\r$/, "");
    const tsc = line.match(/^(.+?)\((\d+),(\d+)\): error (TS\d+):/) ?? line.match(/^(.+?):(\d+):(\d+) - error (TS\d+):/);
    if (tsc) {
      files.add(tsc[1]);
      note(line, tsc[1], line.slice(line.indexOf(" error ") + 1));
      continue;
    }
    // go: `path.go:12:5: message` (and `vet: path.go:12:5: message`); pyright: `  /abs/f.py:12:5 - error: message`; mypy: `f.py:12: error: message`
    const other = line.match(/^(?:vet: )?(\S.*?\.go):(\d+):(\d+): (.+)$/) ?? line.match(/^\s*(.+?\.pyi?):(\d+):(\d+) - error: (.+)$/) ?? line.match(/^(.+?\.pyi?):(\d+)(?::\d+)?: error: (.+)$/);
    if (other) {
      files.add(other[1]);
      note(line, other[1], other[other.length - 1]);
      continue;
    }
    const bare = line.match(/^error (TS\d+):/);
    if (bare) {
      unlocatedCodes.push(bare[1]);
      note(line);
      continue;
    }
    const header = line.match(/^(error|warning)(?:\[\w+\])?:/);
    if (header) {
      cargoError = header[1] === "error" ? line : undefined;
      continue;
    }
    const arrow = line.match(/^\s*--> (.+?):\d+:\d+/);
    if (arrow && cargoError) {
      files.add(arrow[1]);
      note(cargoError, arrow[1]);
      cargoError = undefined;
    }
  }
  return { errorCount, files: [...files], unlocatedCodes, first, located };
}

/** UNAVAILABLE: the tool is not installed here, so nothing was checked (never a pass). */
export type TypecheckStatus = "PASSED" | "FAILED" | "TIMED_OUT" | "ENVIRONMENT" | "PREEXISTING" | "UNAVAILABLE";

export interface TypecheckRun {
  status: TypecheckStatus;
  exitCode: number | null;
  version?: string;
  output: string;
  errorCount?: number;
  firstDiagnostics?: string[];
  /** Errors not present in the baseline run (only when a baseline was supplied). */
  introducedCount?: number;
  /** Every located error, as `file<NL>message` signatures; what a baseline stores. */
  signatures?: string[];
  /** The run was cancelled: its partial output was not classified against the candidate. */
  cancelled?: boolean;
}

export type TimedExecutor = (command: string, timeoutSecs: number) => Promise<{ success: boolean; output: string; error?: string; timedOut?: boolean; cancelled?: boolean }>;

/** A located error's identity across runs: the file relative to the workspace and the message, never the line (edits move it). */
export function typecheckSignatures(check: Pick<DiscoveredTypecheck, "configPath">, output: string, workspace: string): string[] {
  const root = path.resolve(workspace);
  const bases = [root, path.resolve(root, path.dirname(check.configPath))];
  return parseTypecheckDiagnostics(output).located.map(({ file, text }) => {
    const abs = path.isAbsolute(file) ? file : path.resolve(bases[1], file);
    const rel = path.relative(root, abs);
    // Prefer workspace-relative form; `..hid` is inside (#800), not an escape.
    return `${pathEscapesRoot(abs, root) ? file : rel}\n${text}`;
  });
}

/**
 * Decide what a non-zero check means. It blocks (FAILED) when an error is located in a file the candidate modified, or,
 * given a `baseline` (the signatures present before the change), when any error is new (a caller broken in an untouched
 * file). Errors only in untouched files that the baseline already had are PREEXISTING; output that cannot be attributed
 * is ENVIRONMENT.
 */
export function classifyTypecheck(
  check: Pick<DiscoveredTypecheck, "tool" | "configPath">,
  output: string,
  workspace: string,
  modified: ReadonlySet<string>,
  baseline?: ReadonlySet<string>,
): { status: "FAILED" | "ENVIRONMENT" | "PREEXISTING"; diagnostics: TypecheckDiagnostics; introducedCount?: number; signatures: string[] } {
  const diagnostics = parseTypecheckDiagnostics(output);
  // No located error: configuration (TS5xxx/TS6xxx), missing type packages, dependency resolution, offline or lockfile
  // failures. These say the check could not run here, not that the candidate broke it.
  if (diagnostics.files.length === 0) return { status: "ENVIRONMENT", diagnostics, signatures: [] };
  const signatures = typecheckSignatures(check, output, workspace);
  const introduced = baseline ? signatures.filter((sig) => !baseline.has(sig)).length : undefined;
  const root = path.resolve(workspace);
  const bases = [root, path.resolve(root, path.dirname(check.configPath))];
  const real = (f: string) => {
    try {
      return fs.realpathSync(f);
    } catch {
      return f;
    }
  };
  const touched = new Set<string>();
  for (const m of modified) {
    touched.add(path.resolve(m));
    touched.add(real(m));
  }
  const hit = diagnostics.files.some((f) => bases.some((b) => {
    const abs = path.resolve(b, f);
    return touched.has(abs) || touched.has(real(abs));
  }));
  return { status: hit || (introduced ?? 0) > 0 ? "FAILED" : "PREEXISTING", diagnostics, signatures, ...(introduced !== undefined ? { introducedCount: introduced } : {}) };
}

export async function runTypecheck(
  check: DiscoveredTypecheck,
  execute: TimedExecutor,
  workspace: string,
  modified: ReadonlySet<string>,
  budgetSecs: number,
  baseline?: ReadonlySet<string>,
): Promise<TypecheckRun> {
  const PROBE_SECS = 30;
  let version: string | undefined;
  if (check.missingTool) return { status: "UNAVAILABLE", exitCode: null, output: `${check.tool} is not installed here` };
  try {
    const probe = parseExecution(await execute(check.probe, Math.min(PROBE_SECS, budgetSecs)));
    if (!probe.succeeded) return { status: probe.exitCode === 126 || probe.exitCode === 127 ? "UNAVAILABLE" : "ENVIRONMENT", exitCode: probe.exitCode ?? null, output: probe.rawOutput };
    const line = probe.rawOutput.split("\n")[0]?.trim() ?? "";
    if (/\d+\.\d+/.test(line)) version = line.slice(0, 100);
  } catch (error: any) {
    return { status: "ENVIRONMENT", exitCode: null, output: String(error?.message ?? error) };
  }
  let run: ReturnType<typeof parseExecution>;
  try {
    run = parseExecution(await execute(check.command, budgetSecs));
  } catch (error: any) {
    return { status: "ENVIRONMENT", exitCode: null, version, output: String(error?.message ?? error) };
  }
  const base = { exitCode: run.exitCode ?? null, version, output: run.rawOutput };
  if (run.timedOut) return { ...base, status: "TIMED_OUT" };
  // An interrupted run's partial output says nothing about the candidate: stop before diagnostics or baseline capture.
  if (run.cancelled) return { ...base, status: "ENVIRONMENT", cancelled: true };
  if (run.evidenceMissing) return { ...base, status: "ENVIRONMENT" };
  if (run.succeeded) return { ...base, status: "PASSED" };
  if (run.exitCode === undefined || run.exitCode === null || run.exitCode === 126 || run.exitCode === 127) return { ...base, status: "ENVIRONMENT" };
  const { status, diagnostics, introducedCount, signatures } = classifyTypecheck(check, run.rawOutput, workspace, modified, baseline);
  return {
    ...base,
    status,
    errorCount: diagnostics.errorCount,
    firstDiagnostics: diagnostics.first,
    signatures,
    ...(introducedCount !== undefined ? { introducedCount } : {}),
  };
}

export interface VerifierDescription {
  command: string;
  evidence: string;
  script?: string;
  digest: string;
}

/**
 * Resolves the verifier command, its justifying evidence, and its script body (e.g. from
 * package.json scripts.test or Makefile test: recipe), plus a digest for approval caching.
 */
export function describeVerifier(workspace: string, commandOverride?: string): VerifierDescription | null {
  const root = path.resolve(workspace);
  const has = (p: string) => fs.existsSync(path.join(root, p));
  let command = commandOverride?.trim();
  let evidence = "configured";
  let script: string | undefined;

  if (!command) {
    const discovered = discoverVerifier(workspace);
    if (!discovered) return null;
    command = discovered.command;
    evidence = discovered.evidence;
  }

  // Look up script body based on command and workspace files
  if (command === "npm test" || command.startsWith("npm test") || command.startsWith("npm --prefix")) {
    let pkgRel = "package.json";
    if (command.includes("--prefix")) {
      const match = command.match(/--prefix\s+([^\s]+)/);
      if (match) pkgRel = path.join(match[1], "package.json");
    }
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, pkgRel), "utf-8"));
      script = pkg?.scripts?.test;
      if (evidence === "configured") evidence = `${pkgRel}:scripts.test`;
    } catch {}
  } else if (command === "make test" || command.startsWith("make test")) {
    try {
      const content = fs.readFileSync(path.join(root, "Makefile"), "utf-8");
      const match = content.match(/^test:[^\n]*\n((?:\t[^\n]*\n?)+)/m);
      if (match) {
        script = match[1].trim();
        if (evidence === "configured") evidence = "Makefile:test";
      }
    } catch {}
  } else if (command === "cargo test" || command.startsWith("cargo test")) {
    try {
      let cargoRel = "Cargo.toml";
      if (command.includes("--manifest-path")) {
        const match = command.match(/--manifest-path\s+([^\s]+)/);
        if (match) cargoRel = match[1];
      }
      if (fs.existsSync(path.join(root, cargoRel))) {
        script = fs.readFileSync(path.join(root, cargoRel), "utf-8");
        if (evidence === "configured") evidence = cargoRel;
      }
    } catch {}
  } else if (/^(?:pytest(?:\s|$)|python\d?(?:\.\d+)?\s+-m\s+pytest(?:\s|$))/.test(command)) {
    const p = selectPytestConfig(root);
    if (p === null) return null;
    if (p) {
      try {
        script = fs.readFileSync(path.join(root, p), "utf-8");
        if (evidence === "configured") evidence = p;
      } catch {}
    }
  }

  if (script === undefined) {
    // If command runs a local script file (e.g. node script.js or ./test.sh), try reading it
    const parts = command.split(/\s+/);
    for (const part of parts.slice(1)) {
      if (!part.startsWith("-") && has(part)) {
        try {
          const stat = fs.statSync(path.join(root, part));
          if (stat.isFile() && stat.size < 50_000) {
            script = fs.readFileSync(path.join(root, part), "utf-8");
            break;
          }
        } catch {}
      }
    }
    if (script === undefined) script = command;
  }

  const digest = createHash("sha256").update(`${command}\n${script}`).digest("hex");
  return {
    command,
    evidence,
    script,
    digest,
  };
}

export interface VerifierShellResult {
  success: boolean;
  timedOut: boolean;
  /** The command's exit status; null when it was killed by a signal or never started. */
  exitCode: number | null;
  output: string;
  /** The output exceeded the capture limit: `output` holds the last bytes only. */
  truncated: boolean;
}

const VERIFIER_OUTPUT_TAIL_BYTES = 4 * 1024 * 1024;
const VERIFIER_PASSTHROUGH_DEFAULT = [
  "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "GOPATH", "GOCACHE", "GOFLAGS", "GOROOT", "GOMODCACHE",
  "NODE_OPTIONS", "NVM_DIR", "VOLTA_HOME", "PYENV_ROOT", "VIRTUAL_ENV", "PYTHONPATH", "JAVA_HOME", "CI",
  "XDG_CACHE_HOME", "LD_LIBRARY_PATH", "UV_*", "GRADLE_*", "MAVEN_*", "DOTNET_*",
];
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
const TOOLCHAIN_HINT_NAME = /^(NEXUS_|ANSIBLE_|PIP_|NPM_|CONDA_|RUBY|GEM_|BUNDLE_|PYTHON|CARGO_|RUST|GO[A-Z]|JAVA|NODE_|PNPM_|YARN_)/;

function passthroughMatches(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern));
}

/**
 * The environment of a verifier child: the MCP allowlist, a default toolchain list (never a name that looks like a
 * secret), and the names the operator opted in with NEXUS_VERIFIER_ENV_PASSTHROUGH (comma-separated, a trailing `*`
 * is a prefix). That setting is read as an operator setting, never from a project .env; a NEXUS_* variable passes only
 * when the operator names it there. Only inherited environment variables are scrubbed: files under HOME (config.env,
 * .ssh, .aws, .npmrc, .netrc, .cargo/credentials.toml) stay readable to the verifier.
 */
export function buildVerifierEnvironment(): Record<string, string> {
  const env = buildMcpEnvironment();
  const optIn = (operatorSetting("NEXUS_VERIFIER_ENV_PASSTHROUGH") ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || name in env) continue;
    if (passthroughMatches(name, optIn) || (passthroughMatches(name, VERIFIER_PASSTHROUGH_DEFAULT) && !SECRET_NAME.test(name))) {
      env[name] = value;
    }
  }
  return env;
}

/** Names (never values) of toolchain-looking variables the parent has but the verifier did not receive. */
export function withheldToolchainNames(env: Record<string, string> = buildVerifierEnvironment()): string[] {
  return Object.keys(process.env)
    .filter((name) => !(name in env) && TOOLCHAIN_HINT_NAME.test(name) && !SECRET_NAME.test(name))
    .sort()
    .slice(0, 12);
}

export function environmentHint(): string {
  const withheld = withheldToolchainNames();
  return "environment: command not found. The verifier runs with a scrubbed environment (inherited variables only); " +
    "add names to NEXUS_VERIFIER_ENV_PASSTHROUGH (comma-separated, trailing * for a prefix)." +
    (withheld.length ? ` Set here but not passed: ${withheld.join(", ")}.` : "");
}

/** Run an approved verifier line with operation cancellation and bounded evidence capture. */
export function runCancellableVerifierShell(
  command: string,
  options: Parameters<typeof runProbeProcess>[2] & { env: NodeJS.ProcessEnv },
) {
  return runProbeProcess("bash", ["-c", command], options);
}

/**
 * Run an already approved verifier command line outside the tool runner. The line is one `bash -c` argument, so it is
 * the only thing that executes. The child gets the verifier environment (see buildVerifierEnvironment), no stdin, and
 * a hard deadline. The supervisor starts bash in a new process group and kills that group at the deadline, so
 * background children cannot outlive the verifier. Output goes to a file and the LAST bytes are kept.
 */
export function runVerifierShell(command: string, cwd: string, timeoutMs: number, seccompFd?: number): VerifierShellResult {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_VERIFIER_MS) {
    throw new RangeError(`Verifier timeout must be an integer from 1 to ${MAX_VERIFIER_MS} ms`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-verifier-"));
  const file = path.join(dir, "out");
  const fd = fs.openSync(file, "w+");
  try {
    // Keep the detached leader alive while reporting bash's exit. The
    // supervisor can then signal that group without racing reuse of its ID.
    const leader = `
      const { spawn } = require("node:child_process");
      const command = process.argv[1];
      const stdio = process.argv[2] === "1" ? ["inherit", "inherit", "inherit", 3] : "inherit";
      let interrupted = false;
      // The verifier's parent is this leader, not nexus. An interrupt of the
      // parent has to reach the supervisor, which forwards it to nexus.
      process.once("SIGINT", () => {
        interrupted = true;
        try { process.kill(process.ppid, "SIGINT"); } catch {}
        try { process.send(130); } catch {}
      });
      process.on("disconnect", () => {
        try { process.kill(-process.pid, "SIGKILL"); } catch { process.exit(1); }
      });
      const shell = spawn("bash", ["-c", command], { stdio });
      shell.once("error", () => { if (!interrupted) process.send(127); });
      shell.once("exit", (code, signal) => {
        if (interrupted) return;
        process.send(code ?? (signal ? 128 : 1));
      });
    `;
    const supervisor = `
      const { spawn } = require("node:child_process");
      const stdio = ["inherit", "inherit", "inherit", process.argv[4] === "1" ? 3 : "ignore", "ipc"];
      const child = spawn(process.execPath, ["-e", ${JSON.stringify(leader)}, "--", process.argv[1], process.argv[4]], {
        cwd: process.argv[2], detached: true, stdio,
      });
      let settled = false;
      const finish = (code, timedOut) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        process.exitCode = code;
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          try { process.kill(-child.pid, "SIGKILL"); }
          catch { child.kill("SIGKILL"); }
        }
        // Descriptor 4 belongs exclusively to the supervisor. Neither the
        // command output nor its exit code can manufacture this decision.
        if (timedOut) require("node:fs").writeSync(4, "T");
      };
      const timer = setTimeout(() => finish(137, true), Number(process.argv[3]));
      process.once("SIGINT", () => {
        finish(130, false);
        try { process.kill(process.ppid, "SIGINT"); } catch {}
      });
      child.once("message", code => finish(code, false));
      child.once("error", () => finish(127, false));
      child.once("close", () => finish(1, false));
    `;
    const ran = spawnSync(
      process.execPath,
      ["-e", supervisor, "--", command, cwd, String(timeoutMs), seccompFd === undefined ? "0" : "1"],
      {
        cwd, env: buildVerifierEnvironment(), stdio: ["ignore", fd, fd, seccompFd ?? "ignore", "pipe"],
        timeout: timeoutMs + VERIFIER_CLEANUP_MS, killSignal: "SIGKILL",
      },
    );
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, VERIFIER_OUTPUT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const truncated = size > length;
    const timedOut =
      (ran.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ||
      ran.output?.[4]?.toString() === "T";
    const spawnFailure = ran.error && !timedOut ? `${ran.error.message}\n` : "";
    const exitCode = ran.error ? null : ran.status;
    return {
      success: !ran.error && ran.status === 0,
      timedOut,
      exitCode,
      truncated,
      output: `${spawnFailure}${truncated ? `[output truncated: last ${length} of ${size} bytes]\n` : ""}${buffer.toString("utf-8")}`,
    };
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Execute automated test suite with diagnostic error parsing (Candidate #47)
 */
export function runTestSuite(workspace: string, filterPattern?: string): TestRunResult {
  const root = path.resolve(workspace);
  const discovered = discoverVerifier(root, filterPattern);
  if (!discovered) {
    return summarizeTestRun("none", false, "no verifier: no verification command is configured or discovered in this workspace.");
  }
  const command = discovered.command;

  const ran = runVerifierShell(command, root, verifierTimeoutSecs() * 1000);
  const rawOutput = ran.exitCode === 127 ? `${ran.output}\n${environmentHint()}` : ran.output;
  const summary = summarizeTestRun(command, ran.success && !ran.timedOut, rawOutput);
  return {
    ...summary,
    ...(typeof ran.exitCode === "number" ? { exitCode: ran.exitCode } : {}),
    ...(ran.timedOut ? { timedOut: true } : {}),
    // No exit status and no deadline: the shell never produced an outcome (spawn failure), not a product failure.
    ...(ran.exitCode === null && !ran.timedOut ? { executorFailed: true } : {}),
  };
}

export interface ParsedExecution {
  succeeded: boolean;
  timedOut: boolean;
  /** The run was cancelled; carried separately from timedOut and never a success. */
  cancelled?: boolean;
  /** The executor returned no usable execution evidence (malformed output, or an exit-less result that was neither a timeout nor a cancellation). */
  evidenceMissing?: boolean;
  /** Present when the executor hashed the whole output itself; `complete` is false when it could not read all of it. */
  streams?: OutputStreams;
  /** Undefined when the runner returned no execution envelope (the command's exit status is then unknown). */
  exitCode?: number | null;
  rawOutput: string;
}

/** Digest of both output streams as the process wrote them, whatever was cut for display. */
export interface OutputStreams { sha256: string; complete: boolean }

function outputStreams(streams: unknown): OutputStreams | undefined {
  if (typeof streams !== "object" || streams === null) return undefined;
  const parts = ["stdout", "stderr"].map((name) => (streams as Record<string, { sha256?: unknown; end?: unknown; capture_truncated?: unknown } | undefined>)[name]);
  if (!parts.every((part) => typeof part?.sha256 === "string")) return undefined;
  return {
    sha256: createHash("sha256").update(JSON.stringify(parts.map((part) => part?.sha256))).digest("hex"),
    complete: parts.every((part) => part?.end === "eof" && part.capture_truncated === false),
  };
}

/**
 * Unwrap the runner's envelope; a killed or timed-out command has `exit_code: null`. A timeout or cancellation reported
 * by either layer (the transport result or the envelope) is kept: a zero exit in the other layer cannot turn it into success.
 */
export function parseExecution(result: { success: boolean; output: string; error?: string; timedOut?: boolean; cancelled?: boolean }): ParsedExecution {
  let succeeded = false;
  let timedOut = result.timedOut === true;
  let cancelled = result.cancelled === true;
  let evidenceMissing = false;
  let streams: OutputStreams | undefined;
  let exitCode: number | null | undefined;
  let rawOutput = [result.output, result.error].filter(Boolean).join("\n");
  if (result.success) {
    evidenceMissing = true;
    try {
      const execution = JSON.parse(result.output);
      if (execution && typeof execution === "object" && ("exit_code" in execution || "timed_out" in execution || "cancelled" in execution)) {
        // Interruption signals are kept whatever else the envelope says. A flag that is present but not a boolean, or an
        // exit that is not an integer (or null), is malformed evidence: it can never be success.
        const flagValid = (v: unknown) => v === undefined || typeof v === "boolean";
        const exitValid = execution.exit_code === null || Number.isSafeInteger(execution.exit_code);
        const valid = flagValid(execution.timed_out) && flagValid(execution.cancelled) && exitValid;
        timedOut = timedOut || execution.timed_out === true;
        cancelled = cancelled || execution.cancelled === true;
        exitCode = Number.isSafeInteger(execution.exit_code) ? execution.exit_code : execution.exit_code === null || timedOut || cancelled ? null : undefined;
        succeeded = valid && exitCode === 0 && !timedOut && !cancelled;
        evidenceMissing = !timedOut && !cancelled && (!valid || exitCode === null || exitCode === undefined);
        rawOutput = [execution.stdout, execution.stderr, result.error].filter(Boolean).join("\n");
        streams = outputStreams(execution.streams);
      }
    } catch {
      // Unknown executor output is not proof that the command exited successfully.
    }
  }
  return {
    succeeded, timedOut, exitCode, rawOutput,
    ...(cancelled ? { cancelled } : {}),
    ...(evidenceMissing ? { evidenceMissing } : {}),
    ...(streams ? { streams } : {}),
  };
}

/** Execute test discovery or an explicit verifier through the caller's mutation boundary. */
export async function runTestSuiteWithExecutor(
  workspace: string,
  execute: TestCommandExecutor,
  commandOverride?: string,
): Promise<TestRunResult> {
  const command = commandOverride?.trim() || discoverVerifier(workspace)?.command || "none";
  if (command === "none") return summarizeTestRun("none", false, "no verifier: no verification command is configured or discovered in this workspace.");
  try {
    const result = await execute(command);
    const { succeeded: commandSucceeded, timedOut, cancelled, evidenceMissing, streams, exitCode: parsedExit, rawOutput } = parseExecution(result);
    // A cancelled run's exit status describes the interrupted process, not the candidate: it is not carried.
    const exitCode = typeof parsedExit === "number" && !cancelled ? parsedExit : undefined;
    const summary = summarizeTestRun(command, commandSucceeded, rawOutput);
    const withExit = {
      ...summary,
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(!result.success || (evidenceMissing && !timedOut) || cancelled ? { executorFailed: true } : {}),
      ...(cancelled ? { cancelled: true } : {}),
      ...(evidenceMissing ? { evidenceMissing: true } : {}),
      ...(streams ? { streams } : {}),
    };
    return timedOut ? { ...withExit, success: false, timedOut: true } : withExit;
  } catch (error: any) {
    return { ...summarizeTestRun(command, false, error?.message || "Verification command execution failed."), executorFailed: true };
  }
}

function summarizeTestRun(command: string, success: boolean, rawOutput: string): TestRunResult {
  // Extract failing test line summaries
  const failures: string[] = [];
  const lines = rawOutput.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (
      trimmed.startsWith("FAIL") ||
      trimmed.startsWith("✖") ||
      (trimmed.includes("FAILED") && !trimmed.includes("0 failed")) ||
      trimmed.startsWith("test result: FAILED")
    ) {
      failures.push(trimmed);
    }
  }

  // Extract compiler/type diagnostics
  const diagnostics = extractCompilerDiagnostics(rawOutput);

  return {
    command,
    success,
    rawOutput,
    failures,
    diagnostics,
  };
}

// Parse only direct runner arguments we can attribute to a file. Unknown flags
// and shell expressions must never become evidence of a full run. A `*` or `?`
// path is a filtered selection of the files it names, not every test in the tree.
type TestSelection = { files: string[]; filtered: boolean; runner: "node" | "pytest" };
/** One path segment of a `*` / `?` glob. `*` does not cross `/`. No RegExp is built from the pattern. */
function segmentGlobMatches(filename: string, pattern: string): boolean {
  let fi = 0;
  let pi = 0;
  let starFi = -1;
  let starPi = -1;
  while (fi < filename.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === filename[fi])) {
      fi++;
      pi++;
      continue;
    }
    if (pi < pattern.length && pattern[pi] === "*") {
      starPi = pi++;
      starFi = fi;
      continue;
    }
    if (starPi !== -1) {
      pi = starPi + 1;
      fi = ++starFi;
      continue;
    }
    return false;
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

function pathGlobMatches(pattern: string, file: string, allowDirPrefix = false): boolean {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/^\.\//, "");
  const left = normalize(pattern).replace(/\/+$/, "");
  const right = normalize(file);
  if (!left || !right || left.length > 256 || right.length > 512 || left.includes("..")) return false;
  if (allowDirPrefix && !/[?*]/.test(left) && right.startsWith(`${left}/`)) return true;
  const pat = left.split("/");
  const parts = right.split("/");
  if (pat.length !== parts.length) return false;
  return pat.every((segment, index) => segmentGlobMatches(parts[index], segment));
}
function selectedTests(command: string): TestSelection | undefined {
  const node = /(?:^|[\s/])node(?:\.exe)?\s+(.*?)--test(?=\s|$)/.exec(command);
  const pytest = /(?:^|[\s/])pytest(?=\s|$)/.exec(command);
  const match = node ?? pytest;
  if (!match) return undefined;
  const runner = node ? "node" : "pytest";
  const files: string[] = [];
  const args = command.slice(match.index + match[0].length).trim().split(/\s+/).filter(Boolean);
  let filtered = false;
  const unknown: TestSelection = { runner, filtered: true, files: [] };
  if (/[;&|`$]/.test(command)) return unknown;
  if (node && !/^(?:--(?:import|require|test-reporter)(?:=|\s+)\S+\s+)*$/.test(node[1])) return unknown;
  for (let i = 0; i < args.length; i++) {
    const token = args[i].replace(/^(['"])(.*)\1$/, "$2");
    if (node && /^--(?:test-reporter|test-concurrency|test-timeout|import|require|test-name-pattern|test-skip-pattern)(?:=|$)/.test(token)) {
      if (/^--test-(?:name|skip)-pattern/.test(token)) filtered = true;
      if (!token.includes("=") && !args[++i]) return unknown;
      continue;
    }
    if (node && token === "--experimental-test-coverage") continue;
    if (!node && /^-(?:q+|v+|s|x)$/.test(token)) continue;
    if (token.startsWith("-") || !/^[\w./?*\-]+$/.test(token)) return unknown;
    files.push(token);
  }
  // A name-only reporter does not identify which of several files supplied a match.
  if (filtered && (files.length !== 1 || /[?*]/.test(files[0]))) return unknown;
  return { runner, files, filtered: files.length > 0 };
}

// A file with no matching cases can itself contribute a pass to Node's
// summary. Exclude these wrappers from the count and from file attribution.
function nodeFileWrappers(output: string): string[] {
  const wrappers: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^(?:✔\s+|ok \d+ - )(\S+\.[cm]?[jt]sx?)(?: \([\d.]+ms\))?$/.exec(line);
    if (match) wrappers.push(match[1]);
  }
  return wrappers;
}

/**
 * Whether a verifier command runs only part of the suite: a name filter (`-t`, `-k`, `--test-name-pattern`, `--grep`,
 * `-run`, `FILTER=`), a pytest node id (`file.py::test`), or a positional test name for `cargo test`. A filtered run
 * can show that a test passes, not that nothing else broke.
 */
export function isFilteredVerifierCommand(command: string): boolean {
  if (!command) return false;
  if (selectedTests(command)?.filtered) return true;
  if (/(?:^|\s)(?:-t|-k|--grep|-g)(?:\s|=)\S/.test(command)) return true;
  if (/(?:^|\s)(?:--test-name-pattern|--testNamePattern|-run|--run)(?:\s|=)\S/.test(command)) return true;
  if (/(?:^|\s)FILTER=\S/.test(command)) return true;
  if (/\S\.py::\S/.test(command)) return true;
  if (/(?:^|\s)--(?:$|\s+[^-]\S*)/.test(command)) return true;
  const cargo = command.match(/\bcargo\s+test\b(.*)$/);
  if (cargo) {
    if (/(?:^|\s)(?:--(?:tests?|bins?|examples?|bench(?:es)?|lib|doc|exclude|package|ignored|skip|exact)(?:=|\s|$)|-p)/.test(cargo[1])) return true;
    const tokens = cargo[1].trim().split(/\s+/).filter(Boolean);
    const takesValue = new Set(["--manifest-path", "--features", "-F", "--target", "--profile", "-j", "--jobs", "--target-dir", "--color", "--message-format"]);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === "--") return tokens.slice(i + 1).some((t) => !t.startsWith("-"));
      if (takesValue.has(token)) {
        i++;
        continue;
      }
      if (token.startsWith("-") || /[;&|]/.test(token)) {
        if (/[;&|]/.test(token)) break;
        continue;
      }
      return true;
    }
  }
  return false;
}

/**
 * Whether a test run's output shows that at least one test executed. Runners that report counts are read (node:test,
 * cargo, pytest, unittest, jest/vitest, mocha, go); output with no recognisable report — including no output — is not evidence.
 * Skipped tests are subtracted; a run where all tests were skipped returns false.
 */
export function hasExecutedTests(rawOutput: string): boolean {
  if (!rawOutput) return false;

  // 1. node:test
  const nodeTests = [...rawOutput.matchAll(/ℹ\s+tests\s+(\d+)/g)];
  if (nodeTests.length) {
    const totalTests = nodeTests.reduce((sum, m) => sum + Number(m[1]), 0);
    const pass = [...rawOutput.matchAll(/ℹ\s+pass\s+(\d+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    const fail = [...rawOutput.matchAll(/ℹ\s+fail\s+(\d+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    const hasPassOrFail = /ℹ\s+(?:pass|fail)\s+\d+/.test(rawOutput);
    if (hasPassOrFail && pass + fail > nodeFileWrappers(rawOutput).length) return true;
    const skipped = [...rawOutput.matchAll(/ℹ\s+skipped\s+(\d+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    const todo = [...rawOutput.matchAll(/ℹ\s+todo\s+(\d+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    if (!hasPassOrFail && totalTests - skipped - todo > 0) return true;
  }

  // Node 20's default node:test reporter uses TAP summary lines; Node 22+ may emit the spec summary above.
  const nodeTap = rawOutput.matchAll(
    /(?:^|\n)# tests (\d+)\r?\n# suites \d+\r?\n# pass (\d+)\r?\n# fail (\d+)\r?\n# cancelled (\d+)\r?\n# skipped (\d+)\r?\n# todo (\d+)(?:\r?\n# duration_ms [\d.]+)?(?=\r?\n|$)/g
  );
  let start = 0;
  for (const summary of nodeTap) {
    const report = rawOutput.slice(start, summary.index);
    if (Number(summary[2]) + Number(summary[3]) > nodeFileWrappers(report).length) return true;
    start = summary.index + summary[0].length;
  }

  // 2. Cargo (Rust)
  const cargo = [...rawOutput.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)];
  if (cargo.some((m) => Number(m[1]) + Number(m[2]) > 0)) return true;

  // 3. Jest
  const jest = rawOutput.match(/Tests:\s+(?:(\d+)\s+failed,?\s*)?(?:(\d+)\s+passed,?\s*)?(?:(\d+)\s+skipped,?\s*)?(\d+)\s+total/);
  if (jest) {
    const failed = Number(jest[1] || 0);
    const passed = Number(jest[2] || 0);
    if (passed + failed > 0) return true;
  }

  // 4. Vitest
  const vitestPassed = rawOutput.match(/\bTests\s+.*?(\d+)\s+passed/);
  const vitestFailed = rawOutput.match(/\bTests\s+.*?(\d+)\s+failed/);
  if (vitestPassed || vitestFailed) {
    const passed = Number(vitestPassed ? vitestPassed[1] : 0);
    const failed = Number(vitestFailed ? vitestFailed[1] : 0);
    if (passed + failed > 0) return true;
  }

  // 5. Pytest. Quiet and decorated reporters share the same counts and
  // elapsed time. Match the complete line so prose cannot supply a pass.
  const pytest = /^(?:=+ )?(\d+ (?:passed|failed|skipped|deselected|xfailed|xpassed|warnings?|errors?)(?:, \d+ (?:passed|failed|skipped|deselected|xfailed|xpassed|warnings?|errors?))*) in \d+(?:\.\d+)?s(?: \([\d:]+\))?(?: =+)?$/gm;
  for (const summary of rawOutput.matchAll(pytest)) {
    if (/\b[1-9]\d* (?:passed|failed)\b/.test(summary[1])) return true;
  }

  // 6. Pair each unittest run with its own outcome, including any skipped
  // count. A trailing "Ran" line alone does not establish execution.
  const unittest = /^Ran (\d+) tests? in [\d.]+s\r?\n(?:\r?\n)*(?:OK|FAILED)(?: \(([^)\r\n]*)\))?$/gm;
  for (const run of rawOutput.matchAll(unittest)) {
    const skipped = Number(run[2]?.match(/\bskipped=(\d+)/)?.[1] ?? 0);
    if (Number(run[1]) > skipped) return true;
  }

  // 7. Mocha
  const mochaPass = rawOutput.match(/^\s*(\d+)\s+passing\b/m);
  const mochaFail = rawOutput.match(/^\s*(\d+)\s+failing\b/m);
  if (mochaPass || mochaFail) {
    const passed = Number(mochaPass ? mochaPass[1] : 0);
    const failed = Number(mochaFail ? mochaFail[1] : 0);
    return passed + failed > 0;
  }

  // 8. Go test: anchored regex ^ok\s+\S+\s+(\d+\.\d+s|\(cached\))
  const goOkLines = [...rawOutput.matchAll(/^ok\s+\S+\s+(\d+\.\d+s|\(cached\))/gm)];
  if (goOkLines.some((m) => !m.input.slice(m.index).split("\n")[0].includes("[no tests to run]"))) return true;
  if (/^--- (?:PASS|FAIL): /m.test(rawOutput)) return true;

  return false;
}

const TEST_PATH = /(?:^|[\\/])(?:tests?|__tests__|spec)[\\/]|(?:^|[\\/])test_[^\\/]+\.py$|[._-](?:test|spec)\.[A-Za-z0-9]+$|_test\.(?:go|rs|py)$/i;

/** True when a workspace-relative path is a test file by the same rule the tester uses. */
export function isTestPath(relativePath: string): boolean {
  return TEST_PATH.test(relativePath);
}
export const SKIP_DIRS = new Set(["node_modules", ".git", "target", "dist", "build", "vendor", ".venv", "venv", "__pycache__", ".nexus"]);
export const MAX_TEST_FILES = 2000;
const MAX_TEST_DISCOVERY_PROBE_DEPTH = 128;
const MAX_TEST_DISCOVERY_ENTRIES = 100_000;
export const MAX_TEST_BYTES = 256 * 1024;

export interface WorkspaceTestDiscovery {
  files: string[];
  complete: boolean;
}

/**
 * Discover workspace test files. A bounded or unreadable traversal is explicitly
 * incomplete so security-sensitive callers can refuse to treat a subset as the
 * complete test oracle set.
 */
export function discoverWorkspaceTestFiles(root: string, limit: number = MAX_TEST_FILES): WorkspaceTestDiscovery {
  const workspace = path.resolve(root);
  const found: string[] = [];
  let complete = true;
  let stopped = false;
  let visitedEntries = 0;
  // A directory symlink is followed like any other directory, but not twice: a link cycle must not walk forever and a
  // second link to the same directory cannot expose a test file the first visit missed.
  const visitedRealDirectories = new Set<string>();
  const walk = (dir: string, depth: number, probeOnly = depth > 6) => {
    if (stopped) return;
    let realDirectory: string;
    try {
      realDirectory = fs.realpathSync(dir);
    } catch {
      complete = false;
      stopped = true;
      return;
    }
    if (visitedRealDirectories.has(realDirectory)) return;
    visitedRealDirectories.add(realDirectory);
    if (depth > MAX_TEST_DISCOVERY_PROBE_DEPTH) {
      complete = false;
      stopped = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      stopped = true;
      return;
    }
    for (const entry of entries) {
      if (++visitedEntries > MAX_TEST_DISCOVERY_ENTRIES) {
        complete = false;
        stopped = true;
        return;
      }
      const full = path.join(dir, entry.name);
      if ((entry.isDirectory() || entry.isSymbolicLink()) && SKIP_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) {
        // A symlink to a non-test file is not a test file. A symlink to a directory is walked below, with a realpath
        // cycle guard, so an ordinary `documentation -> docs` link does not cost a whole repo its complete discovery.
        // Only a link to a test file, a link that escapes the workspace, or an unreadable target fails closed: those
        // are the cases where a test could hide where the walk will not look.
        try {
          const target = fs.realpathSync(full);
          const relativeTarget = path.relative(workspace, target);
          const escapesWorkspace = relativeTarget === ".." || relativeTarget.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTarget);
          const testLink = TEST_PATH.test(path.relative(workspace, full)) || TEST_PATH.test(relativeTarget);
          if (escapesWorkspace || testLink) {
            complete = false;
            stopped = true;
            return;
          }
          const targetStat = fs.statSync(full);
          if (targetStat.isDirectory()) walk(full, depth + 1, probeOnly || depth >= 6);
        } catch {
          complete = false;
          stopped = true;
          return;
        }
        continue;
      }
      if (entry.isDirectory()) {
        walk(full, depth + 1, probeOnly || depth >= 6);
      } else if (TEST_PATH.test(path.relative(workspace, full))) {
        if (probeOnly) {
          complete = false;
          stopped = true;
          return;
        }
        if (found.length >= limit) {
          complete = false;
          stopped = true;
          return;
        }
        found.push(full);
      }
      if (stopped) return;
    }
  };
  walk(workspace, 0);
  return { files: found, complete };
}

/** Compatibility helper for non-security-sensitive callers that need a bounded list. */
export function workspaceTestFiles(root: string): string[] {
  return discoverWorkspaceTestFiles(root).files;
}

function isSafeWorkspaceFile(root: string, relative: string): boolean {
  try {
    const rootReal = fs.realpathSync(root);
    let cursor = path.resolve(root, relative);
    const lexical = path.relative(path.resolve(root), cursor);
    if (!lexical || lexical === ".." || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) return false;
    const components = path.relative(root, cursor).split(path.sep);
    cursor = path.resolve(root);
    for (const component of components) {
      cursor = path.join(cursor, component);
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) return false;
      const real = fs.realpathSync(cursor);
      const fromRoot = path.relative(rootReal, real);
      if (fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) return false;
    }
    return fs.lstatSync(cursor).isFile();
  } catch {
    return false;
  }
}

/**
 * unittest `-p` filename glob (`*`, `?`, literals only) matched without RegExp construction.
 * Rejects patterns that are not a simple glob so command-line text cannot inject regex metacharacters.
 */
function matchUnittestFilenameGlob(filename: string, pattern: string): boolean {
  if (!pattern || pattern.length > 256) return false;
  for (const character of pattern) {
    // Allow letters, digits, common filename punctuation, and the two glob wildcards only.
    if (!/[A-Za-z0-9._+\-@%]/.test(character) && character !== "*" && character !== "?") return false;
  }
  let fi = 0;
  let pi = 0;
  let starFi = -1;
  let starPi = -1;
  while (fi < filename.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === filename[fi])) {
      fi++;
      pi++;
      continue;
    }
    if (pi < pattern.length && pattern[pi] === "*") {
      starPi = pi++;
      starFi = fi;
      continue;
    }
    if (starPi !== -1) {
      pi = starPi + 1;
      fi = ++starFi;
      continue;
    }
    return false;
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

/**
 * Whether a Python file is reachable by the standard library unittest discovery
 * command that selected the verifier. unittest only descends into package
 * directories; the workspace snapshot is recursive and therefore also contains
 * Python test files discovery will skip.
 *
 * Returns null when the verifier is not unittest discovery, allowing other
 * verifier families to apply their own execution rules.
 */
function isPythonUnittestDiscoveryCandidate(root: string, testFile: string, command: string): boolean | null {
  const match = command.match(/\bpython(?:\d+(?:\.\d+)?)?\s+-m\s+unittest\s+discover\b([\s\S]*)$/);
  if (!match) return null;

  const args = match[1].match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
  let startDirectory = ".";
  let pattern = "test*.py";
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (token === "-s" || token === "--start-directory") {
      const value = args[++index];
      if (!value) return false;
      startDirectory = value.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_whole, doubleQuoted, singleQuoted) => doubleQuoted ?? singleQuoted);
    } else if (token.startsWith("--start-directory=")) {
      startDirectory = token.slice("--start-directory=".length);
    } else if (token === "-p" || token === "--pattern") {
      const value = args[++index];
      if (!value) return false;
      pattern = value.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_whole, doubleQuoted, singleQuoted) => doubleQuoted ?? singleQuoted);
    } else if (token.startsWith("--pattern=")) {
      pattern = token.slice("--pattern=".length);
    }
  }

  // Match unittest's simple filename glob without building a RegExp from the command line (CodeQL js/regex-injection).
  const rootAbsolute = path.resolve(root);
  const startAbsolute = path.resolve(rootAbsolute, startDirectory);
  const startRelative = path.relative(rootAbsolute, startAbsolute);
  if (startRelative === ".." || startRelative.startsWith(`..${path.sep}`) || path.isAbsolute(startRelative)) return false;
  if (startRelative && !isSafeWorkspaceDirectory(rootAbsolute, startRelative)) return false;

  const testAbsolute = path.resolve(rootAbsolute, testFile);
  const relativeToStart = path.relative(startAbsolute, testAbsolute);
  if (!relativeToStart || relativeToStart === ".." || relativeToStart.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToStart)) return false;
  const components = relativeToStart.split(path.sep);
  if (!matchUnittestFilenameGlob(components.at(-1) ?? "", pattern) || !isSafeWorkspaceFile(rootAbsolute, testFile)) return false;

  // `start_dir` itself does not need to be a package. Every nested directory
  // unittest enters must contain a real, non-symlink __init__.py.
  let cursor = startAbsolute;
  for (const directory of components.slice(0, -1)) {
    cursor = path.join(cursor, directory);
    const relativeDirectory = path.relative(rootAbsolute, cursor);
    if (!isSafeWorkspaceDirectory(rootAbsolute, relativeDirectory)) return false;
    if (!isSafeWorkspaceFile(rootAbsolute, path.join(relativeDirectory, "__init__.py"))) return false;
  }
  return true;
}

/**
 * Determine whether an unfiltered Python verifier could import this baseline test.
 * Only standard unittest discovery and pytest's default/testpaths discovery are
 * modeled. Other commands or collection hooks fail closed.
 */
function isPythonTestExecutionCandidate(root: string, testFile: string, command: string, baselineHasPytestPlugins = false): boolean {
  const unittest = isPythonUnittestDiscoveryCandidate(root, testFile, command);
  if (unittest !== null) return unittest;

  const explicitUnittestFile = command.match(/\bpython(?:\d+(?:\.\d+)?)?\s+-m\s+unittest\s+(?:"([^"]+\.py)"|'([^']+\.py)'|(\S+\.py))(?:\s|$)/);
  if (explicitUnittestFile) {
    const invoked = explicitUnittestFile[1] ?? explicitUnittestFile[2] ?? explicitUnittestFile[3];
    return path.resolve(root, invoked) === path.resolve(root, testFile);
  }

  const explicitPythonFile = command.match(/\bpython(?:\d+(?:\.\d+)?)?\s+(?!-m\s)(?:"([^"]+\.py)"|'([^']+\.py)'|(\S+\.py))(?:\s|$)/);
  if (explicitPythonFile) {
    const invoked = explicitPythonFile[1] ?? explicitPythonFile[2] ?? explicitPythonFile[3];
    return path.resolve(root, invoked) === path.resolve(root, testFile);
  }

  if (!/^\s*(?:python(?:\d+(?:\.\d+)?)?\s+-m\s+)?pytest\s*$/.test(command)) return false;
  // Command-line collection modifiers and environment-provided options/plugins
  // are not modeled here. Filtered commands are handled by the explicit-path path.
  if (/\b(?:-k|-m|--ignore|--ignore-glob|--deselect|--pyargs|--confcutdir|--rootdir)(?:\s|=)/.test(command)) return false;
  if (process.env.PYTEST_ADDOPTS || process.env.PYTEST_PLUGINS || !process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD) return false;
  if (baselineHasPytestPlugins) return false;

  const testPaths = pytestTestPaths(root);
  if (!testPaths) return false;
  if (workspaceHasPytestCollectionHook(root)) return false;
  const rootAbsolute = path.resolve(root);
  const testAbsolute = path.resolve(rootAbsolute, testFile);
  const relativeToRoot = path.relative(rootAbsolute, testAbsolute);
  if (!relativeToRoot || relativeToRoot === ".." || relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot)) return false;
  if (!/^(?:test_.*|.*_test)\.py$/.test(path.basename(testAbsolute)) || !isSafeWorkspaceFile(rootAbsolute, relativeToRoot)) return false;

  const directories = relativeToRoot.split(path.sep).slice(0, -1);
  if (directories.some((name) => name.startsWith(".") || SKIP_DIRS.has(name) || ["build", "{arch}", "_darcs", "CVS"].includes(name) || name.endsWith(".egg"))) return false;
  let directory = rootAbsolute;
  if (isPytestVirtualenvDirectory(directory)) return false;
  for (const component of directories) {
    directory = path.join(directory, component);
    if (isPytestVirtualenvDirectory(directory)) return false;
  }
  return testPaths.some((start) => {
    const startAbsolute = path.resolve(rootAbsolute, start);
    const relative = path.relative(startAbsolute, testAbsolute);
    const startRelative = path.relative(rootAbsolute, startAbsolute);
    return (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) &&
      (startRelative === "" || isSafeWorkspaceDirectory(rootAbsolute, startRelative));
  });
}

/** Pytest skips virtual-environment roots by default during recursive collection. */
function isPytestVirtualenvDirectory(directory: string): boolean {
  try {
    const pyvenv = fs.lstatSync(path.join(directory, "pyvenv.cfg"));
    if (pyvenv.isSymbolicLink() || pyvenv.isFile()) return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
  }
  try {
    const condaMeta = fs.lstatSync(path.join(directory, "conda-meta"));
    const history = fs.lstatSync(path.join(directory, "conda-meta", "history"));
    if (condaMeta.isSymbolicLink() || history.isSymbolicLink()) return true;
    return condaMeta.isDirectory() && history.isFile();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** Return pytest's standard collection roots, or null when configuration is unsupported. */
function pytestTestPaths(root: string): string[] | null {
  // These config formats take precedence in supported pytest versions, but
  // this static resolver does not interpret their TOML option layout.
  for (const file of ["pytest.toml", ".pytest.toml"]) {
    try {
      fs.lstatSync(path.join(root, file));
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  const configurations = [
    ["pytest.ini", "[pytest]"],
    [".pytest.ini", "[pytest]"],
    ["tox.ini", "[pytest]"],
    ["setup.cfg", "[tool:pytest]"],
    ["pyproject.toml", "[tool.pytest.ini_options]"],
  ] as const;
  const configured = configurations.flatMap(([file, section]): Array<{ file: string; section: string; body: string | null }> => {
    try {
      const configPath = path.join(root, file);
      const stat = fs.lstatSync(configPath);
      if (stat.isSymbolicLink() || !stat.isFile() || !isSafeWorkspaceFile(path.resolve(root), file)) {
        return [{ file, section, body: null }];
      }
      const lines = fs.readFileSync(configPath, "utf8").split(/\r?\n/);
      if (file === "pyproject.toml" && hasUnsupportedPyprojectPytestConfig(lines)) {
        return [{ file, section: "[tool.pytest]", body: null }];
      }
      const start = lines.findIndex((line) => line.replace(/\s+#.*$/, "").trim() === section);
      if (start < 0) return [];
      const nextSection = lines.slice(start + 1).findIndex((line) => /^\s*\[[^\]]+\]\s*(?:#.*)?$/.test(line));
      const body = lines.slice(start + 1, nextSection < 0 ? undefined : start + 1 + nextSection).join("\n");
      return [{ file, section, body }];
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : [{ file, section, body: null }];
    }
  });
  if (configured.length > 1) return null;
  if (!configured.length) {
    let parent = path.dirname(path.resolve(root));
    while (parent !== path.dirname(parent)) {
      for (const file of ["pytest.toml", ".pytest.toml", ...configurations.map(([name]) => name)]) {
        try {
          fs.lstatSync(path.join(parent, file));
          return null;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
        }
      }
      parent = path.dirname(parent);
    }
    return ["."];
  }

  const { file, body } = configured[0];
  if (body === null) return null;
  // TOML permits quoted option names. This static parser does not model them,
  // so don't treat an unrecognized `testpaths` spelling as pytest's default.
  if (file === "pyproject.toml" && /^\s*["'][^"']+["']\s*=/m.test(body)) return null;
  const keys = [...body.matchAll(/^\s*([A-Za-z_][\w-]*)\s*=/gm)].map((match) => match[1].toLowerCase());
  if (keys.some((key) => key !== "testpaths" && key !== "minversion" && key !== "markers" && key !== "filterwarnings")) return null;
  const match = body.match(/^\s*testpaths\s*=\s*(\[[\s\S]*?\]|[^\r\n#]+)/m);
  if (!match) return ["."];
  const value = match[1].trim();
  if (file === "pyproject.toml") {
    // TOML decodes escapes in basic strings; this resolver deliberately does
    // not, so escaped test paths cannot safely establish collection evidence.
    if (value.includes("\\") || value.includes('"""') || value.includes("'''")) return null;
    const values = [...value.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'/g)].map((entry) => entry[1] ?? entry[2]);
    const residue = value.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "").replace(/[\[\],\s]/g, "");
    return values.length && !residue ? values : null;
  }
  return value.split(/\s+/).filter(Boolean);
}

/** Reject pytest configuration expressed through TOML forms this resolver cannot model. */
function hasUnsupportedPyprojectPytestConfig(lines: string[]): boolean {
  let table = "";
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      const rawTable = line.slice(1, -1);
      // TOML escapes can spell any of the `tool.pytest` path components, so
      // reject escaped table names instead of interpreting their raw spelling.
      if (rawTable.includes("\\")) return true;
      if (/["']/.test(rawTable) && /^\s*(?:"tool"|'tool'|tool)(?:\s*\.|\s*$)/.test(rawTable)) return true;
      table = rawTable.replace(/["']/g, "").replace(/\s*\.\s*/g, ".").trim();
      if (table === "tool.pytest.ini_options" && rawTable.trim() !== table) return true;
      if ((table === "tool.pytest" || table.startsWith("tool.pytest.")) && /["']/.test(rawTable)) return true;
      if (table === "tool.pytest") return true;
      if (table.startsWith("tool.pytest.") && table !== "tool.pytest.ini_options") return true;
      continue;
    }
    if (!table && line.includes("\\") && /^(?:"[^"]*"|'[^']*')\s*\./.test(line)) return true;
    if (!table && line.includes("\\") && /^(?:"[^"]*"|'[^']*')\s*=\s*\{/.test(line)) return true;
    if (!table && line.includes("\\") && /^(?:"tool"|'tool'|tool)\s*\.\s*(?:"[^"]*"|'[^']*')/.test(line)) return true;
    if (table === "tool" && line.includes("\\") && /^(?:"[^"]*"|'[^']*')\s*(?:\.|=)/.test(line)) return true;
    if (!table && /^(?:"tool"|'tool'|tool)\s*\.\s*(?:"pytest"|'pytest'|pytest)(?:\s*\.|\s*=)/.test(line)) return true;
    if (!table && /^(?:"tool"|'tool'|tool)\s*=\s*\{/.test(line)) return true;
    if (table !== "tool") continue;
    const firstKey = line.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:\.|=)/);
    if (firstKey && (firstKey[1] ?? firstKey[2] ?? firstKey[3]) === "pytest") return true;
  }
  return false;
}

/** Collection hooks can alter discovery or import arbitrary files; don't infer their results statically. */
function workspaceHasPytestCollectionHook(root: string): boolean {
  const walk = (directory: string, depth: number): boolean => {
    if (depth > 6) return true;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return true; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && walk(path.join(directory, entry.name), depth + 1)) return true;
      } else if (entry.name === "conftest.py") return true;
    }
    return false;
  };
  return walk(root, 0);
}

function isSafeWorkspaceDirectory(root: string, relative: string): boolean {
  try {
    const rootReal = fs.realpathSync(root);
    const absoluteRoot = path.resolve(root);
    let cursor = absoluteRoot;
    const lexical = path.relative(absoluteRoot, path.resolve(absoluteRoot, relative));
    if (!lexical || lexical === ".." || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) return false;
    for (const component of lexical.split(path.sep)) {
      cursor = path.join(cursor, component);
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
      const real = fs.realpathSync(cursor);
      const fromRoot = path.relative(rootReal, real);
      if (fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Resolve a test's relative JS/TS imports to the exact scoped file (including NodeNext `.js` -> `.ts`). */
function testReferencesFile(content: string, testFile: string, targetFile: string, root: string): boolean {
  const target = path.resolve(root, targetFile);
  if (target.endsWith(".py") || testFile.endsWith(".py")) {
    return pythonTestReferencesFile(content, target, root, testFile);
  }
  const extensions = [".js", ".cjs", ".mjs", ".ts", ".tsx", ".jsx", ".json"];
  for (const specifier of topLevelStaticImports(content)) {
    if (!specifier.startsWith(".")) continue;
    const base = path.resolve(path.dirname(path.resolve(root, testFile)), specifier);
    const candidates = new Set([base]);
    if (/\.(?:c|m)?js$/.test(base)) {
      candidates.add(base.replace(/\.(?:c|m)?js$/, ".ts"));
      candidates.add(base.replace(/\.(?:c|m)?js$/, ".tsx"));
    } else if (!path.extname(base)) {
      for (const extension of extensions) candidates.add(base + extension);
      for (const extension of extensions) candidates.add(path.join(base, `index${extension}`));
    }
    if ([...candidates].some((candidate) => path.resolve(candidate) === target)) return true;
  }
  // JSON data deliverables are normally read through the filesystem rather
  // than imported as JavaScript modules. Keep this exception away from source
  // code, and accept only a literal readFileSync call from an explicit Node fs
  // binding so comments, strings, dynamic paths, and project output cannot claim scope.
  return path.extname(target).toLowerCase() === ".json" && testReadsLiteralFile(content, target, root);
}

type TestSourceToken = { kind: "identifier" | "string" | "punct"; value: string };
type TestSourceStructure = { braces: number[]; parens: number[]; brackets: number[]; matching: Map<number, number> };

/** Find a narrowly parsed direct readFileSync("relative/path") in a Node test. */
function testReadsLiteralFile(content: string, target: string, root: string): boolean {
  const fileSystemImports = new Set(["fs", "node:fs"]);
  const imports = new Set(topLevelStaticImports(content));
  if (![...fileSystemImports].some((specifier) => imports.has(specifier)) || !imports.has("node:test")) return false;
  const tokens = testSourceTokens(content);
  if (!tokens) return false;
  const structure = testSourceStructure(tokens);
  if (!structure) return false;
  if (tokens.some((token, index) => token.value === "chdir" && tokens[index + 1]?.value === "(")) return false;
  const isTopLevel = (index: number) => structure.braces[index] === 0 && structure.parens[index] === 0 && structure.brackets[index] === 0;

  // Accepted bindings must be top-level CommonJS destructures or ESM imports.
  // Namespace aliases, reassignment, and shadowing are outside this proof.
  const isFsModule = (token: TestSourceToken | undefined): boolean =>
    token?.kind === "string" && fileSystemImports.has(token.value);
  let bindingIndex = -1;
  for (let i = 0; i < tokens.length; i++) {
    if (!isTopLevel(i) || tokens[i].kind !== "identifier" || tokens[i].value !== "const" && tokens[i].value !== "let" && tokens[i].value !== "var") continue;
    const sequence = tokens.slice(i, i + 9);
    if (sequence[1]?.value === "{" && sequence[2]?.value === "readFileSync" && sequence[3]?.value === "}" &&
        sequence[4]?.value === "=" && sequence[5]?.value === "require" && sequence[6]?.value === "(" &&
        isFsModule(sequence[7]) && sequence[8]?.value === ")") {
      bindingIndex = i + 2;
      break;
    }
  }
  if (bindingIndex < 0) {
    for (let i = 0; i < tokens.length; i++) {
      if (!isTopLevel(i) || tokens[i].kind !== "identifier" || tokens[i].value !== "import") continue;
      if (tokens[i + 1]?.value === "{" && tokens[i + 2]?.value === "readFileSync" &&
          tokens[i + 3]?.value === "}" && tokens[i + 4]?.value === "from" && isFsModule(tokens[i + 5])) {
        bindingIndex = i + 2;
        break;
      }
    }
  }
  if (bindingIndex < 0) return false;

  const occurrences = tokens.flatMap((token, index) => token.kind === "identifier" && token.value === "readFileSync" ? [index] : []);
  // Exactly one binding and one call: this fails closed if the name is reused,
  // rebound, or shadowed in a nested scope.
  if (occurrences.length !== 2 || !occurrences.includes(bindingIndex)) return false;
  const callIndex = occurrences.find((index) => index !== bindingIndex)!;
  if (tokens[callIndex - 1]?.value === "." || tokens[callIndex - 1]?.value === "?." || tokens[callIndex + 1]?.value !== "(" ||
      tokens[callIndex + 2]?.kind !== "string" || ![",", ")"].includes(tokens[callIndex + 3]?.value ?? "")) return false;
  const readPath = tokens[callIndex + 2].value;
  if (!readPath || path.isAbsolute(readPath)) return false;
  if (path.resolve(root, readPath) !== target) return false;

  // Require the read to be a direct statement inside an executable top-level
  // node:test callback. A matching call hidden in an unused helper is not test
  // coverage. Nested blocks/functions are rejected because this small parser
  // cannot prove their control flow.
  const testBinding = topLevelBinding(tokens, structure, "test", "node:test");
  if (testBinding < 0) return false;
  const testIdentifiers = tokens.flatMap((token, index) => token.kind === "identifier" && token.value === "test" ? [index] : []);
  if (!testIdentifiers.includes(testBinding)) return false;
  for (const index of testIdentifiers) {
    if (index === testBinding) continue;
    if (!isTopLevel(index) || tokens[index + 1]?.value !== "(" ||
        (index > 0 && ![";", "}"].includes(tokens[index - 1].value))) return false;
    const close = structure.matching.get(index + 1);
    if (close === undefined) return false;
    let callbackOpen = -1;
    for (let cursor = index + 2; cursor < close; cursor++) {
      if (tokens[cursor].value === "=>" && structure.braces[cursor] === 0 && structure.parens[cursor] === 1 && structure.brackets[cursor] === 0 && tokens[cursor + 1]?.value === "{") {
        callbackOpen = cursor + 1;
        break;
      }
    }
    if (callbackOpen < 0) return false;
    const callbackClose = structure.matching.get(callbackOpen);
    if (callbackClose === undefined) return false;
    if (callbackOpen < callIndex && callIndex < callbackClose && structure.braces[callIndex] === 1) return true;
  }
  return false;
}

/** Resolve one supported top-level CommonJS destructure from a known Node module. */
function topLevelBinding(tokens: TestSourceToken[], structure: TestSourceStructure, name: string, module: string): number {
  for (let i = 0; i < tokens.length; i++) {
    if (structure.braces[i] !== 0 || structure.parens[i] !== 0 || structure.brackets[i] !== 0 || tokens[i].kind !== "identifier") continue;
    if (tokens[i].value === "import") {
      if (tokens[i + 1]?.value === name && tokens[i + 2]?.value === "from" &&
          tokens[i + 3]?.kind === "string" && tokens[i + 3]?.value === module) return i + 1;
      if (tokens[i + 1]?.value === "{" && tokens[i + 2]?.value === name && tokens[i + 3]?.value === "}" &&
          tokens[i + 4]?.value === "from" && tokens[i + 5]?.kind === "string" && tokens[i + 5]?.value === module) return i + 2;
      continue;
    }
    if (!["const", "let", "var"].includes(tokens[i].value)) continue;
    const sequence = tokens.slice(i, i + 7);
    if (sequence[1]?.value === name && sequence[2]?.value === "=" && sequence[3]?.value === "require" &&
        sequence[4]?.value === "(" && sequence[5]?.kind === "string" && sequence[5]?.value === module && sequence[6]?.value === ")") return i + 1;
  }
  return -1;
}

function testSourceStructure(tokens: TestSourceToken[]): TestSourceStructure | null {
  const braces: number[] = [];
  const parens: number[] = [];
  const brackets: number[] = [];
  const matching = new Map<number, number>();
  const stack: Array<{ token: string; index: number }> = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    braces.push(braceDepth);
    parens.push(parenDepth);
    brackets.push(bracketDepth);
    const value = tokens[i].value;
    if (["{", "(", "["].includes(value)) {
      stack.push({ token: value, index: i });
      if (value === "{") braceDepth++;
      else if (value === "(") parenDepth++;
      else bracketDepth++;
      continue;
    }
    if (!["}", ")", "]"].includes(value)) continue;
    const opening = value === "}" ? "{" : value === ")" ? "(" : "[";
    const found = stack.pop();
    if (found?.token !== opening) return null;
    matching.set(found.index, i);
    if (opening === "{") braceDepth--;
    else if (opening === "(") parenDepth--;
    else bracketDepth--;
  }
  return stack.length ? null : { braces, parens, brackets, matching };
}

/** Tokenize enough JavaScript to ignore comments and non-code strings without accepting ambiguous syntax. */
function testSourceTokens(source: string): TestSourceToken[] | null {
  const tokens: TestSourceToken[] = [];
  const regexPrefix = new Set(["(", "{", "[", "=", ":", ",", ";", "!", "?", "/", "&&", "||", "??", "=>", "return", "case"]);
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) { index++; continue; }
    if (char === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index++;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      if (end < 0) return null;
      index = end + 2;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      const start = ++index;
      let escaped = false;
      while (index < source.length && source[index] !== quote) {
        if (source[index] === "\\") escaped = true;
        if (source[index] === "\n" || source[index] === "\r") return null;
        index++;
      }
      if (index >= source.length) return null;
      const value = escaped ? "" : source.slice(start, index);
      index++;
      tokens.push({ kind: "string", value });
      continue;
    }
    if (char === "`") {
      index++;
      let escaped = false;
      while (index < source.length) {
        const current = source[index++];
        if (escaped) { escaped = false; continue; }
        if (current === "\\") { escaped = true; continue; }
        if (current === "$" && source[index] === "{") return null;
        if (current === "`") break;
      }
      continue;
    }
    if (char === "/") {
      const previous = tokens.at(-1);
      if (previous && !regexPrefix.has(previous.value)) return null;
      index++;
      let escaped = false;
      let inClass = false;
      let closed = false;
      while (index < source.length) {
        const current = source[index++];
        if (escaped) { escaped = false; continue; }
        if (current === "\\") { escaped = true; continue; }
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) { closed = true; break; }
        else if (current === "\n" || current === "\r") return null;
      }
      if (!closed) return null;
      while (/[A-Za-z]/.test(source[index] ?? "")) index++;
      tokens.push({ kind: "punct", value: "/regex/" });
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const start = index++;
      while (/[\w$]/.test(source[index] ?? "")) index++;
      tokens.push({ kind: "identifier", value: source.slice(start, index) });
      continue;
    }
    const punct = source.slice(index, index + 2) === "?." ? "?." : source.slice(index, index + 2) === "=>" ? "=>" : char;
    tokens.push({ kind: "punct", value: punct });
    index += punct.length;
  }
  return tokens;
}

type JavaScriptToken = { kind: "identifier" | "string" | "punct"; value: string };

/**
 * Extract only unambiguous, top-level ESM imports and literal CommonJS require
 * calls. Dynamic imports, conditional or nested calls, comments, strings, and
 * templates cannot establish a verifier binding: this deliberately prefers a
 * false negative to VERIFIED based on text that may never execute.
 */
function topLevelStaticImports(source: string): string[] {
  const tokens: JavaScriptToken[] = [];
  const commonJsImports: string[] = [];
  let index = 0;
  let braces = 0;
  let parens = 0;
  let brackets = 0;
  let requireIdentifierMayBeShadowed = false;
  let previous: JavaScriptToken | undefined;
  const regexPrefix = new Set(["(", "{", "[", "=", ":", ",", ";", "!", "?", "/", "&&", "||", "??", "=>", "return", "case"]);

  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) { index++; continue; }
    if (char === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index++;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index++;
      index = Math.min(source.length, index + 2);
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      index++;
      let value = "";
      let escaped = false;
      let valid = false;
      while (index < source.length) {
        const current = source[index++];
        if (escaped) { escaped = false; value += current; continue; }
        if (current === "\\") { escaped = true; continue; }
        if (current === quote) { valid = true; break; }
        if (current === "\n" || current === "\r") break;
        value += current;
      }
      const token = { kind: "string" as const, value: valid && !escaped ? value : "" };
      if (braces === 0 && parens === 0 && brackets === 0) tokens.push(token);
      previous = token;
      continue;
    }
    if (char === "`") {
      // Skip the complete template. Imports in ${...} are expressions, never
      // static ESM declarations, and literal text must not be tokenized.
      index++;
      let escaped = false;
      while (index < source.length) {
        const current = source[index++];
        if (escaped) { escaped = false; continue; }
        if (current === "\\") { escaped = true; continue; }
        if (current === "$" && source[index] === "{") return [];
        if (current === "`") break;
      }
      previous = { kind: "string", value: "" };
      continue;
    }
    if (char === "/") {
      // A regular expression may contain arbitrary import-looking source text.
      // If the preceding token makes slash-vs-division ambiguous, abandon all
      // binding evidence from this file rather than risk treating regex text as code.
      if (previous && !regexPrefix.has(previous.value)) break;
      index++;
      let escaped = false;
      let inClass = false;
      while (index < source.length) {
        const current = source[index++];
        if (escaped) { escaped = false; continue; }
        if (current === "\\") { escaped = true; continue; }
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) break;
        else if (current === "\n" || current === "\r") break;
      }
      while (/[A-Za-z]/.test(source[index] ?? "")) index++;
      previous = { kind: "punct", value: "/" };
      continue;
    }
    if (char === "\\" && source[index + 1] === "u") {
      // Unicode escapes are valid in identifiers. This narrow lexer does not
      // decode them, so fail closed instead of missing escaped `eval` or
      // `require` bindings.
      return [];
    }
    if (/[A-Za-z_$]/.test(char)) {
      const start = index++;
      while (/[\w$]/.test(source[index] ?? "")) index++;
      const token = { kind: "identifier" as const, value: source.slice(start, index) };
      if (token.value === "eval") {
        // Direct eval can reassign the CommonJS wrapper's `require` parameter.
        // Without scope analysis, treat any executable eval identifier as
        // making CommonJS import evidence ambiguous.
        requireIdentifierMayBeShadowed = true;
      }
      if (token.value === "require") {
        if (braces !== 0 || parens !== 0 || brackets !== 0) {
          // A binding or use in destructuring/import syntax or nested code is
          // ambiguous without a full JavaScript scope analysis. Fail closed.
          requireIdentifierMayBeShadowed = true;
        } else {
          const previousIsMember = previous?.value === "." || previous?.value === "?.";
          const previousIsStatementBoundary = !previous || [";", "}"].includes(previous.value);
          const previousIsAssignment = previous?.value === "=";
          const specifier = literalRequireSpecifierAt(source, index);
          if (!previousIsMember && (previousIsStatementBoundary || previousIsAssignment) && specifier !== null) {
            commonJsImports.push(specifier);
          } else if (specifier === null) {
            // A top-level declaration, import, or alias named `require` makes
            // it unsafe to assume later calls use Node's CommonJS loader.
            requireIdentifierMayBeShadowed = true;
          }
        }
      }
      if (braces === 0 && parens === 0 && brackets === 0) tokens.push(token);
      previous = token;
      continue;
    }

    const punct = source.slice(index, index + 2) === "?." ? "?." : char;
    index += punct.length;
    if (braces === 0 && parens === 0 && brackets === 0) tokens.push({ kind: "punct", value: punct });
    if (punct === "{") braces++;
    else if (punct === "}") braces = Math.max(0, braces - 1);
    else if (punct === "(") parens++;
    else if (punct === ")") parens = Math.max(0, parens - 1);
    else if (punct === "[") brackets++;
    else if (punct === "]") brackets = Math.max(0, brackets - 1);
    previous = { kind: "punct", value: punct };
  }

  const imports: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind !== "identifier" || tokens[i].value !== "import") continue;
    // Import declarations begin a module item. Requiring a clear boundary also
    // prevents JSX attributes named `import` from looking like side-effect imports.
    const previousToken = tokens[i - 1];
    if (previousToken && ![";", "}"].includes(previousToken.value)) continue;
    if (tokens[i - 1]?.value === "." || tokens[i - 1]?.value === "?.") continue;
    const next = tokens[i + 1];
    if (next?.kind === "string" && next.value) {
      imports.push(next.value);
      continue;
    }
    if (next?.value === "(") continue; // dynamic import()
    for (let j = i + 1; j < tokens.length && j < i + 100; j++) {
      if (tokens[j].value === ";" || tokens[j].value === "import") break;
      if (tokens[j].kind === "identifier" && tokens[j].value === "from" && tokens[j + 1]?.kind === "string") {
        if (tokens[j + 1].value) imports.push(tokens[j + 1].value);
        break;
      }
    }
  }
  if (!requireIdentifierMayBeShadowed) imports.push(...commonJsImports);
  return imports;
}

/** Read a deliberately narrow, literal-only `require("module")` call. */
function literalRequireSpecifierAt(source: string, offset: number): string | null {
  let index = offset;
  const skipTrivia = (): void => {
    while (index < source.length) {
      if (/\s/.test(source[index])) { index++; continue; }
      if (source[index] === "/" && source[index + 1] === "/") {
        index += 2;
        while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index++;
        continue;
      }
      if (source[index] === "/" && source[index + 1] === "*") {
        const end = source.indexOf("*/", index + 2);
        if (end < 0) { index = source.length; return; }
        index = end + 2;
        continue;
      }
      break;
    }
  };

  skipTrivia();
  if (source[index++] !== "(") return null;
  skipTrivia();
  const quote = source[index++];
  if (quote !== "'" && quote !== '"') return null;
  const start = index;
  while (index < source.length && source[index] !== quote) {
    if (source[index] === "\\" || source[index] === "\n" || source[index] === "\r") return null;
    index++;
  }
  if (index >= source.length) return null;
  const specifier = source.slice(start, index++);
  if (!specifier) return null;
  skipTrivia();
  return source[index] === ")" ? specifier : null;
}

/**
 * Bind Python tests through unconditional module-level, root-qualified imports.
 * Unknown import layouts remain unbound rather than being inferred from output
 * or basenames.
 */
function pythonTestReferencesFile(content: string, target: string, root: string, testFile?: string): boolean {
  const source = stripPythonStringsAndComments(content);
  const moduleMatchesTarget = (name: string): boolean => {
    if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name)) return false;
    return resolvePythonModulePath(name, root) === target;
  };

  let importsImportlibUtil = false;
  let importsPath = false;
  let callsExecModuleAtTopLevel = false;
  for (const rawLine of pythonLogicalLines(source)) {
    // A static line scan cannot prove that an import in a conditional, function,
    // class, or other indented block executes. Count only module-level imports.
    if (/^\s/.test(rawLine)) continue;
    const line = rawLine.trim();
    if (!line) continue;

    if (/^import\s+importlib\.util\b/.test(line) || /^from\s+importlib\s+import\s+.*\butil\b/.test(line)) {
      importsImportlibUtil = true;
    }
    if (/^from\s+pathlib\s+import\s+.*\bPath\b/.test(line)) {
      importsPath = true;
    }
    if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\.exec_module\s*\(/.test(line)) {
      callsExecModuleAtTopLevel = true;
    }

    const fromImport = line.match(/^from\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s+import\s+(.+)$/);
    if (fromImport) {
      const [, module] = fromImport;
      if (moduleMatchesTarget(module)) return true;
      // `from package import name` can resolve either a submodule or an
      // attribute initialized by package/__init__.py. Without executing Python's
      // import machinery, that form cannot safely bind a deliverable.
      continue;
    }

    const directImport = line.match(/^import\s+(.+)$/);
    if (!directImport) continue;
    for (const part of directImport[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/i, 1)[0];
      if (moduleMatchesTarget(name)) return true;
    }
  }

  // Support top-level `importlib.util.spec_from_file_location(..., Path(__file__).with_name("literal.py"))`
  // used by Python tests loading hyphenated scripts in the same directory.
  if (testFile && importsImportlibUtil && importsPath && callsExecModuleAtTopLevel) {
    const testDir = path.dirname(path.resolve(root, testFile));
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s/.test(line) || line.trim().startsWith("#")) continue;
      let stmt = line;
      let balance = (line.match(/\(/g)?.length ?? 0) - (line.match(/\)/g)?.length ?? 0);
      while (balance > 0 && i + 1 < lines.length) {
        i++;
        const next = lines[i];
        if (!next.trim().startsWith("#")) {
          stmt += " " + next.trim();
          balance += (next.match(/\(/g)?.length ?? 0) - (next.match(/\)/g)?.length ?? 0);
        }
      }
      const specMatch = stmt.match(
        /\bimportlib\.util\.spec_from_file_location\s*\([^,]+,\s*Path\s*\(\s*__file__\s*\)\.with_name\s*\(\s*(?:"([^"\\/]+\.py)"|'([^'\\/]+\.py)')\s*\)\s*\)/,
      );
      if (specMatch) {
        const sibling = specMatch[1] ?? specMatch[2];
        if (sibling && path.resolve(testDir, sibling) === target) return true;
      }
    }
  }
  return false;
}

/** Join explicit Python line continuations before inspecting import statements. */
function pythonLogicalLines(source: string): string[] {
  const logical: string[] = [];
  let current = "";
  for (const physical of source.split(/\r?\n/)) {
    current = current ? `${current.replace(/\\\s*$/, "")} ${physical.trimStart()}` : physical;
    if (/\\\s*$/.test(current)) continue;
    logical.push(current);
    current = "";
  }
  if (current) logical.push(current);
  return logical;
}

/** Resolve only unambiguous source-module imports using Python package precedence. */
function resolvePythonModulePath(name: string, root: string): string | null {
  const absoluteRoot = path.resolve(root);
  let cursor = absoluteRoot;
  const parts = name.split(".");

  const hasSafeType = (candidate: string, type: "file" | "directory"): boolean => {
    const relative = path.relative(absoluteRoot, candidate);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
    let current = absoluteRoot;
    const components = relative.split(path.sep);
    try {
      for (let index = 0; index < components.length; index++) {
        current = path.join(current, components[index]);
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) return false;
        const final = index === components.length - 1;
        if (final && (type === "file" ? !stat.isFile() : !stat.isDirectory())) return false;
        if (!final && !stat.isDirectory()) return false;
      }
      return true;
    } catch {
      return false;
    }
  };

  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    const packageDirectory = path.join(cursor, part);
    const packageInit = path.join(packageDirectory, "__init__.py");
    const moduleFile = path.join(cursor, `${part}.py`);
    const final = index === parts.length - 1;
    const isSymlink = (candidate: string): boolean => {
      try {
        return fs.lstatSync(candidate).isSymbolicLink();
      } catch {
        return false;
      }
    };
    if (isSymlink(packageDirectory) || isSymlink(packageInit) || isSymlink(moduleFile)) return null;

    // Python chooses a regular package before a same-named module file.
    if (hasSafeType(packageInit, "file")) {
      if (final) return path.resolve(packageInit);
      cursor = packageDirectory;
      continue;
    }
    if (hasSafeType(moduleFile, "file")) return final ? path.resolve(moduleFile) : null;
    // Namespace-package portions can merge with entries from other sys.path
    // locations, where a later regular package may take precedence. Without
    // executing Python's import machinery, that resolution is ambiguous.
    if (!final && hasSafeType(packageDirectory, "directory")) return null;
    return null;
  }
  return null;
}

/** Mask Python strings and comments so their contents cannot impersonate import statements. */
function stripPythonStringsAndComments(source: string): string {
  const chars = Array.from(source);
  for (let i = 0; i < chars.length; i++) {
    const current = chars[i];
    if (current === "#") {
      while (i < chars.length && chars[i] !== "\n" && chars[i] !== "\r") chars[i++] = " ";
      i--;
      continue;
    }
    if (current !== "'" && current !== '"') continue;

    const triple = chars[i + 1] === current && chars[i + 2] === current;
    const width = triple ? 3 : 1;
    chars[i] = " ";
    if (triple) {
      chars[i + 1] = " ";
      chars[i + 2] = " ";
    }
    i += width;
    while (i < chars.length) {
      if (chars[i] === "\\") {
        if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
        if (i + 1 < chars.length) {
          if (chars[i + 1] !== "\n" && chars[i + 1] !== "\r") chars[i + 1] = " ";
          i++;
        }
        i++;
        continue;
      }
      if (triple
        ? chars[i] === current && chars[i + 1] === current && chars[i + 2] === current
        : chars[i] === current) {
        for (let end = 0; end < width && i + end < chars.length; end++) chars[i + end] = " ";
        i += width - 1;
        break;
      }
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
      i++;
    }
    i--;
  }
  return chars.join("");
}

/**
 * Extract workspace-relative path tokens from command and output.
 * Tokens are split on whitespace, quotes, parentheses, brackets, and commas.
 * Line/column suffixes (e.g., `:12:3`) are stripped.
 * Only tokens containing a path separator ('/' or '\\') are treated as paths,
 * preventing coincidental matches on bare basenames like "README.md".
 */
export function extractPathTokens(workspace: string, text: string): Set<string> {
  const root = path.resolve(workspace);
  const tokens = new Set<string>();
  if (!text) return tokens;

  const parts = text.split(/[\s'"()`,]+/);
  for (let part of parts) {
    if (!part) continue;
    let end = part.length;
    while (end > 0) {
      const code = part.charCodeAt(end - 1);
      if (code === 46 || code === 44 || code === 59 || code === 58) end--;
      else break;
    }
    if (end !== part.length) part = part.slice(0, end);

    let suffixStart = part.length;
    let cursor = part.length;
    while (cursor > 0) {
      const code = part.charCodeAt(cursor - 1);
      if (code >= 48 && code <= 57) cursor--;
      else break;
    }
    if (cursor < part.length && cursor > 0 && part.charCodeAt(cursor - 1) === 58) {
      suffixStart = cursor - 1;
      let lineStart = suffixStart;
      while (lineStart > 0) {
        const code = part.charCodeAt(lineStart - 1);
        if (code >= 48 && code <= 57) lineStart--;
        else break;
      }
      if (lineStart < suffixStart && lineStart > 0 && part.charCodeAt(lineStart - 1) === 58) {
        suffixStart = lineStart - 1;
      }
    }
    if (suffixStart !== part.length) part = part.slice(0, suffixStart);
    if (!part) continue;

    const norm = part.replace(/\\/g, "/");
    const cleaned = norm.replace(/^\.\//, "");
    tokens.add(cleaned);

    if (path.isAbsolute(part)) {
      try {
        const resolved = path.resolve(part);
        if (resolved.startsWith(root)) {
          const rel = path.relative(root, resolved).replace(/\\/g, "/");
          if (rel) {
            tokens.add(rel);
          }
        }
      } catch {}
    }
  }
  return tokens;
}

/**
 * Whether a passing verifier run is evidence about the changed files (VERIFIED) rather than only a regression check
 * (REGRESSION_FREE). It must show executed tests import every changed product file
 * explicitly declared by the operator before the turn. Candidate-controlled test
 * output, changed tests, inline tests, and runtime-graph membership alone cannot
 * establish deliverable scope.
 * Verification-only work still requires an operator-declared scope and pre-turn test snapshot; an empty change list is
 * not itself a deliverable declaration.
 */
export function isVerifierDeliverableBound(
  workspace: string,
  changedFiles: string[],
  verifierCommand: string,
  testOutput: string = "",
  trustedDeliverables?: ReadonlySet<string>,
  baselineTests?: ReadonlyMap<string, string>,
): boolean {
  if (!hasExecutedTests(testOutput)) return false;
  const root = path.resolve(workspace);
  const rel = (file: string) => path.relative(root, path.resolve(root, file)).replace(/\\/g, "/");

  // An empty change list is not an operator scope. This matters for verification-only
  // work units: a generic passing suite is regression evidence, not proof of a declared
  // product deliverable. The operator-declared scope and pre-turn test snapshot are both
  // required even when the current turn made no edits.
  if (!baselineTests?.size || !trustedDeliverables?.size) return false;
  const declaredScope = [...trustedDeliverables].map((file) => rel(file));
  if (declaredScope.some((file) => !file || file.startsWith("../") || path.isAbsolute(file) || !isSafeWorkspaceFile(root, file))) return false;
  const declaredScopeSet = new Set(declaredScope);
  const changedNonTestFiles = changedFiles.filter((file) => !TEST_PATH.test(rel(file)));
  // A runtime graph cannot distinguish product code from dual-use oracle code.
  // Require a pre-turn operator declaration and reject any changed product path
  // outside that immutable task scope.
  const changedTargets = changedNonTestFiles.map((file) => rel(file));
  if (changedTargets.some((file) => !declaredScopeSet.has(file) || !isSafeWorkspaceFile(root, file))) return false;
  const tokens = extractPathTokens(root, `${verifierCommand}\n${testOutput}`);
  const isFiltered = isFilteredVerifierCommand(verifierCommand);
  const selection = selectedTests(verifierCommand);
  const wrappers = new Set(nodeFileWrappers(testOutput).map(rel));
  const baselineHasPytestPlugins = [...baselineTests].some(([testFile, content]) =>
    testFile.endsWith(".py") && /\bpytest_plugins\b/.test(stripPythonStringsAndComments(content)),
  );

  const nodeAdmitsJsx = /(?:^|\s)--(?:import|require)(?:=|\s+)\S/.test(verifierCommand);
  const testFileExecuted = (testFileRel: string) => {
    if (wrappers.has(testFileRel)) return false;
    if (selection?.filtered) {
      // Neither output text nor a filter value can select an extra file.
      if (!selection.files.some(file => pathGlobMatches(rel(file), testFileRel, true))) return false;
      if (selection.runner === "pytest") {
        return isPythonTestExecutionCandidate(root, testFileRel, "pytest", baselineHasPytestPlugins);
      }
      return nodeAdmitsJsx ? /\.[cm]?[jt]sx?$/.test(testFileRel) : /\.[cm]?[jt]s$/.test(testFileRel);
    }
    if (selection?.runner === "node" && !/\.[cm]?[jt]s$/.test(testFileRel)) return false;
    // An unfiltered verifier run that executed tests ran the repository test suite
    if (!isFiltered) {
      if (testFileRel.endsWith(".py")) {
        return isPythonTestExecutionCandidate(root, testFileRel, verifierCommand, baselineHasPytestPlugins);
      }
      return true;
    }
    return tokens.has(testFileRel) || verifierCommand.includes(testFileRel);
  };

  // Verifier output is candidate-influenced. Bind every operator-declared product
  // file to an actually executed, pre-existing test import instead of path text.
  return declaredScope.every((file) => [...baselineTests].some(([testRel, content]) =>
    testFileExecuted(testRel) &&
    Boolean(content) && testReferencesFile(content, testRel, rel(file), root),
  ));
}

/** Resolve package-declared runtime entry points to the files that actually implement them. */
export function workspaceRuntimeFiles(root: string): Set<string> {
  const workspace = path.resolve(root);
  const manifests: string[] = [];
  const walk = (directory: string, depth: number) => {
    if (depth > 5 || manifests.length >= 128) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === "build") continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name === "package.json") manifests.push(full);
    }
  };
  walk(workspace, 0);

  const product = new Set<string>();
  const sourceExtensions = [".js", ".cjs", ".mjs", ".ts", ".tsx", ".jsx"];
  const resolveModule = (base: string): string | null => {
    const sourceAliases = /\.(?:c|m)?js$/.test(base)
      ? [base.replace(/\.(?:c|m)?js$/, ".ts"), base.replace(/\.(?:c|m)?js$/, ".tsx")]
      : [];
    const candidates = [base, ...sourceAliases, ...sourceExtensions.map((extension) => base + extension), ...sourceExtensions.map((extension) => path.join(base, `index${extension}`))];
    for (const candidate of candidates) {
      if (!candidate.startsWith(workspace + path.sep)) continue;
      try {
        const stat = fs.lstatSync(candidate);
        const real = fs.realpathSync(candidate);
        if (!stat.isSymbolicLink() && real.startsWith(workspace + path.sep) && stat.isFile()) return candidate;
      } catch {}
    }
    return null;
  };
  const mapBuiltEntryToSource = (packageRoot: string, entry: string): string[] => {
    const candidates = [entry];
    for (const tsconfigName of ["tsconfig.json", "tsconfig.build.json"]) {
      try {
        const config = JSON.parse(fs.readFileSync(path.join(packageRoot, tsconfigName), "utf8"));
        const options = config.compilerOptions ?? {};
        const outDir = options.outDir;
        const rootDir = options.rootDir;
        if (typeof outDir !== "string" || typeof rootDir !== "string") continue;
        const out = path.resolve(packageRoot, outDir);
        const resolvedEntry = path.resolve(packageRoot, entry);
        if (resolvedEntry !== out && !resolvedEntry.startsWith(out + path.sep)) continue;
        const relative = path.relative(out, resolvedEntry).replace(/\\/g, "/").replace(/\.(?:c|m)?js$/, "");
        candidates.unshift(path.join(rootDir, relative + ".ts"), path.join(rootDir, relative + ".tsx"), path.join(rootDir, relative + ".js"));
      } catch {}
    }
    return candidates;
  };
  // Only `exports` targets must start with "./"; npm resolves the other fields from the package root either way.
  const collectEntries = (value: unknown, entries: Set<string>, requireDotPrefix = false) => {
    if (typeof value === "string" && value && (!requireDotPrefix || value.startsWith("."))) entries.add(value);
    else if (Array.isArray(value)) value.forEach((item) => collectEntries(item, entries, requireDotPrefix));
    else if (value && typeof value === "object") Object.values(value).forEach((item) => collectEntries(item, entries, requireDotPrefix));
  };
  const pending: string[] = [];
  for (const manifest of manifests) {
    let pkg: any;
    try { pkg = JSON.parse(fs.readFileSync(manifest, "utf8")); } catch { continue; }
    const packageRoot = path.dirname(manifest);
    const entries = new Set<string>();
    for (const key of ["main", "module", "source", "browser", "exports", "bin"]) collectEntries(pkg?.[key], entries, key === "exports");
    // Without `main` or `exports`, Node loads the package's index.js.
    if (pkg && pkg.main === undefined && pkg.exports === undefined) entries.add("index.js");
    for (const key of ["start", "serve", "dev"]) {
      const script = pkg?.scripts?.[key];
      if (typeof script === "string") {
        for (const match of script.matchAll(/(?:node|tsx|ts-node)\s+([^\s;&|]+)/g)) entries.add(match[1]);
      }
    }
    for (const entry of entries) {
      for (const candidate of mapBuiltEntryToSource(packageRoot, entry)) {
        const resolved = resolveModule(path.resolve(packageRoot, candidate));
        if (resolved) pending.push(resolved);
      }
    }
  }

  const visited = new Set<string>();
  const importPattern = /(?:\bfrom\s*|\bimport\s*\(|\brequire\s*\()\s*["']([^"']+)["']|(?:^|[;\n])\s*import\s*["']([^"']+)["']/gm;
  while (pending.length && visited.size < 4096) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    product.add(path.relative(workspace, file).replace(/\\/g, "/"));
    let text: string;
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    for (const match of text.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2];
      if (!specifier.startsWith(".")) continue;
      const dependency = resolveModule(path.resolve(path.dirname(file), specifier));
      if (dependency) pending.push(dependency);
    }
  }
  return product;
}

/**
 * A test import binds a changed file only when a pre-existing package runtime
 * entry point reaches that file. Directory names such as `src/` are not
 * authority: unreferenced assertion helpers under a source-looking directory
 * remain test support, while an explicitly exported root module is a product.
 */
export function isWorkspaceTestSupportFile(root: string, file: string): boolean {
  const workspace = path.resolve(root);
  const absolute = path.resolve(workspace, file);
  const relative = path.relative(workspace, absolute).replace(/\\/g, "/");
  if (!relative || relative === ".." || relative.startsWith("../")) return true;
  return !workspaceRuntimeFiles(workspace).has(relative);
}
