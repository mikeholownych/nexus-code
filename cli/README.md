# @nexus-code-ai/nexus-code

Nexus Code exists to make AI-assisted coding work **recoverable, isolated, and verifiable before merge**. Supported long-running jobs persist progress and allow bounded recovery after a crash. Agent edits can live in separate Git worktrees. Before `nexus worktree merge`, Nexus requires a passing verification record bound to the exact Git tree; verification receipts carry a SHA-256 digest. Skipping the merge gate requires an explicit waiver with a recorded reason.

This package supplies the Node.js CLI. The complete Linux installation also needs the Rust workspace worker and TUI.

## Install

Use the [GitHub release installer](https://github.com/mikeholownych/nexus-code#quick-start), which installs the CLI, worker, and TUI together. The npm registry does not serve the current release.

```bash
curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | sh
```

## Usage

```bash
nexus --version
nexus --help
```

The npm package provides the Node.js CLI (`nexus`, with `harness` retained as an alias). It does not include the Rust `harness-core` worker or the `nexus-tui` binary. Commands that use workspace tools need a compatible worker. For the complete supported Linux x86-64 installation, use the [versioned GitHub release](https://github.com/mikeholownych/nexus-code/releases), which includes the CLI, worker, and TUI. If you intentionally use the npm CLI with separately installed components, set `NEXUS_HOME` to the release installation directory or set `NEXUS_CORE_BIN` to a compatible `harness-core` executable. The npm package by itself does not provide the TUI.

## License

MIT
