# Nexus Code v1.4.2 release specification

**Scope change · owner decision, 26 December 2026** — Nexus Desktop moves out of v1.4.2 to a later release. DSK01–DSK18, WP00–WP15 and scenarios T01–T08 no longer gate v1.4.2 and are kept here as design input. The GOAL, RULES, FIX, REL and operator priority requirements still apply. [Current status](PLAN.md#status-on-26-december-2026).

**Draft for owner review · 15 December 2026 · No implementation or acceptance claimed**

The release targets a verifiable `/goal` workflow, scoped Markdown rules and remediation of the complete December 15 defect inventory. A developer must be able to open a local or SSH checkout, reproduce a failure, navigate the code, ask Nexus to help, authorize a specific change, debug it, verify it and stage only the intended delta. Every step must identify the same checkout and preserve unrelated work.

## Authority and scope

The requested product decisions are a dedicated `desktop/` package, Windows, macOS and Linux from day one, bundled runtime, configurable SSH Linux endpoints, the Obsidian workbench, one WorkspaceSession, version-matched nexus-host, automatic provisioning, workspace URIs, visible sandbox posture and packaging qualification from the first PR. These replace the earlier local Linux pilot and optional runtime install. The previously recorded Desktop exclusion applied to v1.4.0 only (../v1.4.0/SDK.md:76–77).

The following documents form one specification. A row in the audit is a requirement even when its subsystem has no Desktop surface.

- [Workbench, design tokens, platform controls and packaging](WORKBENCH.md), [architecture drawing](WORKSPACE.svg) and [contract sketches](CONTRACTS.md).
- [All 13 operator priorities](PLAN.md#operator-priorities) and [durable memory, inference, delegation and review contracts](../DURABLE_MEMORY_V1_4_2.md) include KV-cache-friendly prompts, live delegate inspection, role-based routing and interactive hunk feedback.
- [All remediation contracts](DEFECT_REMEDIATION_PLAN.md), [execution and disposition rules](REMEDIATION.md), [individual ledger](DEFECTS.csv).
- [Delivery sequence](PLAN.md), [Desktop work packages](DESKTOP_IMPLEMENTATION.md), [remediation queue](QUEUE.md) and [qualification](ACCEPTANCE.md).

The verified development baseline is `origin/release/v1.4.2` at `bef36b3cb31a8d0f1bcae845be040c5a78996971` (15 December 2026). It contains the original planning commit `6991f767900e9ace81ba0eecb4a119636eea91a1` from v1.4.1 and has the same tracked tree. Preserve that distinction when attributing historical evidence. The [v1.4.1 release record](../releases/v1.4.1.md) reports RC work and partial network qualification. Reconcile actual publication, changes since the audit and open installed checks at intake. This draft changes neither v1.4.1 nor the release pointer. No new tag, compatibility promise, version bump or publication follows from planning.

### Proposed decisions requiring confirmation at kickoff

| Decision | Working default | Consequence if unresolved |
|---|---|---|
| Release identity | Use v1.4.2 as requested. Keep Desktop separately packaged and optional. Preserve compatible CLI, SDK, protocol and state formats. | Resolve any incompatible public change or version policy conflict before freezing interfaces. |
| Platform floor | Windows x64, macOS arm64, Linux x64 desktop artifacts. Each connects to Linux x86_64 and arm64. Retain all existing CLI targets. | Record supported OS versions, Linux libc floors, additional desktop architectures, installer types and signing identities before locking builds. All three OS families remain required. |
| Execution policy | Fail closed. Allow one-action waivers only under an explicit authorizing policy and evidence contract. | Block that action until policy supports it. No automatic fallback. |
| Distribution | Owner-controlled signed releases with offline Linux payloads. Manual upgrades initially. | Approve hosting, license inventory, update and rollback procedures before external distribution. |
| Product boundary | Built-in IDE, TypeScript and Rust reference projects, workspace-local toolchains, foreground sessions. | Extension marketplace, arbitrary third-party extension host, cloud sync, collaboration, unattended remote execution, mobile and background auto-updater require separate proposals. Existing Nexus CLI features remain supported. |

## Functional requirements

The DSK identifiers are stable acceptance subjects. Each statement applies locally and remotely unless a platform is named. [Work packages](DESKTOP_IMPLEMENTATION.md) assign implementation and tests.

| ID | Required behavior | Observable acceptance |
|---|---|---|
| DSK01 | Install and launch an independent Electron, React and TypeScript workbench with bundled Node, host, SDK, sidecar, Rust worker and native dependencies. | Clean-host launch outside any source tree without system Nexus or Node. Removing Desktop preserves CLI, profiles and user projects. |
| DSK02 | Follow the three-zone [surface and interaction spec](WORKBENCH.md). Remember layout per workspace. Provide command palette, native shortcuts, zoom, keyboard resizing, focus restoration and accessible status labels. | Navigate and resize with keyboard alone. Test compact, standard, wide and high-DPI windows. No hidden decision, lost draft or status conveyed by color alone. |
| DSK03 | Use one immutable workspace identity per window. Native local picker, remote directory picker, recent roots, explicit trust before project code, and visible host, root, branch and enforcement. | Two identically named checkouts on different hosts never share edits, history, credentials, terminals, approvals or results. Changing worktree binds a new identity. |
| DSK04 | Create, test, edit, duplicate, remove and disconnect SSH profiles. Support alias or host, user, port, identity reference, jump host and initial directory. | Verify first-use fingerprint, reject changed keys, display effective destination and measured latency. Profiles cannot inject launch arguments. Removing a profile never deletes remote files. |
| DSK05 | Automatically provision the bundled Linux host when absent or mismatched. Reuse only verified contents. Multiplex one persistent SSH stdio connection per active session. | Match, first install, repair, wrong architecture, insufficient disk, tampering, concurrent clients and interrupted upgrade are distinguishable. No public listener, parallel per-operation SSH sessions or implicit internet download. |
| DSK06 | Route all workspace operations through typed WorkspaceSession calls and workspace-scoped URIs. | Round-trip Windows drives, supported network paths, POSIX, Unicode, reserved characters and case differences through editor, diffs, diagnostics and agent references. Reject invalid scopes before effects. |
| DSK07 | Provide explorer, create, rename, delete confirmation, file watching, quick open, repository search with ignore controls, replace preview and cancellation. | Show binary, ignored, inaccessible, oversized and partial results honestly. Concurrent changes invalidate previews. A failed edit preserves prior bytes and reports every affected path. |
| DSK08 | Provide Monaco tabs, splits, unsaved indicators, undo, find, navigation, conflict review and recovery. Preserve encoding, BOM, line endings and final newline. | External edits, disconnect, reload, crash and quit cannot silently overwrite either version. Explicitly resolve dirty files before run, stage or agent mutation. |
| DSK09 | Integrate language servers, symbols, completion, definitions, references, formatting, rename preview, diagnostics and problems navigation. | Exercise TypeScript and Rust on the execution host. Ignore stale diagnostics. Remote edits respect versions. Missing tools have actionable setup guidance without silent installation. |
| DSK10 | Git status, history, branches and worktrees, staged and unstaged diffs, selection staging, unstage, commit review and conflict resolution. | Compare to Git porcelain and byte snapshots, including ignored, renamed, untracked and binary paths. Preserve unrelated index entries. Explicitly confirm destructive actions and network writes. |
| DSK11 | Integrated multi-tab xterm.js terminals, task runner, test discovery/filtering, debugging, breakpoints, stepping, call stack and variables. | Run, resize, cancel and close on the selected host. Reproduce a failure, pause, inspect, rerun and prove owned descendant cleanup. Zero tests or unknown exit cannot pass. |
| DSK12 | Select sessions and authorized provider/model routes. Show negotiated limits, measured usage, context budget, availability and explanation of unknown values. | Respect host credentials, budgets and restrictions. Show route changes, exhausted capacity and incomplete usage without fabricated numbers. No hidden paid probe. |
| DSK13 | Compose with multiple removable @ references, selection previews, Plan / Execute / Verify, draft recovery, ordered tool timeline, child-agent tree, stop and explicit follow-up. | Identify saved versus unsaved context, disclose destination, bound large input, support cancellation during startup or streaming and prevent duplicate dispatch. Show unavailable capabilities. |
| DSK14 | Bind approvals, deny, gated waiver requests, policy posture and action evidence to the current host, workspace, generation, turn and request. | A duplicate, expired, stale, altered or cross-window answer cannot authorize launch. Denial and disconnect leave no implicit approval. Direct terminal input stays outside agent authority. |
| DSK15 | Open file edits as side-by-side review tabs and receipts as first-class inspectors. Separate proposed, applied, staged and unrelated deltas. | Pin before/after revisions, indicate bounded previews, show execution, outcome, verifier, receipt ID, provenance and current gate separately. Tampered, missing or stale evidence cannot read as current verification. |
| DSK16 | Enforce platform sandbox capabilities and service lifetime. | Demonstrate actual allowed and denied filesystem, descendant and network behavior on each execution host. Distinguish unavailable, blocked, sandboxed and explicitly waived. |
| DSK17 | Preserve privacy, restart safety and actionable diagnostics. | Disconnect during write, approval, terminal, task or verification. Preserve recoverable edits, report uncertain effects, reconcile and require user action before any further mutation. No secrets in renderer, telemetry, crash bundles or logs. |
| DSK18 | Ship signed, reproducible-input packages and documented operating procedures. | Verify installed identity, component inventory, notices, update, downgrade refusal where unsafe, rollback and uninstall for every platform. Validate published claims against evidence. |

## Data and failure contracts

**Trust boundary.** Desktop main owns windows and OS interactions. Enforce context isolation, sandboxed renderer, restrictive CSP, no Node in renderer, no direct IPC transport or arbitrary executable arguments exposed to web content. Validate sender, origin, operation, schema, size, capability and ownership before dispatch. Treat repository text, filenames, Markdown, model output, terminal escapes, links and remote diagnostics as untrusted. Render without executable markup. Confirm external navigation and clipboard writes. Deny unsolicited downloads and permission requests. Never load project-controlled SSH configuration automatically.

**Data at rest.** Version local preferences, profile references, trust decisions and window layouts separately. Key trust by host identity and canonical root. Keep provider credentials on the execution host and key references in OS credential facilities. Never copy private keys to a remote host. Minimize local retention of remote content. Encrypt persisted recovery drafts using OS-protected keys or warn and use memory only if unavailable. Separate unsaved recovery from authoritative Nexus sessions, receipts and logs. Provide clear-local-data controls with preview. Back up supported formats before atomic migrations and refuse unknown newer schemas. Never silently downgrade a store or delete a runtime that still has owners.

**Transport.** Use the [host protocol](CONTRACTS.md) over private stdio. Only authenticated service replies supply posture and evidence. An SSH key proves endpoint identity, not truthful execution by a compromised machine. Label the origin, keep authoritative evidence on that host and never treat untrusted host output as permission to execute locally. A stale generation invalidates every handle. Expose conflict, denied, unavailable, cancelled, timed out, disconnected, unknown outcome and incompatible version as distinct recoverable states. Preserve diagnostic correlation IDs without logging user content by default.

**Compatibility.** Reuse SDK API v3 and sidecar protocol v1 from ../SDK.md:15–25 and cli/src/lib.ts:1–10. Preserve supported v2 consumers. Version Desktop host RPC separately. Any new sidecar fields or SDK methods require capability negotiation, schemas, ledger entries, conformance tests and migration notes before use. Preserve ACP, MCP, Guard and CLI/TUI contracts. Resume and chain verification remain experimental unless explicitly promoted. Never synthesize a replacement session for failed resume.

**Measurable quality targets proposed for review.** Freeze reference machines, OS versions, fixture hashes and limits in WP00. On each packaged client measure 30 cold starts, report p50/p95 and worst case. Target p95 usable shell within 5 s, cached workspace ready within 5 s locally or 10 s over a 50 ms test link, excluding user authentication. Report first install separately. During a 10 MiB stream and 100k-file fixture, target p95 input feedback within 100 ms and cancellation acknowledgement within 2 s on a healthy link. Bound each stream and session queue, publish measured peak memory and negotiated caps. Exhaustion must report truncation or cancel explicitly. Require zero cross-workspace events, silent saves, replayed effects, leaked secrets or owned processes surviving the cleanup deadline. Record exceptions for owner disposition before acceptance.

## Durable goal requirements

The [goal redesign](../GOAL_REDESIGN_V1_4_2.md) defines a shared CLI, sidecar and Ratatui workflow independent of Desktop installation. [Four implementation phases](PLAN.md#goal-redesign) cover these requirements.

- **GOAL1** — Freeze executable criteria, prove them on the deliverable before evaluating residual subjective criteria and enforce goal-wide turn, token and time caps.
- **GOAL2** — Pause repeated nonprogress before more inference. Bound iteration context while retaining inspectable evidence.
- **GOAL3** — Restore the same finish line across session and operation entry points. Bind acceptance to the exact authenticated Git worktree receipt. Project progress and budget in the TUI.
- **GOAL4** — Demonstrate G01–G10 through source and installed evidence, compatibility, operator guidance and independent review. Reconcile D280–D286 without duplicating defect counts.

## Markdown rules requirements

The [rules design](../RULES_SYSTEM_V1_4_2.md) defines discovery, configuration, activation and proof semantics shared by CLI, sidecar and TUI. [Four phases](PLAN.md#markdown-rules) cover these requirements.

- **RULES1** — Resolve global, project, ancestor, local and explicit guidance in order with trusted configuration, filename compatibility and a default 32 KiB prompt ceiling plus token limits.
- **RULES2** — Validate optional YAML selectors and command declarations. Rebuild scoped context after tool activity, compaction and restart without losing pinned guidance.
- **RULES3** — Enforce approved test and release obligations through the goal and pre-receipt gates independently of prompt inclusion. Reject stale or missing rule evidence.
- **RULES4** — Provide transparent /rules inspection, non-destructive /init scaffolding and accessible inspector status. Qualify R01–R10 with prior-version and installed evidence.

## Remediation and release definition

**FIX01** covers each of the 513 numbered findings, including test, audit, scoring, release engineering and operational defects. Preserve the individual repro, expected behavior, protected state, severity and review requirements in the [snapshot](DEFECT_REMEDIATION_PLAN.md). No cross-cutting fix closes an untested sibling. Apply the [remediation plan](REMEDIATION.md) even to issues outside the desktop path.

**REL01** requires all GOAL, RULES, FIX and applicable inherited acceptance obligations to have exact evidence or an explicit owner disposition identifying the requirement and residual risk. Require clean integration, independent review, release artifacts and installed tests per [acceptance](ACCEPTANCE.md). No success in one evidence category substitutes for another. The owner retains all release authority.
