/**
 * Stable promotion (ACCEPTANCE §1.1 stage 5, REQ-REL-103): scripts/check-version-only-diff.mjs accepts a stable commit
 * only when it is a single commit on the accepted RC that changes nothing but the synchronized version metadata.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("stable promotion accepts only RC + synchronized version change", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "version-only-"));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const repo = path.join(base, "repo");
  const git = (...argv: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...argv], { cwd: repo, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const check = (rc: string, stable: string) => spawnSync(process.execPath, [path.join(repo, "scripts/check-version-only-diff.mjs"), rc, stable], { cwd: repo, env, encoding: "utf8" });
  const setVersion = (version: string) => {
    const file = path.join(repo, "package.json");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/("version":\s*)"[^"]*"/, `$1"${version}"`));
    const sync = spawnSync(process.execPath, [path.join(repo, "scripts/sync-version.mjs")], { cwd: repo, env, encoding: "utf8" });
    assert.equal(sync.status, 0, sync.stderr);
  };
  try {
    assert.equal(spawnSync("git", ["clone", "-q", "--no-local", ROOT, repo], { env }).status, 0);
    // The checkout under test may carry uncommitted changes to the script itself: test that version.
    fs.copyFileSync(path.join(ROOT, "scripts/check-version-only-diff.mjs"), path.join(repo, "scripts/check-version-only-diff.mjs"));
    fs.copyFileSync(path.join(ROOT, "scripts/sync-version.mjs"), path.join(repo, "scripts/sync-version.mjs"));
    setVersion("9.9.9-rc.1");
    git("add", "-A");
    git("commit", "-qm", "rc", "--allow-empty");
    const rc = git("rev-parse", "HEAD");

    setVersion("9.9.9");
    git("commit", "-qam", "release: v9.9.9");
    const good = check(rc, "HEAD");
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /version-only: .* \+ v9\.9\.9/);
    const validStable = git("rev-parse", "HEAD");

    git("reset", "-q", "--hard", rc);
    setVersion("9.9.10");
    git("commit", "-qam", "stable version does not match accepted RC");
    const mismatchedPromotion = check(rc, "HEAD");
    assert.notEqual(mismatchedPromotion.status, 0, "stable promotion must retain the accepted RC's major.minor.patch");
    assert.match(mismatchedPromotion.stderr, /stable version 9\.9\.10 does not match RC 9\.9\.9-rc\.1/);

    git("reset", "-q", "--hard", rc);
    // The synchronizer now rejects malformed versions. Construct invalid
    // commits directly to exercise the independent promotion check.
    const corruptRcVersion = (value: string) => {
      for (const rel of ["package.json", "cli/package.json", "cli/package-lock.json", "core/Cargo.toml", "core/Cargo.lock"]) {
        const file = path.join(repo, rel);
        const before = fs.readFileSync(file, "utf8");
        assert.ok(before.includes('"9.9.9-rc.1"'), rel);
        fs.writeFileSync(file, before.replaceAll('"9.9.9-rc.1"', JSON.stringify(value)));
      }
    };
    corruptRcVersion("09.9.9-rc.01");
    git("commit", "-qam", "invalid RC with leading zeroes");
    const malformedRc = git("rev-parse", "HEAD");
    setVersion("9.9.9");
    git("commit", "-qam", "stable after malformed RC");
    assert.match(check(malformedRc, "HEAD").stderr, /RC version .* is not a release-candidate SemVer/);

    git("reset", "-q", "--hard", rc);
    corruptRcVersion("09.9.9");
    git("commit", "-qam", "invalid stable version with leading zero");
    assert.match(check(rc, "HEAD").stderr, /stable version .* is not a stable SemVer/);

    git("reset", "-q", "--hard", validStable);
    fs.appendFileSync(path.join(repo, "README.md"), "\nextra\n");
    git("commit", "-qam", "sneaky");
    assert.match(check(rc, "HEAD").stderr, /not a single commit directly on RC/);

    git("reset", "-q", "--hard", rc);
    setVersion("9.9.9");
    fs.appendFileSync(path.join(repo, "README.md"), "\nextra\n");
    git("commit", "-qam", "version plus a source edit");
    assert.match(check(rc, "HEAD").stderr, /differs from RC \+ sync-version 9\.9\.9 in: README\.md/);

    git("reset", "-q", "--hard", rc);
    const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ ...pkg, version: "9.9.9", private: !pkg.private }, null, 2) + "\n");
    git("commit", "-qam", "version plus a package.json edit");
    assert.match(check(rc, "HEAD").stderr, /root package.json changes more than its version/);

    git("reset", "-q", "--hard", rc);
    fs.writeFileSync(path.join(repo, "package.json"), fs.readFileSync(path.join(repo, "package.json"), "utf8").replace(/("version":\s*)"[^"]*"/, '$1"9.9.9"'));
    git("commit", "-qam", "root version only, components not synchronized");
    assert.match(check(rc, "HEAD").stderr, /differs from RC \+ sync-version 9\.9\.9/);

    git("reset", "-q", "--hard", rc);
    setVersion("9.9.9");
    fs.writeFileSync(path.join(repo, "added.txt"), "new\n");
    git("add", "added.txt");
    git("commit", "-qam", "version plus a new file");
    assert.match(check(rc, "HEAD").stderr, /in: added\.txt/);

    git("reset", "-q", "--hard", rc);
    setVersion("9.9.9");
    fs.chmodSync(path.join(repo, "README.md"), 0o755);
    git("commit", "-qam", "version plus a mode change");
    assert.match(check(rc, "HEAD").stderr, /in: README\.md/);

    git("reset", "-q", "--hard", rc);
    setVersion("9.9.9");
    const synced = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(synced) + "\n");
    git("commit", "-qam", "version plus reformatted package.json");
    assert.match(check(rc, "HEAD").stderr, /text changes more than its version string/);

    // release.yml runs the RC's copy of the checker from outside the checkout.
    git("reset", "-q", "--hard", rc);
    setVersion("9.9.9");
    git("commit", "-qam", "release: v9.9.9");
    const outside = path.join(base, "check-version-only-diff.mjs");
    fs.copyFileSync(path.join(repo, "scripts/check-version-only-diff.mjs"), outside);
    const copied = spawnSync(process.execPath, [outside, rc, "HEAD"], { cwd: repo, env, encoding: "utf8" });
    assert.equal(copied.status, 0, copied.stderr);

    // An RC with a stale field must fail even if rewriting it yields the expected stable tree.
    git("reset", "-q", "--hard", rc);
    const manifest = path.join(repo, "core/Cargo.toml");
    fs.writeFileSync(manifest, fs.readFileSync(manifest, "utf8").replace('version = "9.9.9-rc.1"', 'version  = "0.0.0" # stale'));
    git("commit", "-qam", "inconsistent RC");
    const stale = git("rev-parse", "HEAD");
    setVersion("9.9.9");
    git("commit", "-qam", "promote stale RC");
    assert.equal(check(stale, "HEAD").status, 1);

    assert.match(check(rc, rc).stderr, /not a single commit directly on RC/);
    assert.equal(git("worktree", "list").split("\n").length, 1, "the checker removes its temporary worktree");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function versionFixture() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "version-fields-"));
  const env = { ...process.env, HOME: repo };
  const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/sync-version.mjs", ...args], {
    cwd: repo, env, encoding: "utf8",
  });
  const files = ["package.json", "cli/package.json", "cli/package-lock.json", "core/Cargo.toml", "core/Cargo.lock"];
  const read = (file: string) => fs.readFileSync(path.join(repo, file), "utf8");
  const write = (file: string, value: string) => fs.writeFileSync(path.join(repo, file), value);
  const cleanup = () => fs.rmSync(repo, { recursive: true, force: true });
  try {
    for (const dir of ["scripts", "cli", "core"]) fs.mkdirSync(path.join(repo, dir));
    for (const file of [...files, "scripts/sync-version.mjs"]) {
      fs.copyFileSync(path.join(ROOT, file), path.join(repo, file));
    }
    return { files, run, read, write, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

test("DR157: every required version is present and tagged checks detect Cargo drift", () => {
  const { files, run, read, write, cleanup } = versionFixture();
  try {
    const version = JSON.parse(read("package.json")).version;
    const check = () => run("--check", "--tag", "v" + version);
    const originals = files.map(read);
    assert.equal(check().status, 0);
    assert.deepEqual(files.map(read), originals);
    for (const [file, keys] of [
      ["package.json", ["version"]],
      ["cli/package.json", ["version"]],
      ["cli/package-lock.json", ["version"]],
      ["cli/package-lock.json", ["packages"]],
      ["cli/package-lock.json", ["packages", ""]],
      ["cli/package-lock.json", ["packages", "", "version"]],
    ] as const) {
      const before = read(file);
      for (const invalid of [undefined, 1, ["1.2.3"]]) {
        const data = JSON.parse(before);
        let parent = data;
        for (const key of keys.slice(0, -1)) parent = parent[key];
        parent[keys[keys.length - 1]] = invalid;
        write(file, JSON.stringify(data, null, 2) + "\n");
        assert.equal(check().status, 1, file + JSON.stringify(keys));
        assert.equal(run().status, 1);
      }
      write(file, before);
    }
    for (const file of ["core/Cargo.toml", "core/Cargo.lock"]) {
      const before = read(file);
      const original = 'name = "harness-core"\nversion = "' + version + '"';
      const annotated = 'name = "harness-core"\n# version = "decoy"\nversion  =  "' + version + '" # keep';
      assert.ok(before.includes(original));
      write(file, before.replace(original, annotated.replace(version, "0.0.0")));
      assert.equal(check().status, 1);
      assert.equal(run().status, 0);
      assert.equal(read(file), before.replace(original, annotated));
      assert.equal(check().status, 0);
      for (const invalid of ["", 'name = "harness-core"', original + '\nversion = "0.0.0"']) {
        write(file, before.replace(original, invalid));
        assert.equal(check().status, 1);
        assert.equal(run().status, 1);
      }
      write(file, before);
    }
    const cli = "cli/package.json";
    write(cli, read(cli).replace('"version": "' + version + '"', '"version": "0.0.0"'));
    assert.equal(check().status, 1);
    assert.equal(run().status, 0);
    assert.deepEqual(files.map(read), originals);
  } finally {
    cleanup();
  }
});

test("DR158 requires exactly one tag value when supplied", t => {
  const { files, run, read, write, cleanup } = versionFixture();
  t.after(cleanup);
  const tag = "v" + JSON.parse(read("package.json")).version;
  assert.equal(run("--check").status, 0);
  assert.equal(run("--tag", tag, "--check").status, 0);
  assert.equal(run("--check", "--tag", tag).status, 0);
  for (const args of [["--tag"], ["--tag", ""], ["--tag", "--check"], ["--tag", tag, "--tag", tag],
    ["--tag", tag, "--tag"], ["--tag", "v0.0.0"], ["--tag", tag, "other"]]) {
    assert.equal(run("--check", ...args).status, 1, args.join(" "));
  }
  write("package.json", JSON.stringify({ version: "9.8.7" }));
  const before = files.map(read);
  assert.equal(run("--tag").status, 1);
  assert.deepEqual(files.map(read), before);
});

test("DR158 checks component syntax before writing and applies release tag policy separately", t => {
  const { files, run, read, write, cleanup } = versionFixture();
  t.after(cleanup);
  for (const version of ["1.4.1-rc..1", "1.4.1-rc.01", "01.4.1", "1.04.1", "1.4.01", "1.4.1+build..1",
    "v1.4.1", "1.4.1-rc.", "1.4.1-9007199254740992", "9007199254740992.4.1"]) {
    write("package.json", JSON.stringify({ version }));
    const before = files.map(read);
    assert.equal(run().status, 1, version);
    assert.deepEqual(files.map(read), before);
  }
  for (const version of ["1.4.1", "1.4.1-rc.0", "1.4.1-beta-test.1", "1.4.1+build.1", "1.4.1-rc.1+build.01"]) {
    write("package.json", JSON.stringify({ version }));
    const before = files.map(read);
    if (version.includes("+")) {
      const tagged = run("--tag", "v" + version);
      assert.equal(tagged.status, 1);
      assert.match(tagged.stderr, /build metadata/);
      assert.deepEqual(files.map(read), before);
    }
    assert.equal(run().status, 0, version);
    const after = files.map(read);
    assert.equal(run("--check").status, 0);
    if (!version.includes("+")) assert.equal(run("--check", "--tag", "v" + version).status, 0);
    assert.deepEqual(files.map(read), after);
    assert.ok(after.every(file => file.includes('"' + version + '"')));
  }
});
