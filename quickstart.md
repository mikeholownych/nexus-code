# Nexus Code quickstart

Nexus Code is a local coding client.

## Install

On Linux x86-64 with glibc 2.35 or newer and Node.js 22 or newer:

```sh
curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | sh
```

By default, Nexus runs commands in a [Bubblewrap](https://github.com/containers/bubblewrap) sandbox, and a session does not start without it unless you choose Docker with `--sandbox docker` or run commands unconfined with `--sandbox none`. If it is missing, the installer asks whether to install it with your package manager. It never asks in CI or without a terminal; it prints the command instead. To install it yourself:

```sh
sudo apt-get update && sudo apt-get install -y bubblewrap
```

If it is installed and a session still refuses to start, see [Linux sandbox setup](docs/SANDBOX_PROFILES.md#linux-setup).

The installer downloads the matching versioned client archive and `SHA256SUMS` from this repository's GitHub Release, verifies the archive, and installs under `~/.local/lib/nexus`. It adds a `nexus` symlink in `~/.local/bin`; it does not edit shell startup files, and it uses `sudo` only if you agree to install Bubblewrap. If `~/.local/bin` is not in `PATH`, add it yourself:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

Or pass `--modify-path` to have the installer add it to your shell profile for you (opt-in; nothing outside `~/.local` is written otherwise):

```sh
curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | sh -s -- --modify-path
```

Without `NEXUS_VERSION`, the installer follows the latest stable release. To pin a version or install a prerelease, set `NEXUS_VERSION` to a tag already published on [GitHub Releases](https://github.com/mikeholownych/nexus-code/releases). The `v1.4.0` examples below use the current stable tag; replace it with another published tag if you need a different version:

```sh
curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | NEXUS_VERSION=v1.4.0 sh
```

For inspect-before-running, download [install.sh](https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh), read it, then run `sh install.sh`.

The release package includes the TypeScript client, production Node dependencies, `harness-core`, and the Ratatui `nexus-tui` binary. Node is an external runtime prerequisite. Current release support is limited to Linux x86-64/glibc; macOS, Windows, ARM, musl, and other architectures are not claimed.

### Installer options

The installer accepts flags (pass them after `sh -s --` when piping) and the equivalent environment variables. Flags override environment variables.

| Flag | Environment variable | Default | Purpose |
|---|---|---|---|
| `-h`, `--help` | — | — | Print usage and exit |
| `-v`, `--version <tag>` | `NEXUS_VERSION` | latest stable | Install a specific release tag |
| `--prefix <dir>` | `NEXUS_PREFIX` | `~/.local` | Install prefix |
| `--force` | `NEXUS_FORCE=1` | off | Reinstall even if the version is present |
| `--modify-path` | `NEXUS_MODIFY_PATH=1` | off | Add the bin dir to your shell profile |
| `--no-modify-path` | — | on | Never modify a shell profile |
| `--binary <path>` | — | — | Install from a local release archive (no network) |
| `--allow-sudo` | `NEXUS_INSTALL_ALLOW_SUDO=1` | off | Permit an intentional root install |
| `--verify-attestation <auto\|0\|1>` | `NEXUS_VERIFY_ATTESTATION` | `auto` | Provenance verification policy |
| — | `NEXUS_RELEASE_BASE_URL` | GitHub releases | Override the download base URL |
| — | `NEXUS_RELEASES_API` | GitHub API | Override the releases API URL |
| — | `NEXUS_CONNECT_TIMEOUT` | `15` | curl connect timeout (seconds) |
| — | `NEXUS_MAX_TIME` | `120` | curl total timeout (seconds) |
| — | `GITHUB_TOKEN` | — | Raises the API rate limit; never printed |
| — | `TMPDIR` | `/tmp` | Temporary directory |

Examples:

```sh
# Pin a version and install into a custom prefix
curl -fsSL .../install.sh | sh -s -- --version v1.4.0 --prefix "$HOME/.local-nexus"

# Offline install from an archive you already downloaded and verified
sh install.sh --binary ./nexus-linux-x86_64-v1.4.0.tar.gz
```

The installer refuses to overwrite a package-manager-managed install (use that package manager instead) and warns when run from inside a Nexus source checkout (use `git pull && make build`). Pass `--force` to override either.

## Configure an inference endpoint

Nexus works with an OpenAI-compatible local endpoint such as LM Studio or vLLM. Start that server and load a model first. For example:

```sh
mkdir -p "$HOME/.config/nexus"
chmod 700 "$HOME/.config/nexus"
cat > "$HOME/.config/nexus/config.env" <<'EOF'
LOCAL_LLM_ENDPOINT=http://localhost:1234/v1
LOCAL_LLM_MODEL=your-loaded-model
LOCAL_LLM_API_KEY=local
EOF
chmod 600 "$HOME/.config/nexus/config.env"
```

Use your endpoint's actual model ID. Nexus automatically discovers the loaded context window from LM Studio (`/api/v0/models`), llama.cpp (`/props`), vLLM (`/v1/models`), and Ollama (`/api/show`), or you can override it with `--context-limit` (`NEXUS_CONTEXT_LIMIT`). For HTTPS servers using a private certificate authority, set `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` in `~/.config/nexus/config.env`. Do not put real credentials in a project `.env`, shell history, or this example. See [Local servers](docs/LOCAL_SERVERS.md) for per-server setup and [Cloud providers](docs/CLOUD_PROVIDERS.md) for cloud provider and credential handling.

## First run

From a project directory:

```sh
nexus doctor
nexus
```

Enter a small task, review requested actions, and inspect the reported turn outcome. On a terminal, running `nexus` with no arguments opens the live TUI; in non-interactive environments or with `nexus repl`, it opens the interactive REPL. For non-interactive tasks, run `nexus run "<task>"`. Use `nexus --help` and `/help` for implemented commands.

### Folder trust and tool permissions

By default, Nexus opens in `review` posture, asking for your explicit confirmation before executing shell commands, file modifications, network egress, or test suites. Folder trust is separate: it controls whether project instructions and workspace integrations are loaded.

If this is your own repository and you want autonomous execution, trust it:

```sh
nexus trust .
```

Trusting a folder does not change its tool permission mode. Pass `--mode auto` to allow writes and commands without approval; network access still asks the first time each origin is used. Pass `--yes` (or set `NEXUS_APPROVAL_MODE=auto`) for full access without approval prompts, including network access. Use `--approve` or `--mode review` to require approval, and `--read-only` for read-only operation.

Nexus reports `VERIFIED` only when its selected verifier passes and the operator has declared the product files for that task before it starts. For example: `nexus run --deliverable-file src/math.ts "Fix the addition defect"`; repeat `--deliverable-file` for each expected product file. The scope must use literal workspace-relative paths and cannot name tests. A passing suite without a declared scope is regression evidence (`REGRESSION_FREE`), not proof that the requested product change was verified. `UNVERIFIED`, `BLOCKED`, and `LIMIT_REACHED` remain distinct outcomes; a completed model response alone does not mean the work is correct.

Resuming a saved session or durable task keeps verification pending because local session and task files do not authenticate their own history. No generic verifier is currently trusted to clear that obligation after recovery: even an external test runner can execute workspace-controlled tests. A resumed task may continue, but it remains `UNVERIFIED`. Before starting a new task to establish a new baseline, the operator must review the workspace state, including ignored and untracked files and verifier/test definitions, and restore or remove any state that is not trusted. A clean Git status alone does not establish that ignored files or external acceptance inputs are trustworthy. A future verifier could replace this manual boundary only after its implementation and acceptance inputs are independently bound outside candidate control. A current-invocation `--authoritative-verifier` alone does not clear recovered obligations.

## Upgrade and remove

Check whether a newer release is published:

```sh
nexus upgrade --check
```

To upgrade in-place to the latest stable release:

```sh
nexus upgrade
```

To target or reinstall an exact pinned version:

```sh
nexus upgrade --version v1.0.0
```

Inside the interactive live TUI, run `/upgrade` or `/upgrade --check`. An upgrade requires deliberate modal confirmation before modifying the installation. In scripts or CI, non-interactive upgrades require `--yes`.

Alternatively, run the installer pipeline to reinstall or upgrade:

```sh
curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | NEXUS_VERSION=v1.4.0 sh
```

Removal is manual and limited to Nexus-owned paths:

```sh
rm "$HOME/.local/bin/nexus"
rm -rf "$HOME/.local/lib/nexus"
```

User configuration, credentials, sessions, and project `.nexus` data are retained.

## Build from source

See [Development and release](docs/DEVELOPMENT.md). Source builds require Rust, Cargo, Node.js 22+, npm, a C toolchain, and platform libraries. The release installer is the recommended path for supported Linux x86-64 systems.
