<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/nexus-logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/nexus-logo-light.svg" />
    <img alt="Nexus Code" src="docs/assets/nexus-logo-light.svg" width="360" height="72" />
  </picture>

  <p>
    <img src="docs/assets/nexus-review.gif" alt="Nexus Code keeps a draft prompt intact while you switch a Rust diff from unified to side-by-side review." />
  </p>

  <p><strong>Open-source local AI coding agent &amp; CLI built to make agentic engineering recoverable, isolated, and verifiable before merge.</strong></p>

  <p>
    <a href="https://github.com/mikeholownych/nexus-code/releases"><img src="https://img.shields.io/github/v/release/mikeholownych/nexus-code?include_prereleases&style=flat-square&color=blue" alt="GitHub Release" /></a>
    <a href="https://github.com/mikeholownych/nexus-code/actions"><img src="https://img.shields.io/github/actions/workflow/status/mikeholownych/nexus-code/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
    <a href="https://github.com/mikeholownych/nexus-code/discussions"><img src="https://img.shields.io/github/discussions/mikeholownych/nexus-code?style=flat-square&color=8957e5&label=Discussions" alt="GitHub Discussions" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT%20%7C%20Apache--2.0-yellow.svg?style=flat-square" alt="License" /></a>
    <a href="docs/DEVELOPMENT.md#release-package"><img src="https://img.shields.io/badge/Platform-Linux%20x86__64-orange?style=flat-square" alt="Platform" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%E2%89%A522-brightgreen?style=flat-square" alt="Node.js" /></a>
    <a href="https://www.rust-lang.org/"><img src="https://img.shields.io/badge/Rust-2024%20%7C%201.85%2B-red?style=flat-square" alt="Rust" /></a>
  </p>

  <p><strong>English</strong> | <a href="README.zh-CN.md">简体中文</a></p>
</div>

Powered by a native Rust Ratatui terminal UI, sandboxed Rust workspace tools, Git worktree isolation, and universal LLM support (Ollama, vLLM, llama.cpp, LM Studio, Anthropic Claude, OpenAI, Gemini, Bedrock, and MCP).

> **Release status:** the latest stable release is [v1.4.1](https://github.com/mikeholownych/nexus-code/releases/tag/v1.4.1). See [`docs/releases/v1.4.1.md`](docs/releases/v1.4.1.md) for qualification evidence and known limits.

<details>
<summary><strong>Table of Contents</strong></summary>

- [Why Nexus Code?](#why-nexus-code)
  - [Durability & Verification Guarantees](#durability--verification-guarantees)
- [Quick Start](#quick-start)
  - [Installation](#1-installation)
  - [Inference Setup](#2-inference-setup)
  - [First Run](#3-first-run)
- [Architecture Overview](#architecture-overview)
- [Execution Modes & Workflows](#execution-modes--workflows)
  - [Interactive TUI](#interactive-terminal-ui)
  - [Command-Line REPL](#command-line-repl)
  - [Autonomous Non-Interactive Run](#autonomous-task-execution)
  - [Use in CI (GitHub Action)](#use-in-ci-github-action)
- [Core Capabilities](#core-capabilities)
  - [Security & Sandboxing](#defense-in-depth-sandboxing)
  - [Git Worktree Isolation](#git-worktree-isolation)
  - [Human-in-the-Loop Controls](#human-in-the-loop-hitl-approvals)
  - [Context Budgeting & Cost Governance](#context-budgeting--cost-governance)
  - [Universal Model Ecosystem & MCP](#universal-model-support--mcp)
- [Common Commands & Slash Actions](#common-commands--slash-actions)
- [Building from Source](#building-from-source)
- [Repository Structure](#repository-structure)
- [Documentation Index](#documentation-index)
- [Contributing & Community](#contributing--community)
- [License](#license)

</details>

---

## Why Nexus Code?

Nexus makes three commitments for supported workflows:

- **Recoverable operations:** Long-running jobs persist their progress and can resume after interruption within bounded recovery limits. A crash does not make an in-flight external action safe to repeat automatically; uncertain outcomes are reconciled before recovery. See [runner recovery](docs/RUNNER.md).
- **Isolated changes:** Pass `--worktree` (ephemeral) or `--worktree-branch <name>` (named, kept) to put agent edits in a separate Git worktree instead of the active checkout. Worktree isolation is opt-in for interactive runs. See [Git worktree isolation](docs/WORKTREES.md).
- **Verified merges:** Verification is tied to the exact Git tree being merged. A verification receipt is an HMAC-SHA256 over that tree and the recorded head, under a key kept in the operator home (`~/.config/nexus/receipt.key`), which the sandbox does not mount. Receipts only resist sandboxed sessions: an unsandboxed process running as you can read that key, or create one, and sign its own receipt. `nexus worktree merge` requires a passing record for that state; bypassing it requires `--no-verify-receipt --reason` and records the operator's reason. See [verification and merge behavior](docs/WORKTREES.md).

### Durability & Verification Guarantees

| Failure / Risk Class | Nexus Code Guarantee | Evidence / Reference |
|---|---|---|
| Mid-operation / mid-stream `SIGKILL` | Durable state recovery with zero silent side-effect replay; uncertain in-flight actions reconcile before resuming | [`docs/RUNNER.md`](docs/RUNNER.md) |
| Unverified merge attempt | Blocked unless a passing HMAC-SHA256 verification receipt matches the exact Git tree; the signature resists sandboxed sessions only (`nexus worktree merge`) | [`docs/WORKTREES.md`](docs/WORKTREES.md) |
| Fault-injection suite (T4) | 45/45 exact-artifact pass (9 fault classes × 5 runs), 0 false `VERIFIED` claims | [`docs/releases/v1.3.1.md`](docs/releases/v1.3.1.md) |
| Untrusted command / egress | `bwrap` sandbox on Linux and Seatbelt on macOS by default, Docker on request (no network by default) + files-only worker + `--read-only` egress & mutation denial | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |

---

## Quick Start

### 1. Installation

On Linux x86-64 (glibc 2.35+ and Node.js 22+):

```sh
# Recommended: GitHub release installer (bundles native Rust TUI + workspace engine)
curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | sh
```

Use the release installer, not npm: the npm registry still serves an earlier release.

Linux also needs [Bubblewrap](https://github.com/containers/bubblewrap), the default sandbox Nexus runs commands in. Without it a session does not start, unless you choose Docker with `--sandbox docker` or run commands unconfined with `--sandbox none` (see [Linux sandbox setup](docs/SANDBOX_PROFILES.md#linux-setup)). The installer offers to install it, and on Ubuntu to load the AppArmor profile it needs. It shows the commands and asks first; both need `sudo`. To install it yourself:

```sh
sudo apt-get update && sudo apt-get install -y bubblewrap
```

The release installer verifies SHA-256 checksums, installs the package into `~/.local/lib/nexus`, and creates a symlink at `~/.local/bin/nexus`. Ensure `~/.local/bin` is in your `PATH`:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

> [!TIP]
> Pass `--modify-path` to add `~/.local/bin` to your shell profile automatically, or see the [installer options](quickstart.md#installer-options) for all flags and environment variables (`--version`, `--prefix`, `--force`, `--binary`, `--verify-attestation`, and more).
>
> ```sh
> curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | sh -s -- --modify-path
> ```

> [!NOTE]
> To pin a release or install a prerelease, set `NEXUS_VERSION` to a tag from [GitHub Releases](https://github.com/mikeholownych/nexus-code/releases):
> ```sh
> curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | NEXUS_VERSION=v1.4.1 sh
> ```

### 2. Inference Setup

Nexus Code connects to any OpenAI-compatible local server (e.g. Ollama, llama.cpp, vLLM, LM Studio) or cloud provider.

Configure your endpoint in `~/.config/nexus/config.env`:

```sh
mkdir -p "$HOME/.config/nexus"
chmod 700 "$HOME/.config/nexus"
cat > "$HOME/.config/nexus/config.env" <<'EOF'
LOCAL_LLM_ENDPOINT=http://localhost:1234/v1
LOCAL_LLM_MODEL=qwen2.5-coder-7b-instruct
EOF
chmod 600 "$HOME/.config/nexus/config.env"
```

For cloud providers (Anthropic Claude or OpenAI), see [Cloud Providers Guide](docs/CLOUD_PROVIDERS.md).

### 3. First Run

Navigate to any git repository and start Nexus Code:

```sh
cd /path/to/your/project
nexus
```

---

## Architecture Overview

Nexus Code uses a hybrid, decoupled architecture:
1. **Front-End & Terminal Experience (`core/src/bin/nexus_tui`):** Rust binary using Ratatui and crossterm for diff rendering, event handling, and terminal management.
2. **Agent Brain & Sidecar (`cli/`):** TypeScript-driven execution loop handling turn dispatch, LLM conversation state, tool calling, Model Context Protocol (MCP), and context compaction.
3. **Workspace Tools Engine (`core/src/` / `harness-core`):** Rust tools implementing file operations, unified diff generation, symbol parsing, and command execution.

```mermaid
graph TD
    User([Developer / Terminal]) <-->|Keystrokes / ANSI Output| TUI[nexus-tui\nRatatui / Rust]
    TUI <-->|NDJSON over stdio| Sidecar[Agent Sidecar\nTypeScript / Node.js 22+]

    subgraph Agent Runtime
        Sidecar --> Context[Context Budgeting & Compaction]
        Sidecar --> Approval[Approval Policy & Egress Guard]
        Sidecar --> Models[Local & Cloud LLMs\nvLLM / Ollama / Anthropic / OpenAI]
        Sidecar --> MCP[Model Context Protocol Hub]
    end

    Sidecar <-->|CLI / NDJSON| CoreTools[harness-core\nRust Native Engine]

    subgraph Workspace ["Workspace (sandbox / opt-in worktree)"]
        CoreTools --> Disk[(Project Workspace)]
        CoreTools -.->|--sandbox| Sandbox[Linux bwrap / Docker]
        Sandbox -.-> Disk
        Worktrees[Optional git worktree\n.nexus/worktrees/branch] -.-> Disk
    end
```

---

## Execution Modes & Workflows

Agent execution has **no default elapsed-time or turn limit**. Use Ctrl+C to interrupt.
Nexus checkpoints every 30 steps and watches for repeated failures without progress.
To opt in, use `nexus run --max-turns 40 --time-limit 90 "Fix the parser"` (minutes).
See [execution settings and resume](docs/COMPACTION_AND_CONTINUITY.md) and [v1.4.2 upgrade notes](docs/EXECUTION_LIMITS_V1_4_2.md).

### Interactive Terminal UI
Running `nexus` in a standard terminal launches the full-screen interactive TUI:
```sh
nexus
```
- Real-time token streaming and syntax highlighting.
- Visual approval prompt for shell execution and file modification.
- Multi-line composer and bracketed paste handling.
- Use `/help` for available slash commands, `/model` to switch providers, or `Esc` to cancel the active turn.

### Command-Line REPL
For terminal multiplexers, remote SSH sessions, or plain terminal workflows:
```sh
nexus repl
```
Provides the full conversational agent with line-based interactive approval prompts.

### Autonomous Task Execution
Execute a targeted objective without the interactive UI and exit when the run finishes:
```sh
nexus run "Add unit tests for the token bucket rate limiter in src/rate_limiter.ts"
```
Approval prompts still apply unless you choose `--mode auto` or `--yes`; see the [User Manual](docs/USER_MANUAL.md). Add `--worktree-branch <name>` to run inside a named worktree that is kept after the run.

### Use in CI (GitHub Action)
Run a verified Nexus task directly in GitHub Actions using [`action/action.yml`](action/action.yml) — the job fails unless the task completes and passes your `authoritative-verifier`:

```yaml
- uses: mikeholownych/nexus-code/action@v1.4.1
  with:
    prompt: Fix the failing tests without changing the tests.
    authoritative-verifier: npm test
    provider: openrouter
    model: anthropic/claude-haiku-4.5
  env:
    OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
```

See [`examples/`](examples/README.md) for runnable workflows (verified completion, worktrees, isolated operations, hooks, library embedding, sandbox profiles, session attach, supervised runner, and full PR workflow). For machine-readable event streaming, use `nexus run --output stream-json` ([schema](docs/STREAM_JSON.md)).

---

## Core Capabilities

### Defense-in-Depth Sandboxing
- **Workspace path jail:** the Rust file tools reject paths outside the workspace, including `..` and symlink escapes.
- **Command sandbox, on by default:** commands run under Bubblewrap (`bwrap`) on Linux and Seatbelt on macOS; `--sandbox docker` selects Docker. If the engine is missing or unusable, a session refuses to start and says how to fix it; it never falls back to running unconfined. `--sandbox none` turns the sandbox off explicitly. Write-mode `bwrap` masks `$HOME` (`~/.ssh`, `~/.aws`, `~/.config/nexus`), binds only toolchain directories read-only (extend with `NEXUS_SANDBOX_HOME_READONLY`), has no network unless you pass `--sandbox-network` (`--yes` does not enable it) and kills commands with the runner. With `bwrap` the native worker (`harness-core`) itself runs inside the same box, so a bug in it has the same limits as a command (Nexus refuses to start it outside the box). Docker runs a digest-pinned image as your uid with all capabilities dropped, a read-only root and no network by default; on Linux the worker runs inside that container too (its commands then run there with the image's `sh`, and `--sandbox docker` refuses to start it outside one). With a sandboxed worker, file tools use a second, files-only worker that refuses to run commands and has no network even with `--sandbox-network`. Files outside `$HOME` stay readable under the sandbox. With `--sandbox none`, host commands run as your user with your filesystem access; `--read-only` masks `$HOME` when `bwrap` is available.
- **Scrubbed command environment:** `run_command` does not inherit provider keys, tokens or `config.env` values. Pass a named variable through with `NEXUS_COMMAND_ENV_PASSTHROUGH` (operator only). With `--sandbox none` a command can still read your files and its parent processes' environment.
- **Egress approval:** the network tools (`fetch_web`, `search_web`, `browser_*`) ask on first use of each origin, except under `--yes`. Shell commands are not covered; the sandbox's network setting is what limits them.

[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) lists each guarantee and its limits.

### Git Worktree Isolation
Eliminate uncommitted workspace pollution with native named worktrees (see [docs/WORKTREES.md](docs/WORKTREES.md)):
- Run speculative features under `.nexus/worktrees/<branch>` (or configured sibling directories) without touching your checked-out files.
- `nexus worktree switch -c <branch>` (or session `/worktree switch -c <branch>`) creates an isolated branch checkout; `nexus run --worktree-branch <branch> "<task>"` runs a task inside one.
- `nexus worktree merge` squashes, rebases, and fast-forwards the branch into the default branch, then removes the worktree. It needs a recorded passing verification (or `--no-verify-receipt --reason`); `--ai-message` drafts the commit message with your configured model.
- `nexus worktree prune` removes worktrees already integrated into the default branch (`--dry-run` first), `nexus worktree remove <branch>` removes one, and `nexus worktree list --json` inspects them.

### Human-in-the-Loop (HITL) Approvals
Stay in complete control of changes:
- **`review` mode (default):** Prompts for confirmation before file writes, shell commands, or network calls. `--yes` bypasses all prompts.
- **`auto` mode (`--mode auto`):** Writes and commands run without approval; the network tools still ask on first use of each origin (shell commands are not subject to egress approval).
- **`read-only` mode (`--read-only`):** Explores code without permitting modifications or non-read commands.

### Context Budgeting & Cost Governance
- Tracks token use against the model's context limit.
- Compacts older conversation turns when context headroom shrinks.
- Optional cloud ceilings via `NEXUS_CLOUD_MAX_REQUESTS`, `NEXUS_CLOUD_MAX_TOKENS` and `NEXUS_CLOUD_MAX_COST_USD`.

### Universal Model Support & MCP
- Local inference: native support for llama.cpp, Ollama, and vLLM (see [docs/LOCAL_SERVERS.md](docs/LOCAL_SERVERS.md)).
- Cloud provider support with secret redaction and configurable cost governance (see [docs/CLOUD_PROVIDERS.md](docs/CLOUD_PROVIDERS.md)).
- MCP client: connect external MCP servers (`.mcp.json` or `~/.config/nexus/mcp.json`) to expose their tools; see [docs/MCP_GUIDE.md](docs/MCP_GUIDE.md).

---

## Common Commands & Slash Actions

| Command | Shortcut | Description |
|---|---|---|
| `/help` | `/?` | List the slash commands and keybindings |
| `/model` | — | Choose a model from any connected provider (press Ctrl+P inside the picker to connect one) |
| `/status` | — | Show workspace, model, mode, endpoint, and session info |
| `/worktree` | — | Manage the speculative worktree and named worktrees (`status`, `discard`, `list`, `path`, `switch`, `remove`, `copy-ignored`, `prune`, `merge`) |
| `/diff` | — | Show uncommitted changes as a syntax-highlighted unified diff |
| `/commit` | — | Commit changes; suggests a conventional commit message if omitted |
| `/doctor` | — | Diagnose configuration, endpoint, engine, shell, and session state |
| `/tokens` | — | Display context window use and session token totals |
| `/receipt` | — | Show turn outcome, verifier evidence, and validation receipt |
| `/clear` | — | Reset conversation context for a clean task turn |
| `/exit` | `Ctrl+C` | Quit (`Ctrl+C` cancels a running turn, twice to quit; quits when idle and empty) |

---

## Building from Source

### Prerequisites
- **Linux x86-64** with glibc 2.35+
- **Node.js** 22.0.0 or higher & `npm`
- **Rust** 2024 edition (MSRV 1.88.0+, pinned toolchain 1.95.0 in `rust-toolchain.toml`) & `cargo`
- **C compiler & linker** (`gcc` or `clang`), `make`, `pkg-config`

### Build Steps

```sh
# 1. Clone repository
git clone https://github.com/mikeholownych/nexus-code.git
cd nexus-code

# 2. Install CLI dependencies
npm ci --prefix cli

# 3. Build native Rust binaries and TypeScript distribution
make build

# 4. Run test suites
make test
```

For running comprehensive CI tests locally (including bubblewrap isolation fixtures):
```sh
sudo make test-ci
```

---

## Repository Structure

```
nexus-code/
├── cli/                   # TypeScript agent brain, REPL, slash router, and sidecar
│   ├── src/               # Agent loops, sandbox adapters, tokens, and git integrations
│   └── test/              # Integration and unit tests
├── core/                  # Rust workspace tools and Ratatui terminal UI
│   ├── src/bin/nexus_tui/ # Live TUI: views, diff cards, composer, markdown
│   └── src/               # File operations, sandboxing, unified diffs, syntax
├── docs/                  # Architecture specs, user manuals, and provider guides
├── experiments/           # Experiment and measurement records, including the Cloudflare Artifacts vertical slice
├── scripts/               # Release packaging, CI runners, and security gates
└── tasks/                 # Working notes: plan and lessons
```

---

## Documentation Index

Explore our comprehensive guides in the [`docs/`](docs/) directory:

- **[User Manual](docs/USER_MANUAL.md):** Complete guide to interactive workflows, approval postures, and session management.
- **[Quickstart Guide](quickstart.md):** Installation, configuration, and running your first task.
- **[Architecture Reference](docs/ARCHITECTURE.md):** Deep dive into the process model, security guarantees, and execution loop.
- **[Worktree Operations](docs/WORKTREES.md):** Guide to isolated branching, receipt gates, and receipt-gated merges.
- **[Local Servers Guide](docs/LOCAL_SERVERS.md):** Instructions for configuring Ollama, LM Studio, vLLM, and llama.cpp.
- **[Cloud Providers Guide](docs/CLOUD_PROVIDERS.md):** Setup for Anthropic, OpenAI, custom endpoints, and secret redaction.
- **[Developer & Release Guide](docs/DEVELOPMENT.md):** Contributing, local test gates, reproducible builds, and releases.
- **[Doctor & Troubleshooting](docs/DOCTOR_TROUBLESHOOTING.md):** Diagnosing common environment, sandbox, and provider issues.

---

## Contributing & Community

Contributions are welcome:

- **Contribution Guidelines:** Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting pull requests.
- **Code of Conduct:** We expect all participants to uphold our community standards outlined in [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- **Security Disclosures:** For vulnerability reporting, consult [SECURITY.md](SECURITY.md).
- **Governance:** Project governance and maintainer policies are documented in [GOVERNANCE.md](GOVERNANCE.md).
- **Support Channels:** Find help or join discussions via [SUPPORT.md](SUPPORT.md) and [GitHub Discussions](https://github.com/mikeholownych/nexus-code/discussions).

---

## License

Nexus Code is dual-licensed open-source software:
- The TypeScript agent, CLI, and sidecar (`cli/`) and root repository files are licensed under the **[MIT License](LICENSE)**.
- The Rust workspace tools and native terminal UI (`core/`) are licensed under the **[Apache-2.0 License](https://www.apache.org/licenses/LICENSE-2.0)** (see `core/Cargo.toml`).

## Star History

<a href="https://www.star-history.com/?repos=mikeholownych%2Fnexus-code&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=mikeholownych/nexus-code&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=mikeholownych/nexus-code&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=mikeholownych/nexus-code&type=date&legend=top-left" />
 </picture>
</a>
