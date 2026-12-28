# Nexus Desktop workbench and workspace architecture

**Scope change · owner decision, 26 December 2026** — Nexus Desktop moves out of v1.4.2 to a later release. This document stays as the design for that release. Nothing in it gates v1.4.2.

Design baseline · 15 December 2026 · v1.4.2 · Proposed requirements

This specification supersedes the exploratory Linux-first proposal. Keep the comprehensive IDE scope, dedicated desktop/ package and bundled runtime. Develop Windows, macOS and Linux together. Each client supports local work and SSH to Linux x86_64 and arm64.

## 01  Visual system

| Role | Value | Application |
| --- | --- | --- |
| Frame | #0A0C0F | Native control surround, activity rail and host switcher |
| Canvas | #0D0F12 | Editor, split diff, receipt inspector canvas and terminal |
| Inspector | #111318 | Explorer, agent rail and drawer chrome |
| Card | #14171D | Approvals, receipt cards, modals and composer |
| Divider | #262930 | One CSS pixel at each shared edge, no dock shadows |
| Selected | #1D2129 | Current file or line with a second non-color cue |
| Prose / key | #E6E8EC / #A0A8B4 | Primary and secondary readable content |
| Accent / pass | #5E9EFF / #4FB286 | Focus and actions / positive result with label |
| Warning / failure | #D4A359 / #E06C75 | Pending review / blocked or failed with reason |

The source palette is core/src/bin/nexus_tui/theme.rs:467–483 at 6716f6c02. Desktop adds the frame and deliberately uses Card for its composer. TUI Composer remains #161920. Proposed density uses a 4px grid, 12px panel insets, 13px system UI and 13px monospace at 20px line height. Keep OS window controls native, provide visible keyboard focus and preserve zoom, high contrast and reduced motion. Do not depend on very thin borders alone to indicate focus.

**Left** — 44px activity rail plus a collapsible 240–280px explorer. Host pill always remains accessible. Show transport, profile, measured round-trip time or disconnected state. Files, Search, Git with worktree selector and SSH Hosts share one pane. Opening another target creates a separate session. Preserve dirty buffers and never redirect a pending approval.

**Center** — Flexible editor with source, split Agent Diff Review and Verification Receipt tabs. Name both diff revisions and show truncation. Pin evidence to workspace, turn, receipt and historical revision. Keep current gate status distinct. The drawer hosts multiple xterm.js tabs, test results and debug output. A terminal PTY lives on the selected machine. Its bytes use the shared tunnel.

**Right** — 360–440px resizable rail. Session, resolved model and route, plus measured context use with an unknown state. Summarize tools, expand details on demand, group child agents under their parent. Keep the next decision in view. Show host, operation, exact target, preview, policy and scope before approval. Composer pills track file revision and unsaved state. Display missing, stale or bound receipt explicitly. When narrow, collapse the explorer first and allow the agent to overlay the editor. Preserve focus and provide keyboard sizing controls.

Plan uses read-only capabilities. Execute requests review mode. Verify runs an eligible verifier and displays its reported outcome. These are UI intents. Probe capabilities and show unavailable where unsupported. Never infer verification from a successful command. A mode change that requires restarting the sidecar must be disclosed before submission. See cli/src/nexus_client.ts:49–65,75–86,195–218 and docs/SDK.md:38–45.

## 02  WorkspaceSession

See [diagram](WORKSPACE.svg), [TypeScript contract](CONTRACTS.md#workspace-session) and [Rust contract](CONTRACTS.md#execution-sandbox). These are design interfaces, with representative methods and no concrete drivers.

Instantiate one controller per window in desktop/src/main. Bind each request to an authenticated window, workspace ID and fresh connection generation. The renderer gets named preload methods only. Main supplies identity, validates runtime schemas, checks ownership and routes through one adapter. Local and remote adapters run the same desktop/src/host service layer. Use a separate protocol version for host JSON-RPC. Keep NexusClient on the execution machine and SDK sidecar protocol v1 private to that host (docs/SDK.md:5–25, docs/PROTOCOL.md:22). No inbound port or checkout mirror.

**Lifecycle** — disconnected → verifying host → checking runtime → provisioning if needed → negotiating → ready → draining → closed. Trust failures and protocol mismatches block entry. On connection loss freeze writes, preserve drafts, expire approvals and mark work unknown. A host heartbeat lease cancels and reaps owned child processes after expiry. Reconnect with a fresh generation. Reconcile revisions and running state before enabling actions. Never retry an ambiguous save, command or decision automatically.

### Provisioning sequence

1. Use a saved SSH profile and verified host key. Resolve the target OS and architecture. Profiles may use SSH config aliases, agent identities and jump hosts. Keep secrets and host trust outside project control.
2. Use a fixed bootstrap over SSH stdio. Read ~/.nexus/runtime/<version>/manifest.json as data. Compare Desktop version, host protocol, platform, architecture and artifact digest to the trusted signed manifest shipped with Desktop. Validate installed contents before reuse.
3. On absence or mismatch automatically stream the matching bundled Linux tarball. No second install prompt for trusted, managed profiles. Serialize installations per version. Verify signature and payload digest, reject paths escaping staging, links and special files. Extract into a private sibling directory and validate the executable set. Atomically activate the completed install under a lock. Preserve active installations and the last working generation. If repair cannot safely replace an in-use directory, block and report it.
4. Start nexus-host without a PTY on the persistent connection. Exchange hello with protocol, build digest, workspace identity, capabilities, limits and sandbox posture. Reject incompatible replies. Keep bootstrap bytes separate from framed RPC. Send diagnostics only to bounded, redacted stderr.

### Framing and identities

Use JSON-RPC 2.0 with byte-counted Content-Length framing. Reserve stdout for protocol frames. Use unique request IDs and stream IDs per generation. Each stream carries monotonically increasing sequence numbers, bounded chunks and credit windows. Encode binary PTY or file chunks as base64. Prioritize cancellation, approvals and heartbeats over bulk streams. Test large diffs during interactive typing. Surface gaps, cancel affected work and resynchronize without replay. SDK streaming already has a bounded queue (cli/src/nexus_client.ts:88,135–174).

Use nexus-fs://w7/src/main.rs for the model, agent reference and Git target. A workspace ID resolves on its host to a canonical root, e.g. C:\\orbit or /srv/orbit. Keep diff revisions and symbol ranges in typed metadata. Encode path segments separately. Reject foreign IDs, traversal, encoded separators and invalid paths. Enforce containment at open time, including links and Windows reparse points. Preserve the host’s case rules. Adapt to native paths or file URIs only at tool boundaries. Round-trip LSP edits and diagnostics back to the same workspace. Compare expected revision before save.

## 03  Execution policy

The current CLI exposes auto, bwrap, docker, seatbelt and none (cli/src/sandbox.ts:13–29). The proposed Rust ExecutionSandbox is a new integration boundary. The sidecar resolves each action, probes the backend, prepares the immutable request and checks policy again on launch. Desktop observes the selected host’s posture. Developer PTYs are separately labeled and cannot be invoked by the agent as a fallback.

- **Windows** — Combine Job Object process ownership with a restricted token or AppContainer. Qualify child process containment, filesystem and network denial separately. [Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) and [AppContainer isolation](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation).
- **macOS** — Qualify Seatbelt with packaged binaries. Verify enforced filesystem boundaries and child cleanup independently of app signing.
- **Linux** — Qualify Bubblewrap on both architectures. Report Landlock separately when available. Preserve supported Docker configurations. Never silently remove enforcement.

Show Checking, Sandboxed, Waived or Blocked with the effective host and reason. An ordinary approval only answers one pending action. A waiver requires an independently authorized, expiring grant bound to one host, session, turn and action digest. Record the reason, scope and expiry. Reset posture immediately after use. If policy requires enforcement, omit or disable waiver submission. The SDK currently exposes approve/deny only (cli/src/sidecar_client.ts:62–68, cli/src/core/managed_policy.ts:87–92). Do not translate a waiver into a global sandbox-off flag. The OpenCode reference at packages/app/src/session/requests/auto-approve.ts:132 was considered. Keep approval explicit.

## 04  First PR and installed acceptance

Put the staged native runtime in desktop/packaging/staged/local and both Linux archives with signed manifests in desktop/packaging/staged/remote. Select the local build by OS and architecture before packaging. Resolve resources from process.resourcesPath. Use an explicit Node and sidecar path because the current launcher defaults to process.execPath (cli/src/sidecar_client.ts:484–509). Example [electron-builder resources](https://www.electron.build/v26/docs/contents/) mapping follows.

```yaml
extraResources:
  - from: packaging/staged/local
    to: runtime/local
  - from: packaging/staged/remote
    to: runtime/remote
```

| Required evidence by milestone | Pass condition |
| --- | --- |
| Platform builds (WP01, PR 1) | Installed Windows, macOS and Linux packages run outside the checkout with no external Node or Nexus. Record build SHA and artifact digests. |
| macOS signing (WP01, PR 1) | Inspect effective entitlements on every nested executable. Sign inside out with hardened runtime. Grant [allow-jit](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-jit) only where required for Electron/V8. Keep Rust free of JIT exceptions. Verify signatures, [notarize](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution), staple and validate the exact distributed artifact. Use a protected trusted signing job. Missing evidence stays pending. |
| Host matrix (WP04, first vertical slice) | Each client opens local, SSH Linux x86_64 and SSH Linux arm64 workspaces. Test absent, stale, corrupted and interrupted runtime installs plus concurrent launch. Confirm one steady-state SSH stdio tunnel. |
| Identity and UX (WP06–13, installed acceptance) | Exercise host changes during approval, Unicode paths, case collisions, stale edits, terminal resize, keyboard-only review, receipt mismatch and slow transport. Demonstrate no cross-session delivery. |
| Enforcement (WP05, first vertical slice) | Prove expected denials and allowed operations in disposable workspaces. Test blocked startup, expired grant, disconnect, process cleanup and unchanged policy after restart. Keep local results separate from SSH results. |

Start with a vertical slice that opens a file, starts a terminal and completes a scripted-provider turn on each target. Capture signed package evidence from the first PR. Expand Git, LSP, debug, tests and agent workflows against the same contract. This document records acceptance criteria only.
