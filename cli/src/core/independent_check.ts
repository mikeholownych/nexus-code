/**
 * Whether a passing verifier run is independent evidence of a change (VERIFIED), or only shows nothing broke
 * (REGRESSION_FREE). Rule (accepted 2026-10-13 after the eval pilot's false VERIFIED): a discovered verifier counts as
 * independent only when tests that existed before the change, unmodified, failed before it and pass after it —
 * fail-before / pass-after. Tests the agent wrote or edited in the same change cannot catch its own misreading of the
 * specification, so they never make a change VERIFIED on their own. (An operator-configured verifier is the operator's
 * own check and is handled by the caller.)
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  discoverWorkspaceTestFiles,
  MAX_TEST_BYTES,
  SKIP_DIRS,
  workspaceRuntimeFiles,
} from "../tester.js";

/** The workspace's verifier run and test files right before the first edit of the current unverified change. */
export interface ChangeBaseline {
  command: string;
  /** The verifier failed (or timed out) before the change. */
  failed: boolean;
  /** Test files then (workspace-relative path → content); null when discovery was incomplete or one was too large to keep. */
  tests: Map<string, string> | null;
  /** Verifier configuration and local runner scripts before the change; null means independence is unprovable. */
  verifier: Map<string, string> | null;
  /**
   * Set only when a trusted baseline was captured and its verifier definition could not be bound then (e.g. a local
   * node_modules tree). Memory-only: a recovered baseline is never trusted. Its pass is regression evidence at most.
   */
  verifierUnbindableReason?: string;
  /**
   * Bound files that only tests import, when the workspace had no product entry point to classify them by. Memory-only:
   * without it (a recovered baseline) a change to them is refused like any other verifier change.
   */
  unclassifiedTestImports?: ReadonlySet<string>;
  /** Operator-declared product scope captured before candidate edits; absent scope cannot establish VERIFIED. */
  trustedDeliverables: string[];
  /** Exact verifier definition accepted after TDD RED; it is an allowlist for GREEN, never independent evidence. */
  tddRedVerifier?: Map<string, string>;
  /** Exact contents of tests authored during RED; these must remain unchanged and never enter the pre-change test set. */
  tddRedTests?: Map<string, string>;
  at: string;
}

export function trustedDeliverablesFromBaseline(
  baseline: ChangeBaseline | null | undefined,
): ReadonlySet<string> {
  return new Set(baseline?.trustedDeliverables ?? []);
}

export interface Independence {
  independent: boolean;
  detail: string;
}

/** Commands whose acceptance behavior can be redirected by workspace files and therefore needs a pre-turn snapshot. */
export function requiresWorkspaceVerifierDefinitionBinding(
  command: string,
): boolean {
  const normalized = command.trim();
  return (
    // Arbitrary shell `-c` programs can resolve scripts and test definitions
    // from the workspace. They are intentionally unsupported by the bounded
    // snapshot grammar, so the caller must reject them rather than trust output.
    /\b(?:bash|sh|zsh|dash|ksh)\s+(?:-[A-Za-z]*c|--command)\b/.test(
      normalized,
    ) ||
    // Match runner invocations anywhere, including wrappers such as `env npm test`
    // and `bash -c 'npm test'`. Unrecognized wrappers deliberately cannot be
    // snapshotted and therefore fail closed at completion.
    /\b(?:npm|pnpm|yarn)\s+(?:(?:--prefix|--dir)(?:=|\s+)[^\s]+\s+)?(?:(?:run|run-script)\s+)?test\b/.test(
      normalized,
    ) ||
    /\bmake\s+test\b|\bcargo\s+test\b|\bpytest\b|\bpython\d?(?:\.\d+)?\s+-m\s+(?:pytest|unittest)\b|\bgo\s+test\b|\b(?:bun|deno)\s+test\b|\btsx\s+--test\b/.test(
      normalized,
    ) ||
    /\bnode\s+--test\b/.test(normalized) ||
    // Direct interpreter scripts can be workspace files even when they have
    // no path separator or extension (`node verify`, `sh check`).
    /\b(?:node|python\d?(?:\.\d+)?|bash|sh)\s+(?!-)[^\s;&|]+/.test(
      normalized,
    ) ||
    /\b(?:node|python\d?(?:\.\d+)?|bash|sh)\s+(?:\.\.?\/|[\w.-]+\/)[\w./-]+\.(?:mjs|cjs|js|ts|tsx|py|sh)\b/.test(
      normalized,
    ) ||
    /^(?:(?:\.\.?\/)|[A-Za-z0-9_.-]+\/|(?:node|python\d?(?:\.\d+)?|bash|sh)\s+\S+\.(?:mjs|cjs|js|ts|tsx|py|sh))(?:\s|$)/.test(
      normalized,
    )
  );
}

/** The verifier definition and, when it cannot be bound, why in plain language. */
export function snapshotVerifierDefinitionWithReason(
  workspace: string,
  command: string,
  trustedDeliverables: readonly string[] = [],
  testSupportFiles?: Set<string>,
  unclassifiedTestImports?: Set<string>,
): { verifier: Map<string, string> } | { verifier: null; reason: string } {
  const why: { reason?: string } = {};
  const verifier = snapshotVerifierDefinition(workspace, command, trustedDeliverables, why, testSupportFiles, unclassifiedTestImports);
  return verifier ? { verifier } : { verifier: null, reason: why.reason ?? "it has too many or unsupported references" };
}

/**
 * An inline program (`bash -c`, `python -c`, `node -e`, `perl -e`, `ruby -e`) can run any script the candidate rewrote, so
 * it is never accepted unbound. Only the interpreter's own options count: scanning stops at the first script, module or
 * `--test` argument, so `pytest -c ini`, `python -m pytest -p x` and `./t.sh -c ci` are ordinary verifiers.
 */
export function isInlineProgramVerifier(command: string): boolean {
  return command.slice(0, 512).split(/&&|\|\||[;|]/).some((segment) => {
    const tokens = segment.trim().split(/\s+/);
    let index = 0;
    if (tokens[0] === "env" || tokens[0].endsWith("/env")) {
      index = 1;
      while (index < tokens.length && (tokens[index].includes("=") || tokens[index].startsWith("-"))) {
        index += tokens[index] === "-u" || tokens[index] === "-C" || tokens[index] === "-S" ? 2 : 1;
      }
    }
    const program = (tokens[index] ?? "").slice((tokens[index] ?? "").lastIndexOf("/") + 1);
    const options = tokens.slice(index + 1);
    const cluster = (option: string) => option.length > 1 && option.startsWith("-") && !option.startsWith("--") && /^-[A-Za-z]+$/.test(option);
    const scan = (inline: (option: string, rest: number) => boolean, withArgument: readonly string[], stop: (option: string) => boolean = () => false): boolean => {
      for (let n = 0; n < options.length; n++) {
        const option = options[n];
        if (!option.startsWith("-") && !option.startsWith("+")) return false;
        if (stop(option)) return false;
        if (inline(option, options.length - n - 1)) return true;
        if (withArgument.includes(option)) n++;
      }
      return false;
    };
    if (program === "sh" || program === "bash" || program === "zsh" || program === "dash" || program === "ksh") {
      return scan((o) => o === "--command" || (cluster(o) && o.includes("c")), ["-o", "+o", "--rcfile", "--init-file"]);
    }
    if (program.startsWith("python")) {
      return scan((o, rest) => cluster(o) && o.endsWith("c") && rest > 0, ["-W", "-X"], (o) => o === "-m");
    }
    if (program === "node") {
      return scan((o) => o === "--eval" || o === "--print" || o.startsWith("--eval=") || o.startsWith("--print=") || o === "-e" || o === "-p" || o === "-pe" || o === "-ep", ["-r", "--require", "--import", "--loader", "--experimental-loader"], (o) => o === "--test" || o.startsWith("--test-"));
    }
    if (program === "perl" || program === "ruby") return scan((o) => cluster(o) && o.endsWith("e"), ["-I", "-r"]);
    return false;
  });
}

/** A test-file snapshot and the reason it could not be taken, if any. Bytes stay raw so callers can hash them exactly. */
export interface WorkspaceTestSnapshot {
  files: Map<string, Buffer> | null;
  problem?: string;
}

/**
 * Extract the explicit target `.py` path from an unambiguous single-file Python test command
 * (`python3 <file.py>` or `python3 -m unittest <file.py>` with only benign verbosity/buffering flags).
 * Shell chaining, inline `-c`, discovery modes, and unrecognized flags return null and fail closed.
 */
export function extractExplicitPythonTestTarget(command?: string): string | null {
  if (!command) return null;
  const trimmed = command.trim();
  if (!trimmed || /[;&|`$<>]/.test(trimmed) || isInlineProgramVerifier(trimmed)) return null;
  const unittestMatch = trimmed.match(
    /^python(?:\d+(?:\.\d+)?)?\s+-m\s+unittest\s+(?:"([^"]+\.py)"|'([^']+\.py)'|([^\s-][^\s]*\.py))(?:\s+(?:-[vfbq]|--verbose|--failfast|--buffer|--quiet))*\s*$/,
  );
  if (unittestMatch) {
    const target = unittestMatch[1] ?? unittestMatch[2] ?? unittestMatch[3];
    return target && target !== "discover" ? target : null;
  }
  const directMatch = trimmed.match(
    /^python(?:\d+(?:\.\d+)?)?\s+(?:"([^"]+\.py)"|'([^']+\.py)'|([^\s-][^\s]*\.py))(?:\s+(?:-[vfbq]|--verbose|--failfast|--buffer|--quiet))*\s*$/,
  );
  if (directMatch) {
    return directMatch[1] ?? directMatch[2] ?? directMatch[3] ?? null;
  }
  return null;
}

/**
 * Read the discoverable test files as raw bytes. Discovery that cannot cover the workspace, an oversized file and an
 * unreadable file all fail closed with a named reason: callers deciding VERIFIED must not treat a subset as the oracle.
 * When `verifierCommand` targets an explicit single-file Python test script, snapshot that exact verified file so large
 * monorepos with unrelated deep fixtures can still bind the explicit test oracle without weakening anti-tamper checks.
 */
export function readWorkspaceTestSnapshot(
  workspace: string,
  limit?: number,
  verifierCommand?: string,
): WorkspaceTestSnapshot {
  const root = path.resolve(workspace);
  const explicitPythonTarget = extractExplicitPythonTestTarget(verifierCommand);
  if (explicitPythonTarget) {
    const absolute = path.resolve(root, explicitPythonTarget);
    if (!absolute.startsWith(`${root}${path.sep}`)) {
      return { files: null, problem: "the explicit verifier test file leaves the workspace" };
    }
    try {
      const linkStat = fs.lstatSync(absolute);
      const real = fs.realpathSync(absolute);
      if (linkStat.isSymbolicLink() || !real.startsWith(`${root}${path.sep}`)) {
        return { files: null, problem: "the explicit verifier test file is a symlink or leaves the workspace" };
      }
      const stat = fs.statSync(absolute);
      if (!stat.isFile() || stat.size > MAX_TEST_BYTES) {
        return { files: null, problem: "the explicit verifier test file is not a regular file or exceeds the snapshot limit" };
      }
      const files = new Map<string, Buffer>();
      files.set(path.relative(root, absolute), fs.readFileSync(absolute));
      return { files };
    } catch {
      return { files: null, problem: "the explicit verifier test file could not be read to compute a digest" };
    }
  }
  const discovery = discoverWorkspaceTestFiles(root, limit);
  if (!discovery.complete) return { files: null, problem: "workspace test files could not be completely discovered, so the test oracle boundary is unknown" };
  const files = new Map<string, Buffer>();
  try {
    for (const file of discovery.files) {
      if (fs.statSync(file).size > MAX_TEST_BYTES) return { files: null, problem: "a workspace test file could not be hashed because it is larger than the snapshot limit" };
      files.set(path.relative(root, file), fs.readFileSync(file));
    }
  } catch {
    return { files: null, problem: "workspace test files could not be read to compute a digest" };
  }
  return { files };
}

export function snapshotTests(
  workspace: string,
  limit?: number,
  verifierCommand?: string,
): Map<string, string> | null {
  const snapshot = readWorkspaceTestSnapshot(workspace, limit, verifierCommand);
  if (!snapshot.files) return null;
  const tests = new Map<string, string>();
  for (const [file, bytes] of snapshot.files) tests.set(file, bytes.toString("utf8"));
  return tests;
}

function runtimeDefinitionFiles(workspace: string): string[] | null {
  const root = path.resolve(workspace);
  const found: string[] = [];
  const walk = (directory: string, depth: number): boolean => {
    if (depth > 5 || found.length >= 128) return false;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      if (["node_modules", ".git", "dist", "build"].includes(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!walk(absolute, depth + 1)) return false;
      } else if (entry.isFile() && (entry.name === "package.json" || /^tsconfig(?:\.[^/]+)?\.json$/.test(entry.name))) {
        found.push(path.relative(root, absolute).replace(/\\/g, "/"));
        if (found.length > 128) return false;
      }
    }
    return true;
  };
  return walk(root, 0) ? found.sort() : null;
}

/**
 * Files which define a discovered verifier. A passing summary is candidate-controlled output, so it can only
 * contribute to an independent judgement when the command definition that produced it is unchanged. The bounded
 * list covers the repository's supported verifier entry points and local scripts named by their configuration.
 * Unknown verifier commands fail closed rather than treating their output as independently authenticated.
 */
export function snapshotVerifierDefinition(
  workspace: string,
  command: string,
  trustedDeliverables: readonly string[] = [],
  why?: { reason?: string },
  testSupportFiles?: Set<string>,
  unclassifiedTestImports?: Set<string>,
): Map<string, string> | null {
  const root = path.resolve(workspace);
  const note = (reason: string): false => {
    if (why && !why.reason) why.reason = reason;
    return false;
  };
  const baselineProductFiles = workspaceRuntimeFiles(root);
  const trustedSet = new Set(trustedDeliverables);
  const files = new Set<string>();
  const absentPaths = new Set<string>();
  const add = (relative: string) => {
    const absolute = path.resolve(root, relative);
    if (!absolute.startsWith(`${root}${path.sep}`)) return note("it references a path outside the workspace");
    try {
      const linkStat = fs.lstatSync(absolute);
      const real = fs.realpathSync(absolute);
      if (linkStat.isSymbolicLink() || !real.startsWith(`${root}${path.sep}`))
        return note(`${relative} is a symlink or leaves the workspace`);
      const stat = fs.statSync(absolute);
      if (!stat.isFile() || stat.size > MAX_TEST_BYTES) return note(`${relative} is not a regular file or is too large`);
      files.add(path.relative(root, absolute));
      return true;
    } catch {
      return note(`${relative} is missing or unreadable`);
    }
  };
  const scanReferences = (text: string, base: string, pending: string[]) => {
    const pattern =
      /(?:^|[\s"'=])((?:\.\.?\/|[\w.-]+\/)[\w./@+-]+|[\w.@+-]+\.(?:mjs|cjs|js|ts|tsx|sh|bash|py|ps1))(?=$|[\s"'*])/gm;
    for (const match of text.matchAll(pattern)) {
      const candidate = match[1].replace(/^\.\//, "");
      const resolved = path.resolve(base, candidate);
      if (!resolved.startsWith(`${root}${path.sep}`)) return note("it references a path outside the workspace");
      if (fs.existsSync(resolved)) pending.push(resolved);
      else absentPaths.add(path.relative(root, resolved));
    }
    return true;
  };
  const addScriptReferences = (text: string, base = root) => {
    const pending: string[] = [];
    const discovery = discoverWorkspaceTestFiles(root);
    if (!discovery.complete) return note("the workspace test-file set could not be completely discovered");
    const baselineTestFiles = new Set(
      discovery.files.map((file) =>
        path.relative(root, file).replace(/\\/g, "/"),
      ),
    );
    if (!scanReferences(text, base, pending)) return false;
    // Bare script arguments are paths to Node/Python/shell interpreters even
    // without a slash or extension (`node verify`, `sh ci-check`). Bind or
    // absence-track only arguments in this interpreter position; arbitrary
    // bare command names remain operator/system command resolution.
    const interpreterScript =
      /(?:^|[\s;&|])(?:node|python\d?(?:\.\d+)?|bash|sh)\s+([^\s;&|]+)/g;
    for (const match of text.matchAll(interpreterScript)) {
      const script = match[1].replace(/^["']|["']$/g, "");
      if (script.startsWith("-")) continue;
      const resolved = path.resolve(base, script);
      if (!resolved.startsWith(`${root}${path.sep}`)) return note("it references a path outside the workspace");
      if (fs.existsSync(resolved)) pending.push(resolved);
      else absentPaths.add(path.relative(root, resolved));
    }
    const visited = new Set<string>();
    while (pending.length) {
      const file = pending.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const relative = path.relative(root, file).replace(/\\/g, "/");
      if (baselineTestFiles.has(relative)) {
        // Test bodies are captured separately for fail-before/pass-after
        // adjudication. Following their product imports here would bind the
        // implementation under test as part of the verifier definition and
        // reject every legitimate product edit as verifier drift.
        files.add(
          "\0test-file-set:" + JSON.stringify([...baselineTestFiles].sort()),
        );
        continue;
      }
      if (visited.size > 128) return note("it references more than 128 files");
      if (!add(path.relative(root, file))) return false;
      const contents = fs.readFileSync(file, "utf8");
      if (!scanReferences(contents, path.dirname(file), pending)) return false;
    }
    return true;
  };
  const addLocalDependencyBoundaries = (start: string) => {
    for (
      let current = path.resolve(start);
      current.startsWith(root);
      current = path.dirname(current)
    ) {
      const dependencies = path.join(current, "node_modules");
      if (fs.existsSync(dependencies)) return note("the workspace has a local node_modules directory");
      absentPaths.add(path.relative(root, dependencies));
      if (current === root) break;
    }
    return true;
  };
  const addTestSupportDependencies = (testFile: string): boolean => {
    const pending = [testFile];
    const visited = new Set<string>();
    const extensions = [
      "",
      ".js",
      ".cjs",
      ".mjs",
      ".ts",
      ".tsx",
      ".jsx",
      ".json",
    ];
    while (pending.length) {
      const current = pending.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      if (visited.size > 256) return note("a test imports more than 256 local files");
      let text: string;
      try {
        text = fs.readFileSync(current, "utf8");
      } catch {
        return note(`${path.relative(root, current)} is unreadable`);
      }
      const specifiers = new Set<string>();
      const importPattern =
        /(?:\bfrom\s*|\bimport\s*\(|\brequire\s*\()\s*["']([^"']+)["']|(?:^|[;\n])\s*import\s*["']([^"']+)["']/gm;
      for (const match of text.matchAll(importPattern)) {
        const specifier = match[1] ?? match[2];
        if (specifier.startsWith(".")) specifiers.add(specifier);
      }
      for (const specifier of specifiers) {
        const base = path.resolve(path.dirname(current), specifier);
        if (!base.startsWith(`${root}${path.sep}`)) return note("a test imports a path outside the workspace");
        const candidates = new Set<string>();
        if (/\.(?:c|m)?js$/.test(base)) {
          candidates.add(base.replace(/\.(?:c|m)?js$/, ".ts"));
          candidates.add(base.replace(/\.(?:c|m)?js$/, ".tsx"));
        }
        for (const extension of extensions) {
          candidates.add(base + extension);
          for (const indexExtension of extensions.slice(1)) {
            candidates.add(
              path.join(base + extension, `index${indexExtension}`),
            );
          }
        }
        const existing = [...candidates].filter((candidate) => {
          try {
            return fs.statSync(candidate).isFile();
          } catch {
            return false;
          }
        });
        const supportRelative = path.relative(root, base);
        const normalizedSupport = supportRelative.replace(/\\/g, "/");
        const supportReference = trustedSet.size > 0
          ? !trustedSet.has(normalizedSupport)
          : !baselineProductFiles.has(normalizedSupport);
        if (existing.length === 0) {
          if (supportReference) {
            absentPaths.add(path.relative(root, base));
          }
          continue;
        }
        if (existing.length > 1) return note(`a test import (${normalizedSupport}) is ambiguous`);
        const dependency = existing[0];
        const relative = path.relative(root, dependency);
        const normalizedDependency = relative.replace(/\\/g, "/");
        if (trustedSet.size > 0
          ? trustedSet.has(normalizedDependency)
          : baselineProductFiles.has(normalizedDependency)) continue;
        if (!add(relative)) return false;
        testSupportFiles?.add(normalizedDependency);
        pending.push(dependency);
      }
    }
    return true;
  };
  const addNpmDefinition = (prefix?: string): boolean => {
    const packageFile = path.join(prefix ?? ".", "package.json");
    if (!add(packageFile)) return false;
    const packageRoot = path.resolve(root, path.dirname(packageFile));
    // A lockfile describes intended packages, not the bytes in mutable node_modules. Until a trusted immutable
    // dependency runner is available, local npm dependencies cannot establish independent verification.
    // Bind their absence too, so a candidate cannot add a fake .bin launcher after the baseline.
    if (!addLocalDependencyBoundaries(packageRoot)) return false;
    const npmrc = path.join(path.dirname(packageFile), ".npmrc");
    if (fs.existsSync(path.join(root, npmrc))) {
      const npmrcPath = path.resolve(root, npmrc);
      if (!npmrcPath.startsWith(`${root}${path.sep}`)) return note(".npmrc is outside the workspace");
      let npmrcContents: string;
      try {
        const stat = fs.lstatSync(npmrcPath);
        const real = fs.realpathSync(npmrcPath);
        if (
          stat.isSymbolicLink() ||
          !real.startsWith(`${root}${path.sep}`) ||
          !stat.isFile() ||
          stat.size > MAX_TEST_BYTES
        ) return note(".npmrc is a symlink, not a regular file, or too large");
        npmrcContents = fs.readFileSync(npmrcPath, "utf8");
      } catch {
        return note(".npmrc is unreadable");
      }
      // npm auth values may be short, unquoted, and therefore invisible to the
      // generic entropy and assignment redactors. Never copy a credential-bearing
      // npmrc into durable verifier state; the caller will fail closed because
      // this verifier definition cannot be safely bound.
      if (/\b(?:_auth(?:token)?|_password|password|username)\s*(?:=|:)/i.test(npmrcContents)) {
        return note(".npmrc holds credentials");
      }
      if (!add(npmrc)) return false;
    } else {
      absentPaths.add(npmrc);
    }
    let testScript: unknown;
    try {
      testScript = JSON.parse(
        fs.readFileSync(path.join(root, packageFile), "utf8"),
      )?.scripts?.test;
    } catch {
      return note("package.json is not valid JSON");
    }
    if (typeof testScript !== "string" || !testScript.trim()) return note("package.json has no test script");
    if (
      !addScriptReferences(
        testScript,
        path.resolve(root, path.dirname(packageFile)),
      )
    )
      return false;
    for (const lock of [
      "package-lock.json",
      "npm-shrinkwrap.json",
      "pnpm-lock.yaml",
      "yarn.lock",
    ]) {
      const rel = path.join(path.dirname(packageFile), lock);
      if (fs.existsSync(path.join(root, rel)) && !add(rel)) return false;
    }
    return true;
  };
  const addNpmInvocations = (text: string): boolean => {
    const pattern =
      /\b(?:npm|pnpm|yarn)(?:\s+(?:--prefix|--dir)(?:=|\s+)([^\s]+))?\s+(?:(?:run|run-script)\s+)?test\b/g;
    for (const match of text.matchAll(pattern)) {
      // The package script is common to the supported package managers. Its
      // dependency tree is separately required to remain absent or immutable.
      if (!addNpmDefinition(match[1])) return false;
    }
    return true;
  };

  const explicitPythonTest = extractExplicitPythonTestTarget(command);
  if (explicitPythonTest) {
    const relative = (
      path.isAbsolute(explicitPythonTest)
        ? path.relative(root, explicitPythonTest)
        : explicitPythonTest
    ).replace(/\\/g, "/");
    if (!add(relative)) return null;
    const targetAbsolute = path.resolve(root, relative);
    const targetDir = path.dirname(targetAbsolute);
    // Bind or absence-track Python import-hijack points along the script's search path up to workspace root
    // so a candidate cannot shadow stdlib `unittest` or inject `sitecustomize`/`usercustomize`/`__init__`.
    for (let current = targetDir; current === root || current.startsWith(`${root}${path.sep}`); current = path.dirname(current)) {
      const guards = current === root
        ? ["sitecustomize.py", "usercustomize.py", "unittest.py"]
        : ["sitecustomize.py", "usercustomize.py", "unittest.py", "__init__.py"];
      for (const guardName of guards) {
        const guardAbs = path.join(current, guardName);
        const guardRel = path.relative(root, guardAbs).replace(/\\/g, "/");
        if (trustedSet.has(guardRel)) continue;
        if (fs.existsSync(guardAbs)) {
          if (!add(guardRel)) return null;
        } else {
          absentPaths.add(guardRel);
        }
      }
      if (current === root) break;
    }
    // Bind local non-deliverable files referenced by the explicit Python test script (e.g. fixtures/labels).
    const pending: string[] = [];
    const testText = fs.readFileSync(targetAbsolute, "utf8");
    if (!scanReferences(testText, targetDir, pending)) return null;
    if (targetDir !== root && !scanReferences(testText, root, pending)) return null;
    const visited = new Set<string>([targetAbsolute]);
    while (pending.length) {
      const file = pending.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const refRel = path.relative(root, file).replace(/\\/g, "/");
      if (trustedSet.has(refRel)) continue;
      if (visited.size > 128) { note("it references more than 128 files"); return null; }
      if (!add(refRel)) return null;
      const contents = fs.readFileSync(file, "utf8");
      if (!scanReferences(contents, path.dirname(file), pending)) return null;
    }
    const snapshot = new Map<string, string>();
    for (const rel of files) {
      snapshot.set(rel, fs.readFileSync(path.join(root, rel), "utf8"));
    }
    for (const rel of absentPaths) {
      snapshot.set("\0must-remain-absent:" + rel, "");
    }
    return snapshot;
  }

  if (/^npm(?:\s|$)/.test(command)) {
    const prefix = command.match(/--(?:prefix|dir)(?:=|\s+)([^\s]+)/)?.[1];
    if (!addNpmDefinition(prefix)) return null;
    const runtimeDefinitions = runtimeDefinitionFiles(root);
    if (!runtimeDefinitions) { note("the workspace has directories nested deeper than 5 levels, an unreadable directory, or more than 128 package.json/tsconfig files"); return null; }
    for (const relative of runtimeDefinitions) if (!add(relative)) return null;
    files.add("\0runtime-definition-set:" + JSON.stringify(runtimeDefinitions));
    files.add(
      "\0runtime-product-set:" +
        JSON.stringify([...baselineProductFiles].sort()),
    );
  } else if (/^make\s+test(?:\s|$)/.test(command)) {
    const pending = ["Makefile"];
    const seen = new Set<string>();
    let targetFound = false;
    while (pending.length) {
      const rel = pending.pop()!;
      if (seen.has(rel)) continue;
      seen.add(rel);
      if (seen.size > 64) { note("the Makefile includes more than 64 files"); return null; }
      if (!add(rel)) return null;
      const makefile = fs.readFileSync(path.join(root, rel), "utf8");
      if (/^test:/m.test(makefile)) targetFound = true;
      for (const line of makefile.split(/\r?\n/)) {
        const include = line.match(/^\s*(?:-?include|sinclude)\s+(.+)$/);
        if (!include) continue;
        const names = include[1].trim().split(/\s+/);
        // Variable expansion and globs have make semantics this bounded resolver does not emulate.
        if (!names.length || names.some((name) => /[$*?%]/.test(name))) {
          note("a Makefile include uses variables or globs");
          return null;
        }
        for (const name of names) {
          const resolved = path.resolve(root, path.dirname(rel), name);
          if (!resolved.startsWith(root + path.sep) || !fs.existsSync(resolved)) {
            note(`a Makefile include (${name}) cannot be resolved inside the workspace`);
            return null;
          }
          pending.push(path.relative(root, resolved));
        }
      }
      if (
        !addScriptReferences(makefile, path.resolve(root, path.dirname(rel))) ||
        !addNpmInvocations(makefile)
      )
        return null;
    }
    if (!targetFound) { note("the Makefile has no test target"); return null; }
  } else if (/^cargo\s+test(?:\s|$)/.test(command)) {
    const manifest =
      command.match(/--manifest-path\s+([^\s]+)/)?.[1] ?? "Cargo.toml";
    if (!add(manifest)) return null;
    for (const rel of [
      "Cargo.lock",
      path.join(path.dirname(manifest), "Cargo.lock"),
      ".cargo/config",
      ".cargo/config.toml",
    ]) {
      if (fs.existsSync(path.join(root, rel)) && !add(rel)) return null;
    }
  } else if (
    /^(?:pytest|python\d?(?:\.\d+)?\s+-m\s+pytest)(?:\s|$)/.test(command)
  ) {
    const configs = ["pytest.ini", "pyproject.toml", "setup.cfg", "setup.py"];
    const present = configs.filter((rel) =>
      fs.existsSync(path.join(root, rel)),
    );
    if (!present.length) { note("no pytest configuration file was found"); return null; }
    for (const rel of present) if (!add(rel)) return null;
    if (
      !addScriptReferences(
        present
          .map((rel) => fs.readFileSync(path.join(root, rel), "utf8"))
          .join("\n"),
      )
    )
      return null;
  } else if (/^go\s+test(?:\s|$)/.test(command)) {
    if (!add("go.mod")) return null;
    for (const rel of ["go.sum", "vendor/modules.txt"]) {
      if (fs.existsSync(path.join(root, rel)) && !add(rel)) return null;
    }
  } else if (
    /^(?:env\s+-u\s+NODE_TEST_CONTEXT\s+)?node\s+--test(?:\s+\S.*)?$/.test(
      command,
    )
  ) {
    // The accepted nested Node test runner used by the harness. Bind every
    // discovered test file; other wrappers remain unprovable and fail closed.
    const tests = snapshotTests(root);
    if (!tests || tests.size === 0) { note("there are no existing test files to bind, or their set could not be captured completely"); return null; }
    // Test source is separately snapshotted in ChangeBaseline so changed tests
    // can be set aside and the original suite rerun against the code. The
    // verifier-definition boundary binds test membership, not mutable bodies.
    files.add("\0test-file-set:" + JSON.stringify([...tests.keys()].sort()));
  } else {
    const script = command.match(
      /^(?:node|python\d?(?:\.\d+)?|bash|sh)\s+([^\s]+)(?:\s|$)/,
    )?.[1];
    if (!script || script.startsWith("-")) { note("the command shape is not one Nexus can snapshot"); return null; }
    const relative = path.isAbsolute(script)
      ? path.relative(root, script)
      : script;
    if (!add(relative)) return null;
    if (/^(?:node)(?:\s|$)/.test(command.trim())) {
      if (
        !addLocalDependencyBoundaries(
          path.dirname(path.resolve(root, relative)),
        )
      )
        return null;
    }
    if (
      !addScriptReferences(fs.readFileSync(path.join(root, relative), "utf8"))
    )
      return null;
  }

  // Capture the product graph for every supported workspace verifier, not only
  // npm scripts. Operator-configured `node --test` and direct-script commands
  // need the same pre-change source boundary for import-based deliverable proof.
  if (![...files].some((file) => file.startsWith("\0runtime-definition-set:"))) {
    const runtimeDefinitions = runtimeDefinitionFiles(root);
    if (!runtimeDefinitions) { note("the workspace has directories nested deeper than 5 levels, an unreadable directory, or more than 128 package.json/tsconfig files"); return null; }
    for (const relative of runtimeDefinitions) if (!add(relative)) return null;
    files.add("\0runtime-definition-set:" + JSON.stringify(runtimeDefinitions));
  }
  if (![...files].some((file) => file.startsWith("\0runtime-product-set:"))) {
    files.add(
      "\0runtime-product-set:" +
        JSON.stringify([...baselineProductFiles].sort()),
    );
  }

  // Snapshot test imports that are not an explicitly scoped deliverable. This
  // includes dual-use assertion modules even when runtime-reachable; only the
  // operator-declared output paths are allowed to change without invalidating
  // the test oracle boundary.
  const testDiscovery = discoverWorkspaceTestFiles(root);
  if (!testDiscovery.complete) {
    note("the workspace test-file set could not be completely discovered");
    return null;
  }
  const definitionFiles = new Set(files);
  for (const testFile of testDiscovery.files) {
    if (!addTestSupportDependencies(testFile)) return null;
  }
  if (baselineProductFiles.size === 0) {
    for (const file of files) if (!definitionFiles.has(file)) unclassifiedTestImports?.add(file);
  }

  const snapshot = new Map<string, string>();
  for (const rel of files) {
    if (rel.startsWith("\0test-file-set:")) {
      snapshot.set(rel, "");
      continue;
    }
    if (rel.startsWith("\0runtime-definition-set:")) {
      snapshot.set(rel, "");
      continue;
    }
    if (rel.startsWith("\0runtime-product-set:")) {
      snapshot.set(rel, "");
      continue;
    }
    snapshot.set(rel, fs.readFileSync(path.join(root, rel), "utf8"));
  }
  for (const rel of absentPaths)
    snapshot.set("\0must-remain-absent:" + rel, "");
  return snapshot;
}

/** Whether the verifier's configured command, dependencies, or local entry script changed after its baseline. */
export function verifierDefinitionChangedSince(
  workspace: string,
  baseline: ChangeBaseline,
): boolean {
  if (!baseline.verifier || baseline.verifier.size === 0) return true;
  const root = path.resolve(workspace);
  for (const [relative, content] of baseline.verifier) {
    if (relative.startsWith("\0test-file-set:")) {
      // Test bodies and membership may change; their turn-start bytes are
      // captured separately and restored for the independent baseline run.
      continue;
    }
    if (relative.startsWith("\0runtime-definition-set:")) {
      const current = runtimeDefinitionFiles(root);
      if (!current || JSON.stringify(current) !== relative.slice("\0runtime-definition-set:".length)) return true;
      continue;
    }
    // Preserve the turn-start runtime graph as classification authority. Source
    // edits may add valid runtime dependencies, but cannot promote test support
    // into a deliverable during the same verification attempt.
    if (relative.startsWith("\0runtime-product-set:")) continue;
    if (relative.startsWith("\0must-remain-absent:")) {
      const target = path.resolve(
        root,
        relative.slice("\0must-remain-absent:".length),
      );
      if (!target.startsWith(root + path.sep) || fs.existsSync(target))
        return true;
      continue;
    }
    if (relative.startsWith("\0runtime-definition-set:")) continue;
    const absolute = path.resolve(root, relative);
    if (!absolute.startsWith(`${root}${path.sep}`)) return true;
    try {
      const stat = fs.lstatSync(absolute);
      const real = fs.realpathSync(absolute);
      if (
        stat.isSymbolicLink() ||
        !real.startsWith(`${root}${path.sep}`) ||
        !stat.isFile() ||
        fs.readFileSync(absolute, "utf8") !== content
      )
        return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** The bound workspace files (never the internal set markers) whose bytes differ from the baseline or are gone. */
export function changedVerifierDefinitionFiles(workspace: string, baseline: ChangeBaseline): string[] {
  const root = path.resolve(workspace);
  return [...(baseline.verifier ?? [])]
    .filter(([relative, content]) => {
      if (relative.startsWith("\0")) return false;
      try {
        return fs.readFileSync(path.resolve(root, relative), "utf8") !== content;
      } catch {
        return true;
      }
    })
    .map(([relative]) => relative.replace(/\\/g, "/"))
    .sort();
}

/**
 * The detail for a pass when the only verifier inputs that changed are files tests import in a workspace that names no
 * product entry point. Nexus cannot tell the product from an assertion helper there, so the verifier may run but its
 * pass is regression evidence at most (owner decision, 2026-12-26). Any other change returns undefined: refuse it.
 */
export function unclassifiedTestImportChange(workspace: string, baseline: ChangeBaseline): string | undefined {
  const imports = baseline.unclassifiedTestImports;
  if (!baseline.verifier || !imports?.size) return undefined;
  const root = path.resolve(workspace);
  const changed = changedVerifierDefinitionFiles(root, baseline);
  if (!changed.length || !changed.every((file) => imports.has(file))) return undefined;
  for (const file of changed) {
    try {
      const absolute = path.resolve(root, file);
      if (!fs.lstatSync(absolute).isFile() || !fs.realpathSync(absolute).startsWith(`${fs.realpathSync(root)}${path.sep}`)) return undefined;
    } catch {
      return undefined;
    }
  }
  const rest = new Map([...baseline.verifier].filter(([relative]) => !imports.has(relative)));
  if (verifierDefinitionChangedSince(root, { ...baseline, verifier: rest })) return undefined;
  return `the tests import ${nameFiles(changed)}, which this change edits, and no package entry point shows whether that is the product or a test helper; declare the product with --deliverable-file`;
}

function nameFiles(files: readonly string[]): string {
  return files.slice(0, 5).map((file) => JSON.stringify(file)).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
}

/**
 * What to tell the operator when bound files changed. A test's import outside the package's entry points can be the
 * product or an assertion helper; only the operator can say which, so the refusal names the files and the option.
 */
export function describeVerifierDefinitionChange(workspace: string, baseline: ChangeBaseline): string {
  const changed = changedVerifierDefinitionFiles(workspace, baseline);
  if (!changed.length) return "";
  const sourcesOnly = changed.every((file) => /\.(?:[cm]?[jt]sx?|py)$/.test(file));
  return ` Changed: ${nameFiles(changed)}.` + (sourcesOnly
    ? " If these are the product under test, not test helpers or runner scripts, the operator can start the task again with --deliverable-file <path> for each."
    : "");
}

/** Whether the current verifier definition exactly matches the snapshot validated at the TDD RED boundary. */
export function verifierDefinitionMatchesSnapshot(
  workspace: string,
  command: string,
  expected: Map<string, string>,
  trustedDeliverables: readonly string[] = [],
): boolean {
  const current = snapshotVerifierDefinition(workspace, command, trustedDeliverables);
  if (!current) return false;
  const stableEntries = (snapshot: Map<string, string>) =>
    [...snapshot].filter(([relative]) => !relative.startsWith("\0runtime-product-set:")).sort(([a], [b]) => a.localeCompare(b));
  const expectedEntries = stableEntries(expected);
  const currentEntries = stableEntries(current);
  if (currentEntries.length !== expectedEntries.length) return false;
  for (let index = 0; index < expectedEntries.length; index++) {
    const [expectedPath, expectedContent] = expectedEntries[index];
    const [currentPath, currentContent] = currentEntries[index];
    if (currentPath !== expectedPath || currentContent !== expectedContent) return false;
  }
  return true;
}

/** TDD test files are deliberately excluded from ChangeBaseline.tests, so their bytes need a separate exact check. */
export function tddRedTestsMatchSnapshot(
  workspace: string,
  expected: Map<string, string>,
): boolean {
  const root = path.resolve(workspace);
  for (const [relative, content] of expected) {
    const absolute = path.resolve(root, relative);
    if (!absolute.startsWith(`${root}${path.sep}`)) return false;
    try {
      const stat = fs.lstatSync(absolute);
      const real = fs.realpathSync(absolute);
      if (stat.isSymbolicLink() || !real.startsWith(`${root}${path.sep}`) || !stat.isFile()) return false;
      if (fs.readFileSync(absolute, "utf8") !== content) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** A new workspace-local npm dependency tree changes executable resolution after the baseline. */
export function npmDependencyBoundaryChangedSince(
  workspace: string,
  baseline: ChangeBaseline,
): boolean {
  if (!baseline.verifier) return true;
  const root = path.resolve(workspace);
  return [...baseline.verifier.keys()].some((key) => {
    if (!key.startsWith("\0must-remain-absent:")) return false;
    const relative = key.slice("\0must-remain-absent:".length);
    if (path.basename(relative) !== "node_modules") return false;
    return fs.existsSync(path.resolve(root, relative));
  });
}

/** Whether any test file was added, removed or changed since the baseline. */
export function testsChangedSince(
  workspace: string,
  baseline: Map<string, string>,
  verifierCommand?: string,
): boolean {
  const now = snapshotTests(workspace, undefined, verifierCommand);
  if (!now || now.size !== baseline.size) return true;
  for (const [file, content] of now)
    if (baseline.get(file) !== content) return true;
  return false;
}

/** What a passing, deliverable-covering run of `command` shows, given the baseline (no extra run needed). */
export function judgeWithoutCopy(
  workspace: string,
  command: string,
  baseline: ChangeBaseline | null | undefined,
): Independence | "needs-copy" {
  if (!baseline || baseline.command !== command) {
    return {
      independent: false,
      detail: `no run of ${command} before this change was recorded, so nothing shows the tests exercise the change`,
    };
  }
  const verifierChanged = verifierDefinitionChangedSince(workspace, baseline);
  if (!baseline.verifier || baseline.verifier.size === 0) {
    return {
      independent: false,
      detail:
        "the pre-change verifier definition was not captured, so its test summary cannot establish independent evidence",
    };
  }
  const changed =
    !baseline.tests || testsChangedSince(workspace, baseline.tests);
  if (!baseline.failed) {
    return {
      independent: false,
      detail: changed
        ? "the existing tests passed before the change too; the new behaviour is checked only by tests Nexus wrote"
        : "the existing tests passed before the change too, so they do not show the change",
    };
  }
  if (npmDependencyBoundaryChangedSince(workspace, baseline)) {
    return {
      independent: false,
      detail:
        "a workspace-local npm dependency tree appeared after the baseline; its executable and package contents are not independently bound",
    };
  }
  if (!changed && !verifierChanged)
    return {
      independent: true,
      detail: "tests that failed before the change pass after it",
    };
  if (!baseline.tests)
    return {
      independent: false,
      detail:
        "Nexus could not capture the baseline test set completely (a file was too large or discovery was incomplete), so its own test edits cannot be excluded",
    };
  return "needs-copy";
}

const MAX_COPY_FILES = 20_000;

/**
 * A copy of the workspace (dependency and build directories linked, not copied) with the test files as they were at
 * the baseline: tests the change added are removed, tests it edited are restored. Under `.nexus/verify/`, so it stays
 * inside the workspace's sandbox. Returns null when the workspace is too large to copy.
 */
export function prepareBaselineTestsCopy(
  workspace: string,
  tests: Map<string, string>,
  verifier: Map<string, string>,
): string | null {
  const root = path.resolve(workspace);
  const dir = path.join(root, ".nexus", "verify", randomUUID());
  let files = 0;
  const copy = (from: string, to: string): boolean => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (from === root && entry.name === ".nexus") continue;
      if (
        entry.isDirectory() &&
        SKIP_DIRS.has(entry.name) &&
        entry.name !== ".git"
      ) {
        fs.symlinkSync(src, dst, "dir");
      } else if (entry.isDirectory()) {
        if (entry.name === ".git") continue;
        if (!copy(src, dst)) return false;
      } else if (entry.isSymbolicLink()) {
        let realTarget: string;
        let targetIsDirectory: boolean;
        try {
          realTarget = fs.realpathSync(src);
          targetIsDirectory = fs.statSync(src).isDirectory();
        } catch {
          return false;
        }
        const relativeTarget = path.relative(root, realTarget);
        if (
          relativeTarget === ".." ||
          relativeTarget.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relativeTarget)
        )
          return false;
        if (++files > MAX_COPY_FILES) return false;
        const linkTarget = fs.readlinkSync(src);
        const rebasedTarget = path.isAbsolute(linkTarget)
          ? path.join(dir, path.relative(root, realTarget))
          : linkTarget;
        fs.symlinkSync(rebasedTarget, dst, targetIsDirectory ? "dir" : "file");
      } else if (entry.isFile()) {
        if (++files > MAX_COPY_FILES) return false;
        fs.copyFileSync(src, dst);
      }
    }
    return true;
  };
  try {
    if (!copy(root, dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      return null;
    }
    const copiedTestDiscovery = discoverWorkspaceTestFiles(dir);
    if (!copiedTestDiscovery.complete) {
      fs.rmSync(dir, { recursive: true, force: true });
      return null;
    }
    for (const file of copiedTestDiscovery.files) {
      if (!tests.has(path.relative(dir, file)))
        fs.rmSync(file, { force: true });
    }
    for (const [rel, content] of tests) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    for (const [rel, content] of verifier) {
    if (
      rel.startsWith("\0runtime-definition-set:") ||
      rel.startsWith("\0runtime-product-set:")
    ) continue;
      if (rel.startsWith("\0must-remain-absent:")) {
        const absent = rel.slice("\0must-remain-absent:".length);
        const destination = path.resolve(dir, absent);
        if (!destination.startsWith(dir + path.sep))
          throw new Error("verifier absence path escaped workspace");
        if (
          path.basename(absent) === "node_modules" &&
          fs.existsSync(destination)
        )
          throw new Error("mutable npm dependencies appeared after baseline");
        fs.rmSync(destination, { recursive: true, force: true });
        continue;
      }
      const destination = path.resolve(dir, rel);
      if (!destination.startsWith(`${dir}${path.sep}`))
        throw new Error("verifier path escaped workspace");
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, content);
    }
    return dir;
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    return null;
  }
}
