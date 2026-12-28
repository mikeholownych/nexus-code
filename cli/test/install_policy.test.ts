import { createHash } from "node:crypto";
import { bubblewrapHelp } from "../src/sandbox_guidance.js";
import { uninstallManagedInstall } from "../src/uninstall.js";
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
  const api = indexOf("trap 'api_cleanup || true; release_install_lock || true' EXIT");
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

function archiveFixture(t: import("node:test").TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-managed-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const prefix = path.join(home, "prefix");
  const installRoot = path.join(prefix, "lib/nexus/v1.2.3");
  const archive = path.join(home, "nexus-linux-x86_64-v1.2.3.tar.gz");
  const pkg = path.join(home, "nexus");
  const digest = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const rows = ["VERSION", "bin/nexus", "lib/core/harness-core", "lib/core/nexus-tui"].map(rel => {
    const file = path.join(pkg, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rel === "VERSION" ? "v1.2.3\n" : "#!/bin/sh\necho 1.2.3 fixture\n", { mode: 0o755 });
    return digest(file) + "  ./" + rel;
  });
  function pack(entries: string[] | null, checksum = true) {
    const manifest = path.join(pkg, "MANIFEST.sha256");
    if (entries) fs.writeFileSync(manifest, entries.join("\n") + "\n");
    else fs.rmSync(manifest, { force: true });
    const tar = spawnSync("tar", ["-czf", archive, "nexus"], { cwd: home });
    assert.equal(tar.status, 0, String(tar.stderr));
    if (checksum) fs.writeFileSync(archive + ".sha256", digest(archive) + "\n");
  }
  function run(success: boolean, force = false) {
    const result = spawnSync("sh", [path.join(root, "install.sh"), "--binary", archive, "--prefix", prefix, ...(force ? ["--force"] : [])], {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, SHELL: "/bin/bash" }, encoding: "utf8",
    });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, success ? 0 : 1, output);
    return output;
  }
  return { home, installRoot, archive, rows, pack, run, digest, link: path.join(prefix, "bin/nexus") };
}

test("DR31 reports checksum comparison separately from digest and attestation", t => {
  const f = archiveFixture(t);
  f.pack(f.rows, false);
  const absent = f.run(true);
  assert.match(absent, /skipping checksum verification/);
  assert.match(absent, /attestation skipped/);
  assert.doesNotMatch(absent, /verified/i);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.installRoot, ".provenance.json"), "utf8")).archiveSha256, f.digest(f.archive));
  fs.writeFileSync(f.archive + ".sha256", f.digest(f.archive));
  const match = f.run(true);
  assert.match(match, /Verified SHA-256 checksum/);
  assert.match(match, /attestation skipped/);
  assert.doesNotMatch(match, /skipping checksum/);
  fs.writeFileSync(f.archive + ".sha256", "0".repeat(64));
  const mismatch = f.run(false);
  assert.match(mismatch, /SHA-256 verification failed/);
  assert.doesNotMatch(mismatch, /verified|attestation skipped|Installed Nexus/i);
});

test("DR31 rejects invalid inventories before replacing a managed package", t => {
  const f = archiveFixture(t);
  f.pack(f.rows);
  f.run(true);
  const launcher = fs.lstatSync(f.link).ino;
  const manifest = path.join(f.installRoot, "MANIFEST.sha256");
  const original = fs.readFileSync(manifest, "utf8");
  for (const variant of [null, [], f.rows.slice(1), [...f.rows, f.rows[0]], [...f.rows, "invalid"],
    [...f.rows, f.rows[0].replace("VERSION", "../VERSION")], [...f.rows, f.rows[0].replace("VERSION", ".provenance.json")]]) {
    f.pack(variant);
    assert.match(f.run(false), /manifest/i);
    assert.equal(fs.lstatSync(f.link).ino, launcher);
    assert.equal(fs.readFileSync(manifest, "utf8"), original);
  }
});

test("DR31 repairs incomplete same-version inventory and supports uninstall", t => {
  const f = archiveFixture(t);
  f.pack(f.rows);
  f.run(true);
  const manifest = path.join(f.installRoot, "MANIFEST.sha256");
  fs.writeFileSync(manifest, f.rows.slice(1).join("\n") + "\n");
  f.run(true);
  assert.equal(fs.readFileSync(manifest, "utf8"), f.rows.join("\n") + "\n");
  assert.equal(uninstallManagedInstall({ installRoot: f.installRoot, home: f.home }).removedLauncher, true);
  assert.equal(fs.existsSync(f.installRoot), false);
});

test("DR155 refuses an unowned destination even with force", t => {
  const f = archiveFixture(t);
  f.pack(f.rows);
  fs.mkdirSync(f.installRoot, { recursive: true });
  const note = path.join(f.installRoot, "notes.txt");
  fs.writeFileSync(note, "user data\n");
  fs.mkdirSync(path.dirname(f.link), { recursive: true });
  const previous = path.resolve(f.installRoot, "../v1.2.2/bin/nexus");
  fs.mkdirSync(path.dirname(previous), { recursive: true });
  fs.writeFileSync(previous, "old launcher\n");
  fs.symlinkSync(previous, f.link);
  for (const force of [false, true]) {
    assert.match(f.run(false, force), /ownership/);
    assert.equal(fs.readFileSync(note, "utf8"), "user data\n");
    assert.equal(fs.readlinkSync(f.link), previous);
    assert.equal(fs.readFileSync(f.link, "utf8"), "old launcher\n");
  }
});

test("DR155 repairs only managed paths and refuses mixed contents or redirected provenance", t => {
  const f = archiveFixture(t);
  f.pack(f.rows);
  f.run(true);
  const oldTarget = fs.readlinkSync(f.link);
  const oldBytes = fs.readFileSync(f.link);
  const inode = fs.statSync(f.link).ino;
  f.run(true);
  assert.equal(fs.statSync(f.link).ino, inode);
  fs.writeFileSync(f.link, "damaged\n");
  const note = path.join(f.installRoot, "lib/core/note");
  fs.writeFileSync(note, "keep\n");
  for (const force of [false, true]) {
    assert.match(f.run(false, force), /ownership/);
    assert.equal(fs.readFileSync(note, "utf8"), "keep\n");
    assert.equal(fs.readlinkSync(f.link), oldTarget);
    assert.equal(fs.readFileSync(f.link, "utf8"), "damaged\n");
  }
  fs.unlinkSync(note);
  f.run(true);
  assert.deepEqual(fs.readFileSync(f.link), oldBytes);
  const provenance = path.join(f.installRoot, ".provenance.json");
  const outside = path.join(f.home, "metadata");
  fs.renameSync(provenance, outside);
  fs.symlinkSync(outside, provenance);
  const bytes = fs.readFileSync(outside);
  assert.match(f.run(false), /ownership/);
  assert.deepEqual(fs.readFileSync(outside), bytes);
  assert.equal(fs.readlinkSync(provenance), outside);
  assert.equal(fs.readlinkSync(f.link), oldTarget);
});

test("DR155 recovers a stale installer lock held by a dead process and the next install succeeds", t => {
  const f = archiveFixture(t);
  f.pack(f.rows);
  const lock = path.join(path.dirname(f.installRoot), ".upgrade.lock");
  const deadPid = Number(spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8", env: { ...process.env, HOME: f.home } }).stdout.trim());
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: deadPid, token: "stale-token", boot: "stale-boot" }));
  f.run(true);
  assert.equal(fs.existsSync(lock), false, "the successful installer releases its recovery lock");
  f.run(true);
  assert.equal(fs.existsSync(lock), false, "a subsequent install also succeeds");
});

for (const fault of ["move", "interrupt", "provenance", "launcher"] as const) {
  test("DR156 restores the working install after " + fault + " failure and supports retry", t => {
    const f = archiveFixture(t);
    f.pack(f.rows);
    f.run(true);
    const oldTarget = fs.readlinkSync(f.link);
    const oldInode = fs.statSync(f.link).ino;
    const launcher = fs.readFileSync(f.link);
    const original = fs.readFileSync(path.join(f.installRoot, ".provenance.json"));
    const wrapper = path.join(f.home, "commands");
    fs.mkdirSync(wrapper);
    const realMove = spawnSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).stdout.trim();
    const move = path.join(wrapper, "mv");
    const injection = fault === "interrupt" ? '"$REAL_MOVE" "$@" || exit 18; kill -TERM "$PPID"; exit 0' : "exit 19";
    fs.writeFileSync(move, [
      "#!/bin/sh",
      'for arg do dest=$arg; done',
      'if [ "$dest" = "$FAULT_DEST" ]; then ' + injection + '; fi',
      'exec "$REAL_MOVE" "$@"', "",
    ].join("\n"), { mode: 0o755 });
    const preload = path.join(f.home, "fail-provenance.cjs");
    fs.writeFileSync(preload, [
      'const fs = require("node:fs");',
      'const write = fs.writeFileSync;',
      'fs.writeFileSync = function(file, ...args) {',
      '  if (String(file).endsWith("/.provenance.json")) throw new Error("injected provenance failure");',
      '  return write.call(this, file, ...args);',
      '};',
    ].join("\n"));
    const result = spawnSync("sh", [path.join(root, "install.sh"), "--binary", f.archive, "--prefix",
      path.dirname(path.dirname(f.link)), "--force"], {
      cwd: f.home, encoding: "utf8", env: {
        HOME: f.home, PATH: wrapper + ":" + process.env.PATH, REAL_MOVE: realMove,
        FAULT_DEST: fault === "launcher" ? f.link : fault === "provenance" ? "" : f.installRoot,
        NODE_OPTIONS: fault === "provenance" ? "--require=" + preload : "",
      },
    });
    assert.equal(result.status, fault === "interrupt" ? 143 : fault === "provenance" ? 1 : 19, result.stderr);
    assert.equal(fs.readlinkSync(f.link), oldTarget);
    assert.deepEqual(fs.readFileSync(f.link), launcher);
    assert.equal(fs.statSync(f.link).ino, oldInode);
    assert.deepEqual(fs.readFileSync(path.join(f.installRoot, ".provenance.json")), original);
    assert.equal(spawnSync(f.link, ["--version"], { encoding: "utf8" }).stdout, "1.2.3 fixture\n");
    assert.deepEqual(fs.readdirSync(path.dirname(f.installRoot)), ["v1.2.3"]);
    assert.deepEqual(fs.readdirSync(path.dirname(f.link)), ["nexus"]);
    f.run(true, true);
    assert.equal(spawnSync(f.link, ["--version"], { encoding: "utf8" }).stdout, "1.2.3 fixture\n");
  });
}

test("installer checks complete reported versions and platform identity", () => {
  assert.match(source, /PACKAGE_VERSION_REPORTED" = "\$NORMALIZED_VERSION"/);
  assert.match(source, /asset\?\.archive === archive && asset\.os === platformOs && asset\.arch === platformArch/);
  assert.match(source, /"cli", "core", "tui", "harness"/);
});

test("embedded installer validator rejects invalid compatibility metadata", () => {
  const anchor = source.indexOf('const [file, version, archive, platformKey, platformOs, platformArch]');
  assert.ok(anchor > 0);
  const start = source.lastIndexOf('const fs = require("node:fs");', anchor);
  const end = source.indexOf("\nNODE", anchor);
  assert.ok(start >= 0 && end > start);
  const validator = source.slice(start, end);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-compat-test-"));
  const file = path.join(dir, "compatibility.json");
  const valid = {
    schemaVersion: 1, product: "nexus-code", version: "1.0.0", revision: "abcdef0",
    builtAt: "2026-01-01T00:00:00Z",
    platforms: { "linux-x86_64": { os: "linux", arch: "x86_64", archive: "nexus-linux-x86_64-v1.0.0.tar.gz", libc: "glibc-2.35" } },
    components: { cli: "1.0.0", core: "1.0.0", tui: "1.0.0", harness: "1.0.0" },
    compatibility: { configSchemaVersion: 1, stateSchemaVersion: 1, minSupportedConfigVersion: 0, minSupportedStateVersion: 0 },
  };
  const check = (value: unknown) => {
    fs.writeFileSync(file, JSON.stringify(value));
    return spawnSync(process.execPath, ["-", file, "v1.0.0", "nexus-linux-x86_64-v1.0.0.tar.gz", "linux-x86_64", "linux", "x86_64"], { input: validator, encoding: "utf8", env: { ...process.env, HOME: dir } }).status;
  };
  try {
    assert.equal(check(valid), 0);
    assert.notEqual(check({ ...valid, platforms: { ...valid.platforms, unknown: valid.platforms["linux-x86_64"] } }), 0);
    assert.notEqual(check({ ...valid, platforms: { "linux-x86_64": { ...valid.platforms["linux-x86_64"], libc: 7 } } }), 0);
    assert.notEqual(check({ ...valid, components: { ...valid.components, core: "2.0.0" } }), 0);
    assert.notEqual(check({ ...valid, compatibility: { ...valid.compatibility, minSupportedStateVersion: -1 } }), 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/** The steps a refused session prints; the installer must offer the same ones. */
const APPARMOR_STEPS = bubblewrapHelp({ installed: true, apparmorRestricted: true, usernsError: "Operation not permitted", osRelease: "ID=ubuntu\n" }).steps;

/** The installer's sandbox step alone, with stand-in system commands. `answer` types into a pseudo-terminal; without it there is none. */
function sandboxStep(options: { answer?: string; env?: Record<string, string>; aptFails?: boolean; aptDeclined?: boolean; bwrap?: "blocked" | "works" | "broken" | "stuck"; restricted?: boolean; profile?: string; parserFails?: boolean; profileHasNoEffect?: boolean; profileAppears?: string; noTimeoutTool?: boolean; noAptGet?: boolean; installFails?: boolean; writableBwrap?: boolean }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox step-"));
  // Printed commands name this path unquoted, as they do for the real one, so it holds no space.
  const etc = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-etc-"));
  const profile = path.join(etc, "bwrap-userns-restrict");
  const prepared = path.join(etc, ".bwrap-userns-restrict.new");
  try {
    const bin = path.join(base, "bin");
    fs.mkdirSync(bin);
    const tool = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    tool("id", "echo 1000");
    tool("sudo", 'exec "$@"');
    // Installing Bubblewrap puts a working bwrap in place, unless the package manager's own question was answered with no.
    tool("apt-get", `echo "$*" >> '${base}/apt.log'; ${options.aptFails ? "exit 1" : options.aptDeclined ? "exit 0" : `case "$*" in ${options.profileAppears ? `*apparmor-profiles) echo '${options.profileAppears}' > '${profile}' ;; ` : ""}*bubblewrap) printf '#!/bin/sh\\n' > '${base}/bwrap'; chmod 755 '${base}/bwrap' ;; esac`}`);
    // Stand-ins for the AppArmor commands. bwrap is refused until the profile is loaded.
    tool("install", options.installFails ? "exit 1" : `echo "install $*" >> '${base}/profile.log'; for last; do :; done; echo "profile bwrap flags=(attach_disconnected) {" > "$last"`);
    tool("apparmor_parser", `echo "apparmor_parser $*" >> '${base}/profile.log'; ${options.parserFails ? "exit 1" : options.profileHasNoEffect ? "exit 0" : `touch '${base}/loaded'`}`);
    if (options.bwrap) {
      const refusal = options.bwrap === "broken" ? "bwrap: unknown option" : "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";
      fs.writeFileSync(path.join(base, "bwrap"), `#!/bin/sh\n${options.bwrap === "works" ? "exit 0" : options.bwrap === "stuck" ? "trap '' TERM\nwhile :; do sleep 1; done" : `[ -e '${base}/loaded' ] && exit 0\necho '${refusal}' >&2\nexit 1`}\n`, { mode: 0o755 });
      if (options.writableBwrap) fs.chmodSync(path.join(base, "bwrap"), 0o777);
    }
    fs.writeFileSync(path.join(base, "restrict"), options.restricted === false ? "0\n" : "1\n");
    if (options.profile !== undefined) fs.writeFileSync(profile, options.profile);
    const from = source.indexOf('sandbox_as_root="sudo "');
    // This host's own bwrap, AppArmor setting and profile must not decide the result.
    const step = source.slice(from, source.indexOf('\nif [ "$PLATFORM_OS" = linux ]', from) + 1)
      .replaceAll("/usr/bin /bin /usr/sbin /sbin", `'${base}'`)
      // The stand-in bwrap belongs to whoever runs the tests.
      .replaceAll("-type f -user 0 ", "-type f ")
      .replaceAll("timeout -k 2 10 ", "timeout -k 1 1 ")
      .replaceAll("command -v timeout", options.noTimeoutTool ? "command -v no-such-tool" : "command -v timeout")
      .replaceAll("command -v apt-get", options.noAptGet ? "command -v no-such-tool" : "command -v apt-get")
      .replaceAll("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", `'${base}/restrict'`)
      .replaceAll("/etc/apparmor.d/bwrap-userns-restrict", profile)
      .replaceAll("/etc/apparmor.d/.bwrap-userns-restrict.new", prepared);
    const script = path.join(base, "step.sh");
    fs.writeFileSync(script, `set -eu\ngood() { echo "good: $*" >&2; }\nnote() { echo "note: $*" >&2; }\nwarn() { echo "warn: $*" >&2; }\n${step}offer_sandbox_install\noffer_sandbox_profile\necho finished >&2\n`);
    const { CI: _ci, ...inherited } = process.env;
    const env = { ...inherited, PATH: `${bin}:/usr/bin:/bin`, ...options.env };
    // As under `curl | sh`, the shell reads the script from stdin.
    const python = "import os,pty,sys\ndef typed(fd):\n    global sent\n    data = os.read(fd, 1024)\n    if not sent and b'[y/N]' in data:\n        sent = True\n        os.write(fd, sys.argv[2].encode() + b'\\n')\n    return data\nsent = False\nsys.exit(os.waitstatus_to_exitcode(pty.spawn(['sh', '-c', 'cat \"$0\" | sh', sys.argv[1]], typed)))";
    const result = options.answer === undefined
      ? spawnSync("sh", [], { input: fs.readFileSync(script), env, encoding: "utf8", timeout: 20_000 })
      : spawnSync("python3", ["-c", python, script, options.answer], { env, encoding: "utf8", timeout: 20_000, input: "" });
    const apt = fs.existsSync(path.join(base, "apt.log")) ? fs.readFileSync(path.join(base, "apt.log"), "utf8").trim().split("\n") : [];
    const commands = fs.existsSync(path.join(base, "profile.log")) ? fs.readFileSync(path.join(base, "profile.log"), "utf8").replaceAll(profile, "PROFILE").replaceAll(prepared, "PREPARED").trim().split("\n") : [];
    return {
      status: result.status, apt, commands,
      output: `${result.stdout}${result.stderr}`.replaceAll("\r", "").replaceAll(profile, "/etc/apparmor.d/bwrap-userns-restrict").replaceAll(prepared, "/etc/apparmor.d/.bwrap-userns-restrict.new"),
      profile: fs.existsSync(profile) ? fs.readFileSync(profile, "utf8") : undefined,
    };
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(etc, { recursive: true, force: true });
  }
}

test("installer offers Bubblewrap only after Nexus is installed and the lock is released", () => {
  const call = lines.lastIndexOf("offer_sandbox_install");
  assert.equal(lines[call + 1], "offer_sandbox_profile", "a Bubblewrap that was just installed is checked too");
  assert.ok(call > indexOf('good "Installed Nexus Code $VERSION in $VERSION_DIR"'));
  assert.equal(lines[call - 1], "release_install_lock");
});

test("installer runs the package manager only after an explicit yes", { skip: process.platform !== "linux" }, () => {
  const yes = sandboxStep({ answer: "y" });
  assert.equal(yes.status, 0, yes.output);
  assert.deepEqual(yes.apt, ["update", "install -y bubblewrap"]);
  assert.match(yes.output, /good: Installed Bubblewrap[\s\S]*finished/);
  for (const answer of ["", "n", "yellow"]) {
    const no = sandboxStep({ answer });
    assert.equal(no.status, 0, no.output);
    assert.deepEqual(no.apt, [], `"${answer}" is not consent`);
    assert.match(no.output, /note: Not installed[\s\S]*finished/);
  }
});

test("installer never asks in CI or without a terminal, and prints the command instead", { skip: process.platform !== "linux" }, () => {
  for (const run of [sandboxStep({}), sandboxStep({ answer: "y", env: { CI: "true" } })]) {
    assert.equal(run.status, 0, run.output);
    assert.deepEqual(run.apt, []);
    assert.doesNotMatch(run.output, /\[y\/N\]/);
    assert.match(run.output, /note: Install it: sudo apt-get update && sudo apt-get install -y bubblewrap/);
  }
});

test("a failed Bubblewrap install is reported and does not fail the installer", { skip: process.platform !== "linux" }, () => {
  for (const run of [sandboxStep({ answer: "yes", aptFails: true }), sandboxStep({ answer: "yes", aptDeclined: true })]) {
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /warn: Bubblewrap was not installed[\s\S]*finished/);
    assert.doesNotMatch(run.output, /good: /);
  }
});

const LOAD_PROFILE = ["install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict PREPARED", "apparmor_parser -r PROFILE"];

test("installer loads Ubuntu's profile for a blocked Bubblewrap only after an explicit yes", { skip: process.platform !== "linux" }, () => {
  const yes = sandboxStep({ answer: "y", bwrap: "blocked" });
  assert.equal(yes.status, 0, yes.output);
  assert.deepEqual(yes.apt, ["update", "install -y apparmor-profiles"]);
  assert.deepEqual(yes.commands, LOAD_PROFILE);
  assert.equal(yes.profile, "profile bwrap flags=(mediate_deleted,attach_disconnected) {\n", "without this flag, programs under bwrap cannot link an unnamed file into place");
  assert.match(yes.output, /good: Bubblewrap can create sandboxes now[\s\S]*finished/);
  // Everything that will run, and what it affects, is on screen before the question.
  const before = yes.output.slice(0, yes.output.indexOf("[y/N]"));
  for (const step of APPARMOR_STEPS) assert.ok(before.includes(`  ${step}\n`), step);
  assert.match(before, /every program that uses Bubblewrap, such as Flatpak/);
  for (const answer of ["", "n", "yellow"]) {
    const no = sandboxStep({ answer, bwrap: "blocked" });
    assert.equal(no.status, 0, no.output);
    assert.deepEqual([no.apt, no.commands, no.profile], [[], [], undefined], `"${answer}" is not consent`);
    assert.match(no.output, /note: These commands were not run[\s\S]*finished/);
  }
});

test("installer only prints the AppArmor steps in CI or without a terminal", { skip: process.platform !== "linux" }, () => {
  for (const run of [sandboxStep({ bwrap: "blocked" }), sandboxStep({ answer: "y", bwrap: "blocked", env: { CI: "true" } })]) {
    assert.equal(run.status, 0, run.output);
    assert.deepEqual([run.apt, run.commands], [[], []]);
    assert.doesNotMatch(run.output, /\[y\/N\]/);
    for (const step of APPARMOR_STEPS) assert.ok(run.output.includes(step), step);
  }
});

test("installer says nothing about AppArmor unless AppArmor is the likely cause", { skip: process.platform !== "linux" }, () => {
  for (const options of [{ bwrap: "works" }, { bwrap: "blocked", restricted: false }, { bwrap: "broken" }] as const) {
    const run = sandboxStep({ answer: "y", ...options });
    assert.equal(run.status, 0, run.output);
    assert.deepEqual([run.apt, run.commands], [[], []]);
    assert.doesNotMatch(run.output, /AppArmor/, JSON.stringify(options));
  }
});

test("without apt-get the installer says what to do about AppArmor, as doctor does, and changes nothing", { skip: process.platform !== "linux" }, () => {
  const [step] = bubblewrapHelp({ installed: true, apparmorRestricted: true, usernsError: "Operation not permitted", osRelease: "ID=debian-like\n" }).steps;
  const run = sandboxStep({ answer: "y", bwrap: "blocked", noAptGet: true });
  assert.equal(run.status, 0, run.output);
  assert.ok(run.output.includes(`note: ${step}`), run.output);
  assert.doesNotMatch(run.output, /\[y\/N\]/);
  assert.deepEqual([run.apt, run.commands, run.profile], [[], [], undefined]);
});

test("a Bubblewrap that never answers does not hold up the installer", { skip: process.platform !== "linux" }, () => {
  // This one ignores the first signal too. Without a tool to stop it, bwrap is not run at all.
  for (const run of [sandboxStep({ answer: "y", bwrap: "stuck" }), sandboxStep({ answer: "y", bwrap: "stuck", noTimeoutTool: true })]) {
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /finished/);
    assert.deepEqual([run.apt, run.commands], [[], []]);
  }
});

test("the installer does not run a bwrap that others could have changed", { skip: process.platform !== "linux" }, () => {
  assert.match(source, /find -L "\$sandbox_bwrap" -prune -type f -user 0 ! -perm -020 ! -perm -002 /);
  const run = sandboxStep({ answer: "y", bwrap: "blocked", writableBwrap: true });
  assert.equal(run.status, 0, run.output);
  assert.deepEqual([run.apt, run.commands], [[], []]);
  assert.doesNotMatch(run.output, /AppArmor/);
});

test("a profile that appears while the installer's commands run is not replaced or edited", { skip: process.platform !== "linux" }, () => {
  const administrators = "profile mine flags=(attach_disconnected) {";
  const run = sandboxStep({ answer: "y", bwrap: "blocked", profileAppears: administrators });
  assert.equal(run.status, 0, run.output);
  assert.equal(run.profile, `${administrators}\n`);
  assert.equal(run.commands.at(-1), "apparmor_parser -r PROFILE", "it is loaded as it is");
  assert.match(run.output, /good: Bubblewrap can create sandboxes now[\s\S]*finished/);
});

test("installer loads a profile that is already there without replacing it", { skip: process.platform !== "linux" }, () => {
  const run = sandboxStep({ answer: "y", bwrap: "blocked", profile: "edited by the administrator\n" });
  assert.equal(run.status, 0, run.output);
  assert.deepEqual([run.apt, run.commands], [[], ["apparmor_parser -r PROFILE"]]);
  assert.equal(run.profile, "edited by the administrator\n");
  assert.match(run.output, /profile file for it is already there/);
});

test("a failed AppArmor step is reported, stops the rest and does not fail the installer", { skip: process.platform !== "linux" }, () => {
  const apt = sandboxStep({ answer: "y", bwrap: "blocked", aptFails: true });
  assert.deepEqual(apt.commands, [], "nothing after the failed command runs");
  const install = sandboxStep({ answer: "y", bwrap: "blocked", installFails: true });
  assert.deepEqual([install.commands, install.profile], [[], undefined], "the `||` in a later command does not hide an earlier failure");
  for (const run of [apt, install, sandboxStep({ answer: "y", bwrap: "blocked", parserFails: true })]) {
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /warn: One of these commands failed, so Bubblewrap is still blocked[\s\S]*finished/);
    assert.doesNotMatch(run.output, /good: /);
  }
  const noEffect = sandboxStep({ answer: "y", bwrap: "blocked", profileHasNoEffect: true });
  assert.equal(noEffect.status, 0, noEffect.output);
  assert.match(noEffect.output, /warn: The commands ran, but Bubblewrap still cannot create a sandbox \(bwrap: loopback: [^\n]*not permitted\)[\s\S]*finished/);
  assert.doesNotMatch(noEffect.output, /good: |commands failed/);
});
