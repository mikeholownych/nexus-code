import os from "node:os";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The installer is a shell script, so its guardrails are checked at source level
// here and exercised end-to-end by scripts/installer-smoke.sh. Source checks catch
// a guard being moved after the first mutating command or a trap reset dropping
// the conventional signal exit codes; the smoke script covers the live paths.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const source = fs.readFileSync(path.join(root, "install.sh"), "utf8");
const lines = source.split("\n").map((line) => line.trim());

const indexOf = (needle: string) => {
  const index = lines.findIndex((line) => line.includes(needle));
  assert.ok(index >= 0, `install.sh contains: ${needle}`);
  return index;
};
const has = (needle: string) => lines.some((line) => line.includes(needle));
const block = (start: string, end: string) => {
  const from = indexOf(start);
  const to = lines.indexOf(end, from + 1);
  assert.ok(to > from, `install.sh block ends with: ${end}`);
  return lines.slice(from, to + 1).join("\n");
};

test("installer refuses sudo from a user's shell unless explicitly opted in", () => {
  const guard = indexOf('[ "$(id -u)" -eq 0 ]');
  assert.ok(guard < indexOf("mktemp -d"), "sudo guard runs before the installer creates any temporary state");
  assert.ok(lines.slice(guard, guard + 8).some((line) => line.includes('[ -n "${SUDO_USER:-}" ]')));
  assert.ok(lines.slice(guard, guard + 8).some((line) => line.includes('"$SUDO_USER" != "root"')));
  assert.ok(lines.slice(guard, guard + 8).some((line) => line.includes('${NEXUS_INSTALL_ALLOW_SUDO:-0}') || line.includes('${NEXUS_INSTALL_ALLOW_SUDO:-}')));
  assert.ok(has("Nexus installs into your home directory"));
});

test("installer uses shell-conventional exit codes for SIGINT and SIGTERM", () => {
  assert.ok(has("exit_on_int() { trap - INT; exit 130; }"));
  assert.ok(has("exit_on_term() { trap - TERM; exit 143; }"));
  assert.ok(lines.filter((line) => line.startsWith("arm_signal_exits")).length >= 5, "signal exits are re-armed after every trap reset");
  assert.ok(!has("trap cleanup EXIT HUP INT TERM"), "cleanup traps no longer overwrite the signal exit traps");
  assert.ok(!has("trap api_cleanup EXIT HUP INT TERM"));
  const api = indexOf("trap 'api_cleanup; release_install_lock' EXIT");
  const reset = lines.indexOf("trap release_install_lock EXIT", api + 1);
  const archive = indexOf("trap 'cleanup; release_install_lock' EXIT");
  assert.ok(api < reset && reset < archive, "finishing API lookup retains installer ownership");
  for (const trap of [api, reset, archive]) assert.equal(lines[trap + 1], "arm_signal_exits");
  assert.ok(has("trap 'exit 129' HUP"));
});

test("installer reads an upgrade journal without modifying it and refuses pending states", () => {
  const guard = block('UPGRADE_JOURNAL="$PREFIX/lib/nexus/.upgrade-journal.json"', "fi");
  assert.ok(guard.includes("fs.lstatSync(file).isFile()"));
  assert.ok(guard.includes("fs.realpathSync(file) !== path.resolve(file)"), "redirected journals fail closed");
  assert.ok(guard.includes('["idle", "complete", "rolled_back"].includes(state)'));
  assert.ok(guard.includes('process.stdout.write('), "only a whitelisted state is echoed to the shell");
  assert.ok(!/writeFile|appendFile|unlink|mkdir|rename/.test(guard), "journal inspection is read-only");
  assert.ok(has("pending upgrade journal"));
  assert.ok(indexOf("UPGRADE_JOURNAL=") < indexOf("mktemp -d"), "journal guard runs before downloads or installs");
});

test("GITHUB_TOKEN is used only for the real GitHub API and is never echoed", () => {
  const api = block('API_BASE=${NEXUS_RELEASES_API:-', "fi");
  assert.ok(api.includes('API_AUTH="Bearer $GITHUB_TOKEN"'));
  assert.ok(api.includes('[ -z "${NEXUS_RELEASES_API:-}" ]'), "a custom release API never receives the caller's token");
  assert.ok(has('-H "Authorization: $API_AUTH"'));
  assert.ok(lines.filter((line) => line.includes("api_get -")).length >= 2, "both release lookups use the authenticated helper");
  assert.ok(!lines.some((line) => /printf|echo/.test(line) && line.includes("$GITHUB_TOKEN")), "token value is never printed");
  assert.ok(has("set GITHUB_TOKEN when using GitHub's API"));
});

test("existing package verification and unmanaged-path refusals remain in place", () => {
  assert.ok(has('sha256sum "$LOCAL_ARCHIVE"'), "the archive digest is computed before install");
  assert.ok(has("SHA-256 verification failed"), "a checksum mismatch fails closed");
  assert.ok(has('"$TRUSTED_GH" attestation verify "$LOCAL_ARCHIVE"'));
  assert.ok(has('(cd "$VERSION_DIR" && sha256sum --check --status MANIFEST.sha256'));
  assert.ok(has("points outside the Nexus installation"));
  assert.ok(has("exists and is not a symlink"));
});

// Run each profile twice from outside the install directory. Keep the payload
// deliberately small so these controls are offline even without a release build.
for (const [shell, mode] of [["bash", "default"], ["bash", "env"], ["zsh", "split"], ["fish", "equals"]] as const) {
  test(`DR30 resolves ${mode} prefix for ${shell} and GitHub PATH`, (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "prefix-"));
    try {
      const home = path.join(base, "home");
      fs.mkdirSync(home);
      const profile = path.join(home, shell === "fish" ? ".config/fish/config.fish" : shell === "bash" ? ".bashrc" : ".zshrc");
      fs.mkdirSync(path.dirname(profile), { recursive: true });
      fs.writeFileSync(profile, "# fixture\n");
      const relative = "local one's $cash [literal] \\bin";
      const prefix = mode === "default" ? path.join(home, ".local") : path.join(base, relative);
      const binary = path.join(base, "payload");
      fs.writeFileSync(binary, "#!/bin/sh\necho selected\n");
      const githubPath = path.join(base, "github-path");
      const env = { ...process.env, HOME: home, SHELL: shell, ZDOTDIR: home, XDG_CONFIG_HOME: path.join(home, ".config"),
        NEXUS_PREFIX: mode === "default" ? "" : mode === "env" ? relative : path.join(base, "wrong"),
        GITHUB_ACTIONS: "true", GITHUB_PATH: githubPath };
      const args = mode === "split" ? ["--prefix", relative] : mode === "equals" ? ["--prefix=" + relative] : [];
      const installed = spawnSync("sh", [path.join(root, "install.sh"), "--modify-path", "--binary", binary, ...args],
        { cwd: base, env, encoding: "utf8" });
      assert.equal(installed.status, 0, installed.stderr);
      assert.equal(fs.readFileSync(githubPath, "utf8"), path.join(prefix, "bin") + "\n");
      const command = shell === "fish"
        ? 'source "$PROFILE"; source "$PROFILE"; string join : $PATH; nexus --version'
        : '. "$PROFILE"; . "$PROFILE"; printf "%s\\n" "$PATH"; nexus --version';
      const flags = shell === "fish" ? ["--no-config"] : shell === "zsh" ? ["-f"] : ["--noprofile", "--norc"];
      const result = spawnSync(shell, [...flags, "-c", command],
        { cwd: home, env: { ...env, PROFILE: profile }, encoding: "utf8" });
      if (result.error && (result.error as NodeJS.ErrnoException).code === "ENOENT") {
        t.skip(shell + " is unavailable for profile execution");
        return;
      }
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, path.join(prefix, "bin") + ":" + process.env.PATH + "\nselected\n");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
}
