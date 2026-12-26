# Desktop implementation plan

**Scope change · owner decision, 26 December 2026** — Nexus Desktop moves out of v1.4.2 to a later release. This document stays as the design for that release. Nothing in it gates v1.4.2.

Use [SPEC.md](SPEC.md) for the acceptance subjects and [PLAN.md](PLAN.md) for sequencing with the audit. WP numbers describe independently testable outcomes. Split a package into separate PRs by adapter, platform or service where noted. Each PR carries its own failing test, implementation, docs and passing control. Use an isolated worktree and claim for each slice. All packages start pending.

## Repository and runtime boundaries

| Proposed path | Responsibility |
|---|---|
| desktop/package.json, lockfile, build configuration | Independent build, pinned dependencies, license inventory and scripts |
| desktop/src/main, preload | Native windows, picker, profile store, trust, narrow window-bound IPC, WorkspaceSession |
| desktop/src/contracts | Runtime schemas, compatibility fixtures, error catalog, URI codec and generated declarations |
| desktop/src/host | Bundled nexus-host entry, dispatcher, supervision, service implementations, public Nexus SDK adapter |
| desktop/src/renderer | Workbench state, theme tokens, commands, panels, editor and accessible controls |
| desktop/packaging | Runtime staging, cross-target manifests, signatures, installer specifications and notices |
| desktop/test | Unit, protocol, security, editor, PTY, accessibility, SSH and installed application suites |
| core/src and cli/src | Reviewed sandbox and sidecar capability changes only, with their own compatibility tests |
| .github/workflows, scripts and docs | Reviewed CI matrix, artifact checks, product documentation and evidence |

The owner-supplied `desktop-starter.zip` (SHA-256 `62ec3b17b171dcb04778fb049f13303f0b4b6d0ebe288943db9f8e58d1ebda16`) references [Electron React Boilerplate](https://github.com/electron-react-boilerplate/electron-react-boilerplate), MIT, copyright 2015–present Electron React Boilerplate. Obtain the exact ZIP from the release owner before reusing its contents. The upstream repository is a public reference and its current tip may differ. If unavailable, implement from the workbench contracts without importing template files. The following file references apply only to that archive. Preserve its MIT notice for reused code (LICENSE:1–16). Evaluate dependencies from package.json:107–108,135 against the supported runtime and native ABI. Keep the process split. Replace App.tsx:5–39, preload.ts:5–27 and main.ts:18–32,105–112 under its src/renderer and src/main directories. Remove the demo channel, indiscriminate external-link handler and startup updater. Replace template identity and publishing settings (package.json:178–179,236). Exclude generated DLLs, bundled assistant instructions and template workflows. Never run an attached lifecycle script as part of intake.

## Work packages

**WP00 · Baseline and qualification design · DSK01–18 · start at intake**

- Fetch `origin/release/v1.4.2` and record its exact SHA, dependency versions, public SDK methods, CLI/core release platforms and installed baseline. Resolve toolchain, signing service, host, architecture, reference dataset and accessibility tester availability in [the readiness table](ACCEPTANCE.md).
- Freeze trust boundaries, failure taxonomy, RPC schema review, UI tokens and capability ownership. Specify installed artifact names and inventory before adding packaging rules. Identify gaps in sessions, waiver grants, routing and model discovery. Register independent review owners and shared file claims.
- Exit with a reproducible fixture plan, explicit unavailable prerequisites and written architecture decisions. Keep a test-only scripted provider and disposable local/SSH repositories separate from live inference.

**WP01 · First PR, packaged shell on all platforms · DSK01, 02, 18 · after WP00**

- Scaffold the package and runtime staging directories. Build a minimal main/preload/renderer boundary, shell with status banner and safe shutdown. Pin a standalone Node runtime, compiled sidecar, core worker and minimal host probe. Ensure GUI launch works without developer PATH or checkout.
- In that same first PR establish native Windows, macOS and Linux packaging CI. Stage both Linux payloads through extraResources. Check runtime hashes, target machine codes, lockfiles, notices and archive paths. Verify a read-only hello from the packaged runtime. Confirm that corrupt or missing workers cannot start.
- Add protected macOS signing, entitlement inspection, notarization, stapling and launch evidence on the exact candidate from PR 1. Never run untrusted PR code with signing credentials. A credential-free build leaves protected checks pending. Record missing prerequisites explicitly. Do not publish.
- Exit with artifact identities, startup and teardown results for every OS and a recorded signing verdict. Rerun this matrix through release, including after K/K2 fixes.

**WP02 · Controller and host contract · DSK03, 05, 06, 17 · after WP00, integrate with WP01**

- Freeze [the contract](CONTRACTS.md) using golden valid and malformed wire fixtures. Implement URI round trips first, then RPC codec, session scope, operation journal, cancellation, bounded stream scheduler and host services registry. Use separate protocol and preload PRs.
- Reject foreign senders, mismatched IDs, unsupported versions, ungranted capabilities, unsolicited events, stale handles, oversized frames and malformed streams. Race close, cancel and late replies. Assert zero dispatch on reject.
- Exit when the same conformance suite passes against in-memory transport and a packaged local child, with no transport-specific renderer branches.

**WP03 · Local runtime and process ownership · DSK01, 03, 16, 17 · after WP01–02**

- Resolve validated resources without using Electron as the Node executable. Spawn one local host per session and bind native roots after user selection. Implement platform process containment, heartbeat, graceful drain, bounded escalation and exit diagnostics.
- Exercise folder names containing spaces, symlink or reparse redirects, two simultaneous windows, broken pipes, missing hello, launch cancellation and application crash. Confirm cleanup by observing child and descendant identities. Verify unrelated processes survive.

**WP04 · SSH profiles and runtime management · DSK04–06, 17 · after WP01–02**

- Split profile CRUD and host-key trust, bootstrap/install, then transport supervision. Use OS OpenSSH under controlled configuration. Record effective target and fingerprint. Keep forwarding off unless separately authorized. Do not interpolate project paths into remote shell commands.
- Test fingerprint refusal, auth cancellation, profile changes while connected, offline provisioning, bad manifests, unsupported OS/ABI, no space, competing installs and rollback. Run one filesystem event, PTY stream and SDK operation concurrently while recording one persistent SSH stdio session.
- Compare remote and local adapter output using identical fixtures. Interrupt at every provisioning stage and during an uncertain save. Verify lease cleanup from an independent host observation and successful reconnect under a fresh generation.

**WP05 · Sandbox enforcement and authorization · DSK14, 16 · start design in WP00, integrate after WP02–04**

- Separate PRs for Rust capability and policy adapters, Windows Job Object plus restricted token/AppContainer evaluation, macOS Seatbelt and Linux Bubblewrap/Landlock qualification, then sidecar reporting and UI lifecycle. Preserve existing supported sandbox modes. Validate policy at prepare and launch.
- Build allowed and denied controls for filesystem, child inheritance, network and cancellation. Test policy changes between preview and launch, expired grants, required enforcement, missing helpers, remote Linux from Windows and a renderer attempting direct tool dispatch.
- Exit only with observed denial and success per engine. Prevent agent execution when unavailable. A working developer terminal never demonstrates agent containment.

**WP06 · Workbench shell and profiles · DSK02–04 · after WP01–02**

- Add the [three-zone workbench](WORKBENCH.md), theme tokens, panel resizing, command registry, shortcut routing, keyboard navigation, focus restoration, high-contrast cues and per-workspace layout persistence. Wire host selector to WP03–04 and posture to WP05.
- Capture screenshots and accessibility trees for all three OS families at minimum, normal, wide and high-DPI sizes. Exercise assistive navigation, zoom, keyboard-only approval, lost focus and recovery. Require no accidental send or hidden critical action.

**WP07 · Files, search and editing · DSK06–08 · after WP02–04 and WP06**

- Implement the host file service and watchers before Monaco model wiring. Add tree, search, replace preview, quick open, tabs, splits, versioned save and recovery in separate slices. Make file revision part of every mutation. Handle watch overflow with a rescan.
- Test partial reads, multiple encodings, BOM, CRLF, final newline, large files, permission loss, renames, dirty buffers, stale replacements and interrupted writes. Verify exact bytes and user confirmation on conflict. Require the relevant C and A/A2 regressions before acceptance.

**WP08 · Git and diff review · DSK10, 15 · after WP07**

- Normalize Git status and revision identity in the host. Add history, branch/worktree picker, side-by-side models, partial staging, unstage, conflict and commit preview. Separate proposed edits, actual edits and full repository changes.
- Test literal paths, case changes, binary files, ignored and untracked work, rename detection, unrelated staged hunks, linked checkouts, concurrent HEAD moves and stale index locks. Compare pre/post hashes and porcelain against independent Git. Require B, C and applicable D2 evidence.

**WP09 · Terminal and developer tasks · DSK11, 16 · after WP03–06**

- Build native PTY adapters and xterm.js renderer with flow control, Unicode decoding, resize and per-tab ownership. Add task launch, output, cancellation and problem matchers. Keep user terminal grants separate from agent tooling.
- Drive multiple tabs on each host. Exercise EOF, heavy output, partial UTF-8, timeout, interruption, simultaneous close and background descendants. Assert status, exact terminal routing, bounded buffers and cleanup. Require DR62–65 and worker lifecycle regressions.

**WP10 · Language services, tests and debugging · DSK09, 11 · after WP07 and WP09**

- Add host language server discovery and lifecycle, diagnostics, navigation, rename and workspace edits. Then implement test adapters and discovery, debug adapter sessions and launch configuration trust. Keep project executables on their own host.
- On TypeScript and Rust fixtures resolve a definition, rename with preview, diagnose stale text, hit a breakpoint, inspect a value and run one passing and one failing test. Exercise no-tests, missing tools, cancellation and disconnect. Require DR54–55, DR66–72 and relevant validation fixes.

**WP11 · Nexus sessions and routing · DSK12–13 · after WP02–06**

- Build the host SDK adapter with negotiated capabilities and one active turn per session. Drain ordered events independently of rendering. Add session picker, route/model selection, context budget and usage, scoped history, drafts, timeline and child-agent tree. Implement missing public features as reviewed protocol work first.
- Exercise two hosts and sessions, stale model lists, missing prices, startup failure, refusal, stream overflow, cancelled pending reads, shell keyring refusal and resume mismatch. Confirm no private credential reaches preload, logs or UI. Require G and H evidence.

**WP12 · Context, approvals and agent editing · DSK08, 13–16 · after WP05, WP07–08 and WP11**

- Build versioned @ attachments and unsaved-buffer disclosure, Plan/Execute/Verify intent handling, action-bound approvals, waiver review, denial, pending cancellation and pinned change previews. Reconcile accepted writes with open buffers.
- Exercise quoted instructions, stale context, multi-file updates, approval during disconnect, repeated click, policy reload, stale worktree, reused turn ID and malicious content. Confirm exactly one decision and no action under invalid scope. Require C, E2, G and applicable I results.

**WP13 · Verification and evidence · DSK15, 17 · after WP08, WP10 and WP12**

- Implement receipt lookup, current gate refresh, inspection tabs, export preview and diagnostic redaction. Preserve task outcome and execution separately. Show verifier, workspace, commit/tree, receipt ID, timestamp and unavailable fields. Keep historical evidence immutable.
- Change the working tree after a verified run. Verify current status changes without rewriting the prior result. Exercise interrupted and failed validation, invalid receipts, incomplete reports and missing evidence. Require A2, D/D2, E/E2, G and J.

**WP14 · Integrated hardening and lifecycle · DSK01–18 · ongoing, finish after WP13**

- Combine host loss, application restart, upgrade, rollback, uninstall, resource exhaustion, large projects, screen readers, shortcut collisions and security controls. Measure [quality targets](SPEC.md). Review trust boundaries independently. Test existing CLI/TUI, ACP, MCP and SDK consumers against the same release.
- Publish only to protected test storage when authorized. Produce user guides, recovery procedures, troubleshooting, migration, support matrix, privacy notes, third-party notices and release-note draft. Reconcile all tracks, including F/F2, I, J and K/K2.

**WP15 · Installed qualification and release handoff · REL01 · after integrated candidate**

- Execute [acceptance](ACCEPTANCE.md) against downloaded workflow artifacts. Collect independent review, exact commands, digests, measured results and exceptions. Re-run affected scenarios for replacement candidates. Preserve failed runs.
- Stop at the owner's release decision. A release decision, actual publishing and downstream verification are separate records.
