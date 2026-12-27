import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { trustedSystemTool } from "./trusted_system_tool.js";

const APPARMOR_PROFILE = "/etc/apparmor.d/bwrap-userns-restrict";
/** Where the profile is prepared. AppArmor ignores names that start with a dot. */
const APPARMOR_PROFILE_NEW = "/etc/apparmor.d/.bwrap-userns-restrict.new";

/** What this Linux host shows about Bubblewrap. Read only to explain a refusal: nothing here decides whether a session may start. */
export interface BubblewrapFacts {
  /** A root-owned `bwrap` exists in a system directory (the only kind Nexus runs). */
  installed: boolean;
  /** AppArmor restricts unprivileged user namespaces (the default since Ubuntu 23.10). */
  apparmorRestricted: boolean;
  /** An AppArmor profile file for `bwrap` is already in place. It may be the administrator's own. */
  apparmorProfile?: boolean;
  /** What `bwrap` printed when asked for a user namespace; undefined when that worked. */
  usernsError?: string;
  /** The first line of what the last full sandbox check printed when it failed. */
  probeError?: string;
  /** `/etc/os-release` text, for the package manager. */
  osRelease: string;
}

let probeError: string | undefined;

/** Keep the first line of what the last failed sandbox check printed, for `readBubblewrapFacts`. */
export function recordBubblewrapProbeError(text: string | undefined): void {
  probeError = text?.split(/\r?\n/)[0].slice(0, 300);
}

const INSTALL_COMMANDS: ReadonlyArray<{ ids: readonly string[]; command: string }> = [
  { ids: ["debian", "ubuntu"], command: "sudo apt-get update && sudo apt-get install -y bubblewrap" },
  { ids: ["fedora", "rhel", "centos"], command: "sudo dnf install -y bubblewrap" },
  { ids: ["arch"], command: "sudo pacman -S bubblewrap" },
  { ids: ["suse", "opensuse"], command: "sudo zypper install bubblewrap" },
  { ids: ["alpine"], command: "sudo apk add bubblewrap" },
];

/** The command that installs Bubblewrap on the distribution `osRelease` describes, or undefined when it is not a known one. */
export function bubblewrapInstallCommand(osRelease: string): string | undefined {
  const words = [...osRelease.matchAll(/^(?:ID|ID_LIKE)=(.*)$/gm)].flatMap((match) => match[1].replace(/["']/g, "").toLowerCase().split(/\s+/));
  return INSTALL_COMMANDS.find((entry) => entry.ids.some((id) => words.includes(id)))?.command;
}

function readText(file: string): string {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

export function readBubblewrapFacts(): BubblewrapFacts {
  const osRelease = readText("/etc/os-release");
  const apparmorRestricted = readText("/proc/sys/kernel/apparmor_restrict_unprivileged_userns").trim() === "1";
  const bwrap = trustedSystemTool("bwrap");
  if (!bwrap) return { installed: false, apparmorRestricted, osRelease };
  const userns = spawnSync(bwrap, ["--ro-bind", "/", "/", "--unshare-user", "--unshare-net", "true"], { encoding: "utf8", timeout: 2000, killSignal: "SIGKILL", env: { PATH: "/usr/bin:/bin" } });
  return {
    installed: true,
    apparmorRestricted,
    apparmorProfile: fs.existsSync(APPARMOR_PROFILE),
    osRelease,
    ...(probeError ? { probeError } : {}),
    ...(userns.status === 0 ? {} : { usernsError: (userns.stderr ?? "").trim().split(/\r?\n/)[0] || userns.error?.message || "bwrap did not start" }),
  };
}

/** The kernel refused bwrap, as opposed to bwrap failing to start or timing out. */
const DENIED = /permission denied|operation not permitted|no permissions/i;

/** Why Bubblewrap cannot confine commands here, then the steps that fix it. */
export function bubblewrapHelp(facts: BubblewrapFacts): { problem: string; steps: string[] } {
  const install = bubblewrapInstallCommand(facts.osRelease);
  if (!facts.installed) {
    return {
      problem: "Bubblewrap (bwrap), the sandbox Nexus runs commands in, is not installed.",
      steps: [install ?? "Install the `bubblewrap` package with your package manager."],
    };
  }
  if (facts.usernsError && facts.apparmorRestricted && DENIED.test(facts.usernsError)) {
    return {
      problem: `Bubblewrap (bwrap) is installed, but it was denied permission to create a sandbox, most likely by AppArmor (${facts.usernsError}).`,
      // The profile Ubuntu ships for exactly this; it lifts the restriction for bwrap only, not for the whole system.
      // The `sed` adds the flag newer Ubuntu releases ship, unless it is there already. Without it, a program under bwrap
      // that writes an unnamed file and links it into place is refused (Launchpad 2072811), which breaks saving in some
      // Flatpak apps. Should a later profile have no flags to extend, it is loaded as Ubuntu ships it.
      // `&&` stops at the first failure. A file that is already there is loaded, never replaced; `mv -n` keeps that true
      // for one that appears while these steps run (some versions of `mv` call that a failure, hence the `test`).
      // install.sh offers the same steps.
      steps: facts.apparmorProfile ? [`sudo apparmor_parser -r ${APPARMOR_PROFILE}`] : !install?.includes("apt-get") ? [
        "Load an AppArmor profile that lets `bwrap` create user namespaces. Your distribution's AppArmor documentation says how.",
      ] : [
        "sudo apt-get update &&",
        "sudo apt-get install -y apparmor-profiles &&",
        `sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict ${APPARMOR_PROFILE_NEW} &&`,
        `sudo sed -i '/mediate_deleted/!s/flags=(/flags=(mediate_deleted,/' ${APPARMOR_PROFILE_NEW} &&`,
        `{ sudo mv -n ${APPARMOR_PROFILE_NEW} ${APPARMOR_PROFILE} || test -e ${APPARMOR_PROFILE}; } &&`,
        `sudo apparmor_parser -r ${APPARMOR_PROFILE}`,
      ],
    };
  }
  if (facts.usernsError) {
    return {
      problem: `Bubblewrap (bwrap) is installed, but it could not create a sandbox (${facts.usernsError}).`,
      steps: ["If the message above is a permission error, allow unprivileged user namespaces for your user. Inside a container, the container's own settings must allow them."],
    };
  }
  return {
    problem: `Bubblewrap (bwrap) is installed, but the Nexus sandbox check failed${facts.probeError ? `: ${facts.probeError}` : "."}`,
    steps: ["Check that your home directory is writable, then report the message above if it still fails: https://github.com/mikeholownych/nexus-code/issues"],
  };
}

/** The problem and its steps for one requested engine. */
export function sandboxHelp(engine: string, platform: NodeJS.Platform = process.platform, facts: () => BubblewrapFacts = readBubblewrapFacts): { problem: string; steps: string[] } {
  if (engine === "docker") {
    return { problem: "Docker cannot run the Nexus sandbox image.", steps: ["Check that `docker run` works for your user, or leave out `--sandbox docker` to use the platform sandbox."] };
  }
  if (engine === "seatbelt" || platform === "darwin") {
    return { problem: "macOS Seatbelt (/usr/bin/sandbox-exec) is not usable.", steps: ["Seatbelt is part of macOS and works only there; check that /usr/bin/sandbox-exec exists."] };
  }
  if (platform === "linux") return bubblewrapHelp(facts());
  return { problem: `No sandbox engine is supported on ${platform}.`, steps: ["Use Linux or macOS."] };
}

/** The message a session prints when it refuses to start without a sandbox. */
export function sandboxRefusalText(help: { problem: string; steps: string[] }): string {
  return [
    `Cannot start a Nexus session: ${help.problem}`,
    "",
    "To fix it:",
    ...help.steps.map((step) => `  ${step}`),
    "",
    "Then run the same command again. `nexus doctor` checks the result.",
    "",
    "To work without a sandbox instead, pass --sandbox none. Commands the model runs can then read and change",
    "everything your user can.",
  ].join("\n");
}
