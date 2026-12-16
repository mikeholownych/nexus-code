// Stable promotion check (ACCEPTANCE §1.1 stage 5): the stable-version commit must equal the accepted RC commit plus
// nothing but the synchronized version change. Usage: node scripts/check-version-only-diff.mjs <rc-ref> <stable-ref>
// The expected stable tree is rebuilt from the RC tree by taking the stable root package.json (which may differ from
// the RC's only in "version") and running that RC's scripts/sync-version.mjs; it must match the stable commit exactly.
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [rcRef, stableRef] = process.argv.slice(2);
const fail = (message) => { throw new Error(message); };
process.on("uncaughtException", (error) => { console.error(`check-version-only-diff: ${error.message}`); process.exit(1); });
if (!rcRef || !stableRef) fail("usage: check-version-only-diff.mjs <rc-ref> <stable-ref>");
const git = (...argv) => execFileSync("git", argv, { encoding: "utf8" }).trim();
// The checker may run from a copy outside the repository (release.yml uses the RC's own copy); sync-version comes
// from the RC worktree either way.
const rc = git("rev-parse", `${rcRef}^{commit}`);
const stable = git("rev-parse", `${stableRef}^{commit}`);
if (git("rev-list", "--parents", "-n", "1", stable).split(" ").slice(1).join(" ") !== rc) fail(`stable ${stable} is not a single commit directly on RC ${rc}`);

const rcPackageText = execFileSync("git", ["show", `${rc}:package.json`], { encoding: "utf8" });
const rcPackage = JSON.parse(rcPackageText);
const stablePackageText = execFileSync("git", ["show", `${stable}:package.json`], { encoding: "utf8" });
const stablePackage = JSON.parse(stablePackageText);
const numeric = "(?:0|[1-9]\\d*)";
const stableVersion = new RegExp(`^(${numeric}\\.${numeric}\\.${numeric})$`).exec(stablePackage.version);
if (!stableVersion) fail(`stable version '${stablePackage.version}' is not a stable SemVer`);
const rcVersion = new RegExp(`^(${numeric}\\.${numeric}\\.${numeric})-rc\\.${numeric}$`).exec(rcPackage.version);
if (!rcVersion) fail(`RC version '${rcPackage.version}' is not a release-candidate SemVer`);
if (stableVersion?.[1] !== rcVersion[1]) fail(`stable version ${stablePackage.version} does not match RC ${rcPackage.version}`);
if (!isDeepStrictEqual({ ...rcPackage, version: null }, { ...stablePackage, version: null })) fail("root package.json changes more than its version");
// Text, not just parsed value: no reordering, whitespace or duplicate keys beyond the one version string.
const versionField = (version) => new RegExp(`("version"\\s*:\\s*)"${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`);
if (rcPackageText.replace(versionField(rcPackage.version), `$1"${stablePackage.version}"`) !== stablePackageText) fail("root package.json text changes more than its version string");

const work = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-version-diff-"));
try {
  git("worktree", "add", "-q", "--detach", work, rc);
  const sync = (...args) => execFileSync(process.execPath, [path.join(work, "scripts/sync-version.mjs"), ...args], { cwd: work, stdio: "pipe" });
  sync("--check", "--tag", "v" + rcPackage.version);
  fs.writeFileSync(path.join(work, "package.json"), stablePackageText);
  sync();
  sync("--check", "--tag", "v" + stablePackage.version);
  const differing = execFileSync("git", ["diff", "--name-only", stable], { cwd: work, encoding: "utf8" }).trim();
  if (differing) fail(`stable commit differs from RC + sync-version ${stablePackage.version} in: ${differing.split("\n").join(", ")}`);
  const changed = git("diff", "--name-only", rc, stable).split("\n").filter(Boolean);
  console.log(`version-only: ${stable} = ${rc} + v${stablePackage.version} (${changed.join(", ")})`);
} finally {
  try { git("worktree", "remove", "--force", work); } catch { fs.rmSync(work, { recursive: true, force: true }); }
}
