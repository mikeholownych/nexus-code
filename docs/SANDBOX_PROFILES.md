# Sandbox profiles (SB-1)

A sandbox profile is a name for a bundle of confinement settings that already exist: `--sandbox`, `--sandbox-network` and `--read-only`. A profile **selects among them and grants nothing**. It does not decide an approval, switch on full access, switch off verification-path protection or override managed policy, and no code reads a profile to decide any of those. The profile you see in `nexus doctor`, `/status` and the sidecar `session.state` event is always derived from the settings that are in force, so it cannot claim more confinement than the session has.

The source of truth is `cli/src/sandbox_profile.ts` (`PROFILE_SPECS` holds the table and the residual holes below; `describeSandboxPosture` is the one describer every surface uses). The sandbox itself is described in the [user manual](USER_MANUAL.md) (the `--sandbox` bullets under the security section).

## Linux setup

On Linux a session runs commands under Bubblewrap (`bwrap`) unless you choose another engine. If `bwrap` cannot confine commands, the session refuses to start and prints the cause with its fix. It never continues unconfined on its own.

| What the refusal says | Fix |
|---|---|
| `bwrap` is not installed | `sudo apt-get install -y bubblewrap` (or your distribution's equivalent) |
| it was denied permission to create a sandbox, most likely by AppArmor | Ubuntu 23.10 and newer restrict unprivileged user namespaces. Load the profile Ubuntu ships for `bwrap` (below). |
| it could not create a sandbox | If the message is a permission error, allow unprivileged user namespaces. Inside a container, the container's own settings must allow them. |

```sh
sudo apt-get update &&
sudo apt-get install -y apparmor-profiles &&
sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/.bwrap-userns-restrict.new &&
sudo sed -i '/mediate_deleted/!s/flags=(/flags=(mediate_deleted,/' /etc/apparmor.d/.bwrap-userns-restrict.new &&
{ sudo mv -n /etc/apparmor.d/.bwrap-userns-restrict.new /etc/apparmor.d/bwrap-userns-restrict || test -e /etc/apparmor.d/bwrap-userns-restrict; } &&
sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
```

The `sed` line adds a flag that newer Ubuntu releases already ship. Without it, Ubuntu 24.04's profile stops programs under `bwrap`, including some Flatpak apps, from saving files in one common way ([Launchpad 2072811](https://bugs.launchpad.net/ubuntu/noble/+source/apparmor/+bug/2072811)).

The installer checks whether AppArmor stops `bwrap` from creating a sandbox and, if so, offers to run these commands. It does not test saving files, or look for that flag in a profile that is already there. It shows them first and runs them only if you answer yes; in CI or without a terminal it only prints them. If the profile file is already there, it offers to load that file and does not replace it.

This lifts the restriction for `bwrap` only. The profile applies to every program that uses `bwrap`, such as Flatpak. To undo the steps, unload the profile, unless it was already loaded before you ran them:

```sh
sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict
```

If these steps created the profile file, delete it too, or the profile loads again at the next start. Keep a file that was there before: it is your system's own.

```sh
sudo rm /etc/apparmor.d/bwrap-userns-restrict
```

Turning the restriction off for the whole system with `sysctl` also works, but weakens every other program's protection.

`nexus doctor` checks the result. `--sandbox none` runs without a sandbox: commands can then read and change everything your user can.

## The three profiles

```
nexus run --sandbox :workspace  "..."
nexus run --sandbox bwrap:read-only "..."
nexus run --sandbox docker:network "..."
```

The value is `[engine]:profile`. `engine` is `auto`, `bwrap` or `docker` and defaults to `auto`; the profile is `:workspace`, `:read-only` or `:network`. The match is exact and case-sensitive. An unknown value, `:full-access`, `none:workspace` and similar are refused with the list of valid values; nothing falls back to an unconfined run. `docker:read-only` is refused: read-only confinement needs Bubblewrap. The engine words alone (`auto`, `bwrap`, `docker`, `none`) work as before and name no profile.

| Profile | Same as | Network | What it means |
|---|---|---|---|
| `:workspace` | `--sandbox` | off | Writes only inside the workspace; `$HOME` masked. |
| `:read-only` | `--read-only` (and `--sandbox <engine>` when an engine is named) | off | No writes anywhere; commands see only the workspace and the runtime. It puts the session in read-only mode exactly as `--read-only` does, so it also wins over `--yes`, `--approve` and `--full-access` on the same command line. |
| `:network` | `--sandbox --sandbox-network` | on | As `:workspace`, with the network on. |

Network rules:

- `--sandbox-network` together with `:workspace` or `:read-only` is an error (these profiles have no network); use `:network`.
- `NEXUS_SANDBOX_NETWORK=1` in the operator environment is ignored under `:workspace` and `:read-only`, with a notice. A named profile fixes the network posture of the run.
- Without a profile, `--sandbox-network` and `NEXUS_SANDBOX_NETWORK` behave as they always did.

## Seeing the effective profile

- `nexus doctor` / `/doctor`: the `sandbox.confinement` finding names the profile, its source, the engine, the network and the residual holes; the JSON report carries `posture.profile` and `posture.profileSource` (report `schemaVersion` stays 2).
- REPL `/status` and the TUI status line: `sandbox:` shows `:workspace (bwrap, network off, --sandbox :workspace)` when a profile was named, and the text it always showed (`off`, `on`, `bwrap`, ...) otherwise. The TUI adds `profile: ...` when the label says something the sandbox text does not (for example `:read-only` while the sandbox text is `off`).
- Sidecar `session.state`: `posture.profile` (optional string: `:workspace`, `:read-only`, `:network` or `unconfined`) next to `posture.sandbox`. It is additive; the protocol version stays 1.
- Sandbox denial events (receipts and flight records, VR-3) carry the session's named profile in `profile`, and `default` when none was named or the denial came from `nexus verify`.

With no named profile the label is still derived: `--sandbox` is `:workspace`, `--sandbox` with the network on is `:network`, and read-only mode is `:read-only`. A stricter setting from elsewhere replaces a named profile and says what decided it (for example `read-only mode (in place of --sandbox :workspace)`).

`nexus doctor` and bare read-only: read-only mode confines `run_command` in Bubblewrap whether or not a `--sandbox` engine was selected, but with none selected the native worker runs on the host. Doctor says so (the worker "runs outside any sandbox", and the `--sandbox` HOME mounts are not listed) and warns when `bwrap` is not installed, because read-only mode then refuses commands. Add an engine (`--sandbox bwrap:read-only`) to confine the worker too.

## What a profile cannot do

A profile is a confinement bundle. It cannot:

- disable verification-path protection (edits to tests, CI and verifier files still need an operator decision);
- grant allow-always or change any approval decision; the approval mode, `--yes` and full access are resolved before and apart from the profile;
- bypass managed policy (below) or the verification ladder; a sandbox is not a verdict.

## Composition with managed policy

The order in `buildConfig` is: the approval request and its managed-policy clamp first; then the profile is expanded into the flags above; then the sandbox clamp and the network clamp run on the result; the effective network choice is recorded only after every clamp has passed (a refused build leaves no network permission behind). The stricter of profile and policy applies, and a profile is never looser than either:

| Policy key | Effect on a profile |
|---|---|
| `sandbox.required` | `--sandbox none` is refused; a profile always has a sandbox on. With no `--sandbox` the sandbox is switched on (`auto`) and shown as `:workspace`. |
| `sandbox.forbid_network` | `--sandbox :network` is refused, naming the policy source; `:workspace` and `:read-only` are unaffected. |

See [MANAGED_POLICY.md](MANAGED_POLICY.md) for the keys and the refusal text.

## `nexus verify --sandbox` does not take profiles

`nexus verify --sandbox` confines verification processes and accepts only `auto`, `bwrap`, `docker` or `none`. A profile there is a usage error (`--sandbox takes auto, bwrap, docker or none`). Verification keeps its own defaults and its own `--sandbox-network` rule (decision D-SB1-5).

## Linked worktrees

Under Bubblewrap, a command in a linked worktree (`git worktree add`) can read its repository's Git directory, so `git status`, `git log`, `git diff` and `git worktree list` work. The directory is read-only, the worktree's own part included: `git add` and `git commit` fail there. Run them in your own terminal, or let Nexus commit for you.

Git settings can hold credentials, so the command sees a configuration with the repository's format only. Everything else in there that is not Git's own state or history is hidden: per-worktree configuration, files the configuration includes, hooks, other tools' files, and the submodules of the main and other checkouts. This covers what lies in the Git directory itself: a file elsewhere that the configuration includes, or that a symbolic link in the directory leads to, stays as readable as the profile makes the rest of the host. When the layout does not allow the hiding (the configuration is not a plain file, is larger than 64 KiB, or includes a file that lies among Git's own state, for example), the whole Git directory is hidden: Git does not work there, other commands do. A repository extension that Nexus does not know, or with a value that Git does not give it, appears as `unknown-to-nexus` without its value; Git refuses such a repository in format version 1. The remote that `extensions.partialClone` names appears as `hidden-by-nexus`. If the worktree's own pointer files are not in the form Git writes, Nexus does not treat it as a linked worktree, and `:workspace` and `:network` then show its Git directory as they show the rest of the host.

On macOS a command in a linked worktree cannot read its repository's Git directory, also when the repository is in a directory that commands can read, such as `/usr/local`. Git does not work there.

## Git settings and hooks

Git runs programs that its configuration and hooks name, and Nexus runs Git on your behalf outside the sandbox. So a sandboxed command cannot change them:

- `.git/config`, `.git/config.worktree`, `.git/hooks`, files the configuration includes from inside the workspace, and the same files of submodules and linked worktrees are read-only. Everything else in `.git` stays writable: commits, branches, merges and stashes work.
- `git config`, `git remote add`, `git submodule add` and setting an upstream branch fail. The command's result carries a `sandbox_note` with the reason. Make the change in your own terminal; the next command sees it. For one command, `git -c name=value` works.
- A repository that uses `extensions.worktreeConfig` also has `.git/worktrees` read-only, so `git worktree add` fails there.
- A missing `.git/config` or `.git/hooks` is created empty, so that it can be held. So is `.git/commondir`, a file with which Git can be sent to another directory's settings: Nexus creates it naming the repository itself, which changes nothing for Git. You can delete it; the next sandboxed command creates it again. A read-only session creates nothing and holds all of `.git`.
- A command does not start when the lock cannot be made. The message names the cause: `.git/hooks`, `.git/modules` or `.git/worktrees` is or contains a symbolic link, the configuration includes a file inside the workspace that does not exist or that is reached through a link there, or `PATH` leads into the workspace and no `git` is installed elsewhere.
- A command also does not start while another one is running in a workspace whose Git settings just changed. Run it again when the first has finished. Background services started before the change end with the old sandbox; the next command's `sandbox_note` names them.
- Nexus's own Git calls refuse a repository whose configuration was redirected, a submodule whose own settings name a program or that has a `post-index-change` hook, and, for a repository made during the session, any hook, conditional include or setting that names a program. The settings Git LFS writes are accepted. The refusal names the file.

Limits:

- A command that is already running when you change a setting yourself is no longer held to the lock; the next command is.
- A command that makes a repository at the top of the workspace can also change its settings and hooks until it ends; the lock starts with the next command. Nexus's own Git calls check such a repository, but Git in your terminal does not: review its `.git/config` and `.git/hooks` before you use it there.
- A repository whose Git directory lies elsewhere in the workspace (`git init --separate-git-dir`) is not locked: later commands can change its settings and hooks. Nexus's own Git calls refuse such a repository at the top of the workspace; do not count on that for a nested one. Its `.git` is a file that names the directory; review the `config` and `hooks` there before you use Git in it.
- A repository nested below the workspace's own, other than a submodule kept in `.git/modules`, is not locked: every later command can change its settings and hooks too. An earlier review does not cover those changes, so review again before each use of Git there.
- A repository made during a session counts as yours once Nexus is restarted. Review its `.git/config` and `.git/hooks` first.
- Hook scripts kept in the work tree (for example `.husky/`) are ordinary source files. A command can edit them, and they run when you commit.
- When `PATH` has a directory inside the workspace, or inside another one used since Nexus started (an activated virtual environment, `node_modules/.bin`), or one of these programs on `PATH` is a link into it, Nexus takes `git`, `git-lfs`, `ssh` and `gpg` from elsewhere on `PATH`; one that is not installed elsewhere fails instead. Other programs that Nexus or your own shell starts by name can still come from the workspace.

## Residual holes

What each profile does not protect against, as `nexus doctor` prints it. A sandbox here is a mount and network namespace, not a second account.

**All profiles**

- Bubblewrap uses namespaces and the Nexus seccomp filter, which blocks a fixed list of system calls; the rest stay reachable. macOS uses Seatbelt policy, which limits files, network and signals to other processes but gives commands no namespaces of their own
- commands run as the operator's own user: the sandbox is a mount and network namespace, not a second account
- MCP servers and plugins are not sandboxed

**`:workspace` and `:network`**

- broad host reads: `/` is bound read-only, so `/etc`, `/usr` and every other world-readable file outside `$HOME` can be read
- the writable workspace includes the rest of `.git` (see [Git settings and hooks](#git-settings-and-hooks)) and ignored trees such as `node_modules`, which tools run later on the host may execute
- toolchain directories under `$HOME` (`PATH` entries and the fixed list) are readable
- under engine `auto` with no engine available the native worker runs unconfined, while commands are still refused

**`:network` only**

- Bubblewrap uses a host allowlist proxy; data can still be sent to allowed hosts. Docker and Seatbelt have no such proxy, so commands with the network on are refused there

**`:read-only` only**

- everything in the workspace is readable, including secrets kept in it

**Unconfined (no sandbox, no read-only)**

- commands run on the host as the operator's user, with the scrubbed command environment as the only limit

## Example

[`examples/sandbox-profiles/`](../examples/sandbox-profiles/) prints the effective profile of each of the three profiles with `nexus doctor --json`; it needs no model.


## Explicit dangerous bypass

For an operator-controlled session, `--dangerously-bypass-approvals-and-sandbox`
or `--dangerously-skip-permissions` runs commands on the host and skips ordinary
approval prompts. Use only in an environment you independently trust and isolate.
Workspace configuration cannot enable this mode. Managed policy restrictions,
read-only roles and worktree isolation requirements continue to apply. The flag
cannot be combined with `--sandbox`, `--sandbox-network`, `--worktree`,
`--worktree-branch`, `--read-only`, `--mode read-only`, `--mode review` or
`--approve`. `--yes` and `--mode auto` are accepted.

The CLI and TUI display a warning. Session records and audit exports identify
bypassed sessions, and worktree verification receipts authenticate the bypass
fields with their HMAC. Resuming a session without the flag does not enable
bypass and retains its recorded history.

Dangerous bypass has no sandbox restrictions: commands run with the operator's
host permissions.
