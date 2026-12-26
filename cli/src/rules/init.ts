/**
 * RULES4 and DX2: `/init`. Proposes project rules from the manifests a workspace already has, and creates the missing
 * files. Manifests and CI files are read as data: nothing is executed, downloaded or sent to a model. A proposed check
 * is written as prose, never as `verify` metadata, so creating the files requires nothing of anyone.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";
import { redactSecrets } from "../ui.js";
import { nodeRuleFs } from "./discovery.js";
import { HEADER_LIMITS } from "./scope.js";

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_ROOTS = 32;
const MAX_WORKFLOWS = 16;
const SKIPPED_DIRS = new Set(["node_modules", "target", "dist", "build", "vendor", "coverage"]);
const LOCKFILES = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["package-lock.json", "npm"]] as const;
/** Script names a check can be proposed from; any other script may start a server or publish. */
const SCRIPT_KINDS: ReadonlyArray<readonly [string, ProposedCheck["kind"]]> = [["build", "build"], ["test", "test"], ["lint", "lint"], ["typecheck", "lint"]];
const PLAIN_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export interface ProposedCheck {
  readonly kind: "build" | "test" | "lint";
  readonly command: string;
  /** The files that show the command exists, such as a manifest or a CI workflow that runs it. */
  readonly sources: readonly string[];
}

export interface InitFile {
  readonly path: string;
  readonly content: string;
  readonly status: "missing" | "exists" | "blocked";
}

export interface InitPlan {
  readonly checks: readonly ProposedCheck[];
  readonly globs: readonly string[];
  readonly files: readonly InitFile[];
  readonly warnings: readonly string[];
}

const code = (error: unknown): string => (error as NodeJS.ErrnoException | undefined)?.code ?? "UNREADABLE";
const absent = (error: unknown): boolean => code(error) === "ENOENT" || code(error) === "ENOTDIR";

function readData(workspace: string, relative: string, warnings: string[]): string | undefined {
  try {
    const { bytes } = nodeRuleFs.readFile(path.join(workspace, ...relative.split("/")), MAX_MANIFEST_BYTES);
    if (bytes.length > MAX_MANIFEST_BYTES) { warnings.push(`${relative}: too large to read`); return undefined; }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (!absent(error)) warnings.push(`${relative}: ${code(error)}`);
    return undefined;
  }
}

/** The workspace root and its direct subdirectories, by byte order; links are never followed. */
function manifestRoots(workspace: string, warnings: string[]): string[] {
  const dirs = fs.readdirSync(workspace, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && PLAIN_PATH.test(entry.name) && !SKIPPED_DIRS.has(entry.name))
    .map((entry) => entry.name).sort();
  if (dirs.length > MAX_ROOTS) warnings.push(`only the first ${MAX_ROOTS} directories were inspected`);
  return ["", ...dirs.slice(0, MAX_ROOTS)];
}

function workflowLines(workspace: string, warnings: string[]): Array<{ file: string; lines: ReadonlySet<string> }> {
  const dir = ".github/workflows";
  let names: string[];
  try {
    for (const part of [".github", dir]) {
      if (fs.lstatSync(path.join(workspace, ...part.split("/"))).isDirectory()) continue;
      warnings.push(`${part}: not read, because it is a link or not a directory`);
      return [];
    }
    names = fs.readdirSync(path.join(workspace, ".github", "workflows")).filter((name) => /\.ya?ml$/.test(name)).sort();
  } catch (error) {
    if (!absent(error)) warnings.push(`${dir}: ${code(error)}`);
    return [];
  }
  return names.slice(0, MAX_WORKFLOWS).flatMap((name) => {
    const text = readData(workspace, `${dir}/${name}`, warnings);
    return text === undefined ? [] : [{ file: `${dir}/${name}`, lines: new Set(text.split(/\r?\n/).map((line) => line.trim().replace(/^(?:- )?run:\s*/, ""))) }];
  });
}

function inspectManifests(workspace: string, warnings: string[]): { checks: ProposedCheck[]; globs: string[] } {
  const checks: ProposedCheck[] = [];
  const globs = new Set<string>();
  const workflows = workflowLines(workspace, warnings);
  const propose = (kind: ProposedCheck["kind"], command: string, source: string) =>
    checks.push({ kind, command, sources: [source, ...workflows.filter((item) => item.lines.has(command)).map((item) => item.file)] });
  for (const root of manifestRoots(workspace, warnings)) {
    const prefix = root ? `${root}/` : "";
    const cargo = readData(workspace, `${prefix}Cargo.toml`, warnings);
    if (cargo !== undefined) {
      const source = `${prefix}Cargo.toml`;
      let manifest: Record<string, unknown> | undefined;
      try { manifest = parseToml(cargo); } catch { warnings.push(`${source}: not valid TOML`); }
      if (manifest && (manifest["package"] || manifest["workspace"])) {
        const flags = `${root ? ` --manifest-path ${source}` : ""}${manifest["workspace"] ? " --workspace" : ""}`;
        propose("build", `cargo build${flags}`, source);
        propose("test", `cargo test${flags}`, source);
        globs.add(root ? `${root}/**` : "**/*.rs");
      }
    }
    const pkg = readData(workspace, `${prefix}package.json`, warnings);
    if (pkg === undefined) continue;
    const source = `${prefix}package.json`;
    let scripts: Record<string, unknown> = {};
    let named: unknown;
    try {
      const manifest = JSON.parse(pkg) as { scripts?: unknown; packageManager?: unknown } | null;
      named = manifest?.packageManager;
      if (manifest?.scripts && typeof manifest.scripts === "object") scripts = manifest.scripts as Record<string, unknown>;
    } catch { warnings.push(`${source}: not valid JSON`); continue; }
    const manager = (typeof named === "string" ? /^(npm|pnpm|yarn|bun)@/.exec(named)?.[1] : undefined)
      ?? LOCKFILES.find(([file]) => fs.existsSync(path.join(workspace, root, file)))?.[1] ?? "npm";
    const inRoot = !root ? manager : manager === "npm" ? `npm --prefix ${root}` : manager === "pnpm" ? `pnpm --dir ${root}` : `${manager} --cwd ${root}`;
    for (const [script, kind] of SCRIPT_KINDS) {
      const body = Object.hasOwn(scripts, script) ? scripts[script] : undefined;
      // npm's own placeholder always fails.
      if (typeof body !== "string" || !body.trim() || body.includes("no test specified")) continue;
      propose(kind, `${inRoot} run ${script}`, source);
    }
    for (const glob of root ? [`${root}/**`] : ["ts", "tsx", "js", "jsx", "mjs", "cjs"].map((extension) => `**/*.${extension}`)) globs.add(glob);
  }
  return { checks, globs: [...globs] };
}

const DEFAULT_COMMANDS = `- Build: \`make build\` or \`cargo build\` or \`npm run build\`
- Test: \`make test\` or \`cargo test\` or \`npm test\`
- Lint: \`cargo clippy\` or \`npm run lint\``;
const LABEL = { build: "Build", test: "Test", lint: "Lint" } as const;
const listed = (checks: readonly ProposedCheck[]): string => checks.map((check) => `- ${LABEL[check.kind]}: \`${check.command}\` (from ${check.sources.join(", ")})`).join("\n");

function rootTemplate(checks: readonly ProposedCheck[]): string {
  return `# Project Guidelines & Agent Instructions

## Commands
${checks.length ? listed(checks) : DEFAULT_COMMANDS}

## Code Conventions
- Maintain documentation integrity and keep existing comments.
- Always run tests after making changes to verify correctness.
- Keep functions modular and clearly typed.
`;
}

function moduleTemplates(checks: readonly ProposedCheck[], globs: readonly string[]): Array<[string, string]> {
  const paths = globs.length ? `paths: [${globs.map((glob) => JSON.stringify(glob)).join(", ")}]\n` : "";
  const builds = checks.filter((check) => check.kind === "build");
  const tests = checks.filter((check) => check.kind !== "build");
  const commands = tests.length ? tests.map((check) => JSON.stringify(check.command)) : [`"<your test command>"`];
  const headers: string[] = [];
  for (let i = 0; i < commands.length; i += HEADER_LIMITS.verify) headers.push(`    verify: [${commands.slice(i, i + HEADER_LIMITS.verify).join(", ")}]\n`);
  const more = headers.length > 1 ? `\nOne header holds at most ${HEADER_LIMITS.verify} commands. Give each further line its own rule file with the same stage and paths, such as .nexus/rules/21-tests.md:\n\n${headers.slice(1).join("\n")}` : "";
  return [
    [".nexus/rules/10-development.md", `---\nstage: dev\n${paths}---\n# Development\n\n- Keep each change small and explain why it is needed.\n- Match the style of the file you edit.\n${builds.length ? `\nBuild commands:\n${listed(builds)}\n` : ""}`],
    [".nexus/rules/20-tests.md", `---\nstage: test\n${paths}---\n# Tests\n\n- Add or update a test for every behaviour change.\n- Never skip or weaken a test to make it pass.\n${tests.length ? `\nProposed checks, not required yet:\n${listed(tests)}\n` : ""}\nTo require checks before a change counts as verified, review them and add this line to the header above:\n\n${headers[0]}${more}`],
  ];
}

/** Existing parents must be real directories inside the workspace; a link anywhere on the way blocks the file. */
function statusOf(workspace: string, relative: string): InitFile["status"] {
  const parts = relative.split("/");
  for (let i = 1; i <= parts.length; i++) {
    try {
      const stat = fs.lstatSync(path.join(workspace, ...parts.slice(0, i)));
      if (i === parts.length) return "exists";
      if (!stat.isDirectory()) return "blocked";
    } catch (error) {
      return absent(error) ? "missing" : "blocked";
    }
  }
  return "blocked";
}

/** Checks the project's manifests suggest, for `/rules list`. */
export function proposedChecks(workspace: string): readonly ProposedCheck[] {
  return inspectManifests(workspace, []).checks.filter((check) => check.kind !== "build");
}

export function planInit(workspace: string): InitPlan {
  const warnings: string[] = [];
  const { checks, globs } = inspectManifests(workspace, warnings);
  const files = [["AGENTS.md", rootTemplate(checks)], ...moduleTemplates(checks, globs)]
    .map(([file, content]) => ({ path: file, content, status: statusOf(workspace, file) }));
  return { checks, globs, files, warnings };
}

/** Creates one file and its missing directories. Never replaces anything: a file that appeared meanwhile stays as it is. */
function createFile(workspace: string, file: InitFile): "created" | "kept" {
  const parts = file.path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const dir = path.join(workspace, ...parts.slice(0, i));
    try { fs.mkdirSync(dir); } catch (error) { if (code(error) !== "EEXIST") throw error; }
    if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${parts.slice(0, i).join("/")} is not a directory`);
  }
  const target = path.join(workspace, ...parts);
  if (fs.realpathSync(path.dirname(target)) !== path.join(fs.realpathSync(workspace), ...parts.slice(0, -1))) throw new Error("the directory is outside the workspace");
  try {
    fs.writeFileSync(target, file.content, { encoding: "utf8", flag: "wx" });
    return "created";
  } catch (error) {
    if (code(error) === "EEXIST") return "kept";
    throw error;
  }
}

export interface InitResult { readonly success: boolean; readonly output: string }

export const INIT_USAGE = "Usage: /init [--preview | --rules]";
const shown = (text: string): string => redactSecrets(text).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, "?");

function preview(plan: InitPlan): string {
  return shown([
    "Preview only: nothing was written or run.",
    "",
    ...(plan.checks.length ? ["Commands found in this project:", ...plan.checks.map((check) => `  ${LABEL[check.kind].padEnd(5)} ${check.command}  (${check.sources.join(", ")})`)] : ["No build or test commands were found in Cargo.toml or package.json."]),
    ...plan.warnings.map((warning) => `! ${warning}`),
    ...plan.files.flatMap((file) => file.status === "missing"
      ? ["", `--- ${file.path} (new)`, file.content.trimEnd()]
      : ["", `--- ${file.path} (${file.status === "exists" ? "exists, will be kept" : "blocked: a parent is a link or cannot be read"})`]),
    "",
    "Create the missing files with /init --rules.",
    "Personal rules go in AGENTS.local.md, which is read only when Git ignores it. Add `/AGENTS.local.md` to .gitignore for everyone, or to .git/info/exclude for this clone only.",
  ].join("\n"));
}

export function executeInitCommand(args: string, options: { readonly workspace: string; readonly trusted: boolean; readonly readOnly: boolean }): InitResult {
  const mode = args.trim();
  if (mode !== "" && mode !== "--preview" && mode !== "--rules") return { success: false, output: INIT_USAGE };
  if (mode === "--preview") return { success: true, output: preview(planInit(options.workspace)) };
  if (options.readOnly) return { success: false, output: "This session is read-only, so /init cannot create files. /init --preview still works." };
  if (!options.trusted) return { success: false, output: "This folder is not trusted, so /init did not create files in it. Trust it with `nexus trust`, or look first with /init --preview." };
  const plan = planInit(options.workspace);
  let success = true;
  const lines = plan.files.filter((file) => mode === "--rules" || file.path === "AGENTS.md").map((file) => {
    if (file.status === "exists") return `kept     ${file.path} (already exists)`;
    try {
      if (file.status === "blocked") throw new Error("a parent directory is a link or cannot be read");
      return createFile(options.workspace, file) === "created" ? `created  ${file.path}` : `kept     ${file.path} (already exists)`;
    } catch (error) {
      success = false;
      return `failed   ${file.path}: ${error instanceof Error ? error.message : String(error)}`;
    }
  });
  if (mode === "" && plan.files.some((file) => file.path !== "AGENTS.md" && file.status === "missing")) lines.push("", "Rule files for development and tests are available: see /init --preview, create them with /init --rules.");
  return { success, output: shown(lines.join("\n")) };
}
