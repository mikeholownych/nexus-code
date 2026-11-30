# @nexus-code-ai/nexus-code

Auditable AI coding CLI with independent verification.

## Install

```bash
npm install -g @nexus-code-ai/nexus-code
```

## Usage

```bash
nexus --version
nexus --help
```

The npm package provides the Node.js CLI (`nexus`, with `harness` retained as an alias). It does not include the Rust `harness-core` worker or the `nexus-tui` binary. Commands that use workspace tools need a compatible worker. For the complete supported Linux x86-64 installation, use the [versioned GitHub release](https://github.com/mikeholownych/nexus-code/releases), which includes the CLI, worker, and TUI. If you intentionally use the npm CLI with separately installed components, set `NEXUS_HOME` to the release installation directory or set `NEXUS_CORE_BIN` to a compatible `harness-core` executable. The npm package by itself does not provide the TUI.

## License

MIT
