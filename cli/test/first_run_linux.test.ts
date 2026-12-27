import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { bubblewrapHelp, bubblewrapInstallCommand, readBubblewrapFacts, sandboxHelp, sandboxRefusalText, type BubblewrapFacts } from "../src/sandbox_guidance.js";
import { probeBwrapSandbox, sandboxStartupRefusal } from "../src/sandbox.js";

const ubuntu = 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n';
const working: BubblewrapFacts = { installed: true, apparmorRestricted: false, osRelease: ubuntu };

test("the install command follows the distribution, including derivatives", () => {
  assert.match(bubblewrapInstallCommand(ubuntu)!, /apt-get install -y bubblewrap/);
  assert.match(bubblewrapInstallCommand('ID="linuxmint"\nID_LIKE="ubuntu debian"\n')!, /apt-get/);
  assert.match(bubblewrapInstallCommand('ID="rocky"\nID_LIKE="rhel centos fedora"\n')!, /dnf/);
  assert.equal(bubblewrapInstallCommand('NAME="Ubuntu-like"\nID=example\n'), undefined, "only ID and ID_LIKE decide");
  assert.equal(bubblewrapInstallCommand(""), undefined);
});

test("each way Bubblewrap can be unusable gets its own cause and fix", () => {
  const missing = bubblewrapHelp({ ...working, installed: false });
  assert.match(missing.problem, /not installed/);
  assert.match(missing.steps.join("\n"), /apt-get install -y bubblewrap/);

  const apparmor = bubblewrapHelp({ ...working, apparmorRestricted: true, usernsError: "bwrap: setting up uid map: Permission denied" });
  assert.match(apparmor.problem, /AppArmor.*setting up uid map/);
  assert.match(apparmor.steps.join("\n"), /bwrap-userns-restrict/);
  assert.equal(apparmor.steps[0], "sudo apt-get update &&", "stale package lists would fail or install an old profile");
  assert.ok(apparmor.steps.slice(0, -1).every((step) => step.endsWith(" &&")), "pasted commands stop at the first failure");
  assert.doesNotMatch(apparmor.steps.join("\n"), /sysctl/, "the fix is for bwrap only, not the whole system");

  const present = bubblewrapHelp({ ...working, apparmorRestricted: true, apparmorProfile: true, usernsError: "bwrap: setting up uid map: Permission denied" });
  assert.deepEqual(present.steps, ["sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict"], "an existing profile is loaded, not replaced");

  const withoutApt = bubblewrapHelp({ ...working, apparmorRestricted: true, osRelease: "ID=arch\n", usernsError: "bwrap: setting up uid map: Permission denied" });
  assert.match(withoutApt.steps.join("\n"), /AppArmor profile/);
  assert.doesNotMatch(withoutApt.steps.join("\n"), /apt-get/, "no commands this host does not have");

  const timeout = bubblewrapHelp({ ...working, apparmorRestricted: true, usernsError: "spawnSync /usr/bin/bwrap ETIMEDOUT" });
  assert.match(timeout.problem, /ETIMEDOUT/);
  assert.doesNotMatch(timeout.problem + timeout.steps.join(), /AppArmor/i, "only a denial points to AppArmor");

  const kernel = bubblewrapHelp({ ...working, usernsError: "bwrap: No permissions to create new namespace" });
  assert.match(kernel.problem, /No permissions to create new namespace/);
  assert.doesNotMatch(kernel.problem, /AppArmor/);

  assert.match(bubblewrapHelp({ ...working, probeError: "bwrap: Can't create file at /example" }).problem, /Can't create file at \/example/);
});

test("the refusal names the cause, the fix and the explicit opt-out, and only `none` avoids it", () => {
  const text = sandboxRefusalText(sandboxHelp("bwrap", "linux", () => ({ ...working, installed: false })));
  assert.match(text, /^Cannot start a Nexus session: Bubblewrap \(bwrap\).*not installed/);
  assert.match(text, /apt-get install -y bubblewrap/);
  assert.match(text, /--sandbox none/);
  for (const engine of ["auto", "bwrap", "docker", true]) assert.ok(sandboxStartupRefusal(engine, false), `${engine} still refuses`);
  assert.equal(sandboxStartupRefusal("none", false), undefined);
});

test("a sandbox check that is refused before bwrap runs keeps its reason", { skip: probeBwrapSandbox() ? false : "needs a working bwrap" }, () => {
  const saved = process.env.NEXUS_STATE_DIR;
  try {
    process.env.NEXUS_STATE_DIR = "/etc/os-release/state"; // below a file: cannot be created
    assert.equal(probeBwrapSandbox(), false);
    assert.match(bubblewrapHelp(readBubblewrapFacts()).problem, /state directory \(\/etc\/os-release\/state\) could not be created/);
  } finally {
    if (saved === undefined) delete process.env.NEXUS_STATE_DIR; else process.env.NEXUS_STATE_DIR = saved;
    probeBwrapSandbox(); // clears the recorded reason
  }
});
