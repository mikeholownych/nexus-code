# Nexus Code

**Nexus Code** is a local AI-assisted coding client designed to make agent work **recoverable**, **isolated**, and **verifiable before merge**.

- **Recoverable operations:** Long-running jobs persist progress and support bounded crash recovery without silently re-running uncertain external actions. See [Detached Runner](RUNNER.md).
- **Isolated changes:** Run speculative edits in dedicated Git worktrees with `--worktree` or `--worktree-branch <name>` rather than mutating your active checkout. See [Git Worktrees](WORKTREES.md).
- **Verified merges:** Verification receipts are bound to the exact Git tree with a SHA-256 digest. `nexus worktree merge` requires a passing receipt unless explicitly waived with `--no-verify-receipt --reason`.

![Nexus Code interactive TUI showing a live unified diff](assets/tui-diff.png)

---

## Quick Start

### 1. Install

On Linux x86-64 (glibc 2.35+ and Node.js 22+):

```sh
curl -fsSL https://raw.githubusercontent.com/mikeholownych/nexus-code/main/install.sh | sh
```

Ensure `~/.local/bin` is on your `PATH` (or pass `-s -- --modify-path` to the installer):

```sh
export PATH="$HOME/.local/bin:$PATH"
```

### 2. Configure an Inference Endpoint

Nexus Code works with OpenAI-compatible local servers (Ollama, llama.cpp, vLLM, LM Studio) as well as cloud providers.

```sh
mkdir -p "$HOME/.config/nexus" && chmod 700 "$HOME/.config/nexus"
cat > "$HOME/.config/nexus/config.env" <<'EOF'
LOCAL_LLM_ENDPOINT=http://localhost:1234/v1
LOCAL_LLM_MODEL=your-loaded-model
LOCAL_LLM_API_KEY=local
EOF
chmod 600 "$HOME/.config/nexus/config.env"
```

- Setting up Ollama, vLLM, LM Studio, or llama.cpp? See [Local Servers](LOCAL_SERVERS.md).
- Connecting Anthropic, OpenAI, or another cloud API? See [Cloud Providers](CLOUD_PROVIDERS.md).

### 3. Run Your First Session

From any project directory:

```sh
nexus doctor
nexus
```

- Running `nexus` in an interactive terminal opens the Ratatui TUI.
- Use `nexus repl` for a plain-text REPL, or `nexus run "<task>"` for non-interactive execution.
- By default, Nexus starts in `review` posture and asks before editing files, running shell commands, or making network requests.

---

## Documentation Map

| Topic | Guide |
|---|---|
| Interactive TUI, slash commands, postures, and approvals | [User Manual](USER_MANUAL.md) |
| Everyday CLI workflows and session recovery | [Client Guide](CLIENT_GUIDE.md) |
| Local model servers (Ollama, vLLM, LM Studio, llama.cpp) | [Local Servers](LOCAL_SERVERS.md) |
| Cloud providers and credential handling | [Cloud Providers](CLOUD_PROVIDERS.md) |
| Isolated Git worktrees and receipt-gated merges | [Git Worktrees](WORKTREES.md) |
| Detached background jobs and crash recovery | [Detached Runner](RUNNER.md) |
| Machine-readable NDJSON event streaming | [Stream JSON Output](STREAM_JSON.md) |
| Running `nexus verify` in GitHub Actions / CI | [Verify in CI](VERIFY_IN_CI.md) |
| Model Context Protocol (MCP) tool servers | [MCP Guide](MCP_GUIDE.md) |
| Sandbox profiles and OS isolation | [Sandbox Profiles](SANDBOX_PROFILES.md) |
| System architecture (Rust TUI + TypeScript sidecar + `harness-core`) | [Architecture](ARCHITECTURE.md) |
| Diagnostics and common environment issues | [Doctor & Troubleshooting](DOCTOR_TROUBLESHOOTING.md) |
| Building from source, test suites, and packaging | [Development Guide](DEVELOPMENT.md) |
