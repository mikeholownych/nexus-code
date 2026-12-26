# Nexus Code SDK — v1.4.0 spec and requirements

**Status:** v1.4.0 specification; cut line accepted 2026-12-09; R-5 owner decisions are resolved and recorded in §12; remaining open decisions are listed there.<br>
**Owner:** platform track
**Related:** `docs/v1.3.0/PLAN.md` (PF-4 library entry point, AC-1 ACP adapter, AC-2 ACP conformance, D13 publish decision), `docs/PROTOCOL.md`, `docs/ACP.md`, `docs/EMBEDDING.md`

**Update (Dec 8):** revised again after Mike's clarification: *"The idea with the SDK is to prepare for a proper integration with HOL Guard, integration with IDEs, desktop clients, etc..."* Tags `[INT]` mark text changed for that reason.

**Update (Dec 8, second):** revised again after Mike's direction: *"I'm looking to ensure that the SDK is a first-class citizen of Nexus... on par with the cream of the crop."* Tags `[PAR]` mark text changed for that reason. See principle 10 (§4) and the new §15.

**Update (Dec 8, third):** revised again after Mike's direction: *"not just an afterthought.. bolted on with hopes that it will get used.. but an integral part of Nexus.. used for internal interconnectivity, connectivity with other platforms/tools/etc ... a true developer integration point."* Tags `[CORE]` mark text changed for that reason: principle 10 (§4), the internal-consumer inventory and migration table (new §16), stability tiers (Q22), NF-11 rewritten, rollout (§10).

**Decisions recorded (2026-12-08) [DEC]:** Mike decided two things.
- **D-SDK-1 (Q23 closed):** *"the protocol as the SDK, with the clients built on top of it."* The versioned protocol **is** the SDK. Language clients (the TypeScript library, the Rust TUI client, others later) are built on top of it.
- **D-SDK-2 (release scope):** *"that's going to be enough scope for the entirety of the v1.4.0 release. I was planning cli expansion to other platforms, but I think this is important enough to warrant it's own release."* v1.4.0 is the SDK/protocol work in its entirety. Promoting macOS to a supported platform and adding new platforms are **deferred to a later release** (target release not named); macOS arm64 remains available as best effort.

Tags `[DEC]` mark text changed for these decisions. `PROPOSAL` marks reviewer suggestions that are not decided.

**How to read this revision.** `[DEC]` = decided by Mike (dated).  `[FIX]` = corrected against `main` or made internally consistent. `[NEW]` = added by the reviewer, following your existing principles (fail closed, one gate, tighten only); strike anything you disagree with. `> OPEN QUESTION (Qn):` = a decision only you can make; nothing in those callouts is decided. All Qn are listed again in §12.

---

## 1. Purpose

[DEC] **The SDK is the versioned protocol.** The Nexus SDK is the sidecar protocol: the published, schema'd, versioned contract (NDJSON over stdio, and the opt-in unix socket) through which any client starts, drives and observes Nexus runs, reads Nexus's decisions and receipts, and asks Nexus for the state of a gate. **Clients are built on top of it:** the TypeScript library (`SidecarClient`, `NexusClient`), the Rust TUI client, the ACP server as a protocol translator, and any later language client. A client is not "the SDK"; it is one implementation of it.

[INT] The SDK exists to prepare for a **proper integration** with HOL Guard, with IDEs, with desktop clients, and with other third-party tools, and [CORE] to be Nexus's own integration layer for its internal surfaces.

**Nexus remains the sole authority on verification and merge.** An integrator may ask, observe, deny, or escalate. It can never verify, approve a denied action, or merge on Nexus's behalf. The SDK keeps the same approval, verification, and sandbox gates as the terminal — and nothing more.

[FIX] Nexus Code started as a Linux CLI and TUI. v1.3 already added the pieces an outside program needs at the bottom: the sidecar protocol (NDJSON over stdio), the `SidecarClient` library entry point (PF-4, `cli/src/lib.ts`), and an ACP server (`nexus acp`, AC-1). [INT] What is missing is that those pieces are **low-level and carry no stability promise beyond API version 1**. An integrator today would use `SidecarClient` or scrape `nexus run --json`, with no published rules for compatibility or deprecation. The SDK is where those rules live.

This spec defines the **Nexus SDK**: the versioned protocol, plus the clients built on it (the TypeScript library is publishable), that lets a program, internal or external, start, drive, and observe Nexus runs, with the same approval, verification, and sandbox gates as the terminal — and nothing more. [DEC]

The SDK is the v1.4.0 realization of PF-4 ("library entry point", landed in v1.3.0 as `cli/src/lib.ts`) plus conformance for the IDE transport (ACP, AC-1/AC-2) and a decision on publishing (D13). It positions Nexus as **the verification layer for other harnesses** (VR-2) rather than a clone of funded platforms.

### 1.1 Trust boundary and threat model [NEW]

- The **embedder** (the program using the SDK) runs as the same OS user as Nexus. It is trusted to the extent that it can already run commands as that user. The SDK does not defend against a malicious embedder process; `docs/ACP.md` states the same limit. Where an embedder is not trusted to that degree, run Nexus as a separate user or verify in CI.
- What the SDK **does** guarantee: no sidecar protocol message from the SDK can widen authority. No allow-always response, no `mode: "auto"` in the typed options, no raw protocol send, no protocol path to turn a Nexus refusal into an approval, no way to raise or change a verdict, and no way to skip sidecar start-up checks (`ApplicationCore` is not exported). Process options in Q4 are a separate embedder-controlled boundary: for example, `extraArgs` may pass permissive CLI flags and `sandbox: "none"` requests no enforcing sandbox.
- What the embedder **can** do outside those guarantees, because it controls the child process: choose `node`, `sidecarScript`, `env`, `extraArgs` (which could include `-y`), `authoritativeVerifier`, and sandbox selection including `none`. These are the embedder's own authority (Q4, decided 2026-12-09).
- The SDK cannot tell whether a **human** answered an approval. `onApproval` is a function; it could return `"approve"` unconditionally. The contract is: the embedder supplies a human's yes or no for **one** action that Nexus already decided needs a person. Whether that is enforceable or only documented is Q5.

### 1.2 Terms [NEW]

- **Gate:** a Nexus check that decides allow, refuse, or ask a person (approval, sandbox, policy, verification-file protection).
- **Approval request:** an `approval.request` event: Nexus asking a person about one specific action. A refused action never produces one.
- **Approval decision:** the embedder's `"approve"` or `"deny"` for one request. Anything other than the exact string `"approve"` is a denial.
- **Verdict / outcome:** the verification result Nexus computed (`EngineeringOutcome`). The SDK copies it; it never computes or edits one.
- **Turn:** one prompt and everything until its `turn.result`. **Session / operation:** see Q2.
- **Receipt:** the evidence record Nexus produces for a turn or verification.
- **[INT] Integrator:** a third-party program that uses the SDK or ACP to work with Nexus: HOL Guard, an IDE, a desktop client, CI, a dashboard. Same role as "embedder" above.
- **[INT] Pre-execution decision point:** a point where an action is paused *before it runs* and an outside integrator is told about it. Being told is not being able to approve.
- **[DEC] SDK:** the versioned protocol contract (schema, ledger, compatibility rules). Not a particular library.
- **[DEC] Client:** a program or library built on the SDK protocol: the TypeScript library, the Rust TUI client, others later. An ACP client of `nexus acp` is an ACP client, not a Nexus protocol client.
- **[INT] Gate status:** whether Nexus's own verification/merge record exists and matches the current branch, head commit and tree. Read-only.

## 2. Goals and non-goals

### Goals
- [CORE] **Nexus's own integration layer.** Nexus's own surfaces (TUI, `nexus acp`, GitHub Actions, batch, team, background runner, schedules, triggers, MCP) are consumers of the same contract (§16 inventory). "If Nexus can't do it through the SDK, nobody can."
- [PAR] **First-class citizen.** The SDK is on par with the CLI and TUI: same core, same contract, same release, proven by a parity test (principle 10, NF-11, §15).
- [INT] **One integration contract for third parties.** The SDK is the stable, versioned interface that HOL Guard, IDEs and desktop clients integrate against, so none of them needs its own scrape-the-terminal integration. Per-target needs are in §2.1.
- [DEC] A **protocol that is the SDK**: published schema, versioning, ledger, conformance suite. A typed TypeScript client, built on it, that spawns the Nexus sidecar as a child process and exchanges versioned NDJSON events (in-process embedding is deliberately out of scope — see `docs/EMBEDDING.md`).
- A small, stable, versioned API: create a session, send a prompt, stream turn events, read receipts, cancel, shut down.
- [INT] **Nexus stays the sole authority** on verification, approvals and merge. The SDK exposes Nexus's decisions; it never lets an integrator make or change one. The same gates as the CLI apply: approvals answered by the integrator (one call at a time, never "always"), sandbox denial, verification receipts, no bypass (G-3). A client turning a refusal into an approval is a bypass; a client supplying a person's one-call yes/no on a request Nexus raised is allowed.
- [INT] **Guard-integration decision points.** The contract includes a **read-only gate-status query** and a **pre-execution decision point**, so a security layer such as HOL Guard can check and tighten before an action runs, without becoming the authority. See Q9 for the v1.4.1 design.
- A transport option for IDEs: Agent Client Protocol (ACP) over stdio, so editors and security tooling can drive Nexus.
> [DEC] Q14/D14 (2026-12-09): Zed and JetBrains AI Assistant are the two Linux ACP conformance targets; ACP remains experimental unless AC-2 passes against both.
- Publishable package: `@nexus-code-ai/nexus-sdk` (name and licence to be decided, D13). v1.4.0 ships the package build and docs; external publishing is gated on owner authorisation (see the publish guard in §7).
- Versioned contract with a ledger (`docs/protocol/LIB_API_VERSIONS.json`) and a schema-diff CI gate (PF-1 principle).
- [INT] **Integrator-facing compatibility, versioning and deprecation policy:** a published statement of which SDK versions work with which Nexus versions, how breaking changes are signalled, and how long a deprecated export keeps working. Its v1.4.0 policy is decided in Q6/NF-9 and Q15 below.
- [DEC] **Cross-platform readiness of the protocol, not platform expansion.** CLI expansion to other platforms is deferred to a later release (non-goal below). What v1.4.0 must not do is preclude it: the protocol must not depend on Linux-only behaviour in its message formats, versioning or schema (Q8).

### Non-goals (v1.4.0)
- A desktop or mobile app *built by Nexus*. [INT] This does not conflict with desktop clients as integration targets: building one is not a goal; letting a third-party desktop client integrate through the SDK is.
> [DEC] Q18 (2026-12-09, v1.4.0 scope): a Nexus-built desktop or mobile app is excluded from this release. Third-party desktop clients remain integration targets; this does not decide whether Nexus builds an app in a later release.
- A Nexus-specific VS Code extension (ACP clients already exist; Nexus is the agent side).
- Hosted or multi-tenant operation (dropped, D8).
- A plugin marketplace or auto-update.
- In-process embedding (`ApplicationCore` is not exported; see `docs/EMBEDDING.md`).
- Python or other language SDKs. [DEC] Read as: no *new* language client is built in v1.4.0 beyond the TypeScript client and the existing Rust TUI client. The protocol itself is language-neutral, so later clients are not precluded. [FIX] TypeScript first as a sequencing choice. The original said peers show TS is the common denominator, but Codex and Claude both also ship Python, so that is not the reason.
- [DEC] **CLI expansion to other platforms** (planned earlier). Deferred out of v1.4.0 to a later release; the target release is not named. See Q8 for what the protocol must not preclude.
- Event triggers / remote (SSH) execution (D21: v1.4 candidate, no SDK work in v1.3; revisit for v1.5).
> [PENDING] Q12: D21 places event triggers as a v1.4 candidate, but v1.4.0 exposes no trigger API. Confirm the wording/target-release alignment; triggers remain out of this cut line.
- [NEW] Proving that a human answered an approval, and any Guard-side enforcement. The SDK carries decisions; it does not authenticate who made them (see Q5).
- [NEW] Automatic restart or reconnect of a dead sidecar. A dead client stays dead (F-14).

### 2.1 Integration targets [INT]

Each integrator may **ask, observe, deny or escalate**. None may approve a refused action, raise or change a verdict, or decide a merge. Where a cell says "open", it is an open question, not a plan.

| Target | What the SDK must provide to it | What stays Nexus-authoritative |
|--------|--------------------------------|-------------------------------|
| **HOL Guard** (security layer) | Read-only **gate status** (record present, matches current branch/head/tree); a **pre-execution decision point** that lets Guard review an action before it runs (Q9); turn events and Nexus receipts; a place to attach Guard's own receipts as untrusted annotations; documented failure behaviour (unavailable required integrators block execution, optional ones leave Nexus gates in force). | Verification verdicts, the merge decision, all gates. Guard's answer can only **tighten** (deny or escalate); it is never converted into an approval. |
| **IDEs** (via ACP, `nexus acp`) | ACP over stdio: `initialize`, session lifecycle, prompt, cancel, streamed tool calls and diffs, `session/request_permission` with `allow_once`/`reject_once`, `_nexus/receipt/get`, `_nexus/verify`; conformance against the chosen client targets (Q14/D14). | Mode, policy, verifier and deliverables (fixed at `nexus acp` start); permissions (one action at a time); verdicts. An IDE cannot change the operator's mode or policy. |
| **Desktop clients** (third-party) | A typed, versioned session API (`NexusClient`) over the child-process sidecar; streamed events; cancel and clean shutdown that leaves no orphan process; structured results and receipts; a published compatibility statement (Q6, Q15); a stated platform list (Q8). | Nexus approval and verification decisions cannot be changed through SDK protocol messages. Process configuration, including mode-adjacent flags, sandbox choice, verifier selection and child environment, is the embedder's authority under Q4. |
| *Other ("etc.")*: CI harnesses, custom dashboards | Same contract as desktop clients; read-only results and receipts. | Same as above. |
> [DEC] Q17 (2026-12-09): first end-to-end Guard conformance is X-1 in v1.4.x (SDK-6 + SDK-8), not a v1.4.0 gate; no E-12 is added.

## 3. Research: peer client SDKs (reverse-engineered / source-read)

Before designing, we reviewed the mature client SDKs in this space. Sources: npm package pages, GitHub source (read-only, nothing run), `docs/v1.2.1/GAP_ANALYSIS.md` §2, `docs/v1.3.0/PLAN.md` §2, HOL Guard docs. Nothing was copied verbatim; this is read-only inspiration.

| Peer | Package | Language | Process model | Transport | Notable API |
|------|---------|----------|---------------|-----------|-------------|
| OpenAI Codex | `@openai/codex-sdk` | TS + Python | TS: spawns CLI, one `codex exec` per turn, JSONL over stdio. Python: long-lived `codex app-server` JSON-RPC. | stdio JSONL / JSON-RPC | `new Codex()`, `startThread()`, `thread.run(prompt)`, `thread.runStreamed()` (async generator of `item.completed`/`turn.completed`), `resumeThread(id)`, `workingDirectory`, `skipGitRepoCheck`, `env`, `config`, `configOverrides`, `outputSchema`, `local_image` attachments. Bundles per-platform CLI binary as optional dep. ES-module only (TS). Approvals on-request; since 0.174 rejects requests that would ask a person. (VERIFY: §13 records the reviewed version as 0.173, so a 0.174 behaviour cannot have been source-read; confirm the version.) |
| Anthropic Claude Code | `@anthropic-ai/claude-agent-sdk` | TS + Python | Runs the `claude` binary; bundled per-platform native binary as optional dep; `pathToClaudeCodeExecutable` override. | stdio control protocol | `query()` (async generator), `tool()`, `createSdkMcpServer()`, session CRUD (rename/tag/archive/delete), `/core` entry for bundling (peer deps `zod`, `@modelcontextprotocol/sdk` external), `settingSources` (CLAUDE.md/skills/hooks; `[]` to isolate). Approvals handled by the SDK. |
| OpenCode | `@opencode/sdk`, `@opencode-ai/sdk`, `@opencode/client` | TS | In-process host: `OpenCode.create()` runs the server in memory (no network hop); also HTTP daemon `opencode serve` + OpenAPI codegen client. | in-process / HTTP + SSE | `sessions.create()`, `sessions.prompt()`, Promise API + Effect API, `await using` (`Symbol.asyncDispose`) explicit resource management, plugin registry, resource-grouped methods (session/project/path/config/auth/event/tui/app/global). |
| ACP (Agent Client Protocol) | `@agentclientprotocol/sdk` | TS (+ Java `com.alibaba:acp-sdk`) | JSON-RPC 2.0 over stdio (native) or HTTP+SSE (Qwen bridge). | stdio JSON-RPC / HTTP | `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, streaming `tool_call`/`tool_call_update`, `session/request_permission`. Extension methods use `_` prefix (`_nexus/` in Nexus). `allow_once`/`reject_once` only — no `allow_always`/`reject_always`. Clients: Zed, JetBrains AI Assistant, Avante.nvim, CodeCompanion.nvim. Claude/Codex have no native ACP; rely on external adapters (`claude-agent-acp`, `codex-acp`). |
| HOL Guard | `hol-guard` (PyPI) | Python + Rust | Local-first security layer: native Rust resident runtime + Python CLI/dashboard. Connects to agents via native hooks, managed MCP proxies, Guard-owned overlay/extension/plugin, or launcher shim. | hooks / MCP proxy / overlay / shim | `hol-guard init/status/doctor/approvals/receipts`; plugin kit converts one plugin source into per-runtime packages (Claude Code, Codex, Cursor); receipts for every decision; OAuth cloud pairing optional. Agent adapters for Cursor, Copilot CLI, Hermes, OpenCode, Pi, Grok, Kimi, Gemini/OpenClaw, Claude Code, Codex. |

### What we take
- **Versioned, ledgered API surface** (Codex SDK, OpenCode): every export change gets a ledger entry (`docs/protocol/LIB_API_VERSIONS.json`) and a schema-diff CI gate — already Nexus practice (PF-1).
- **One turn at a time, explicit cancellation** (Codex `thread.run`, Nexus `SidecarClient.prompt`): a second prompt while one runs rejects `BUSY`; `AbortSignal` cancels.
- **Streaming events** (Codex `runStreamed`, Claude `query()` async generator, OpenCode SSE): the SDK exposes `turn.result` and intermediate events as an async iterator / event emitter.
- **Approval is the embedder's, one call at a time, never "always"** (Nexus G-3; ACP `allow_once`/`reject_once`; Codex on-request, see the version note in the table). The SDK never sends `always: true` and has no raw send.
- **Structured output option** (Codex `outputSchema`): a turn may request JSON matching a schema. (Needs a sidecar protocol addition; see Q3.)
- **Resource cleanup** (OpenCode `await using`): `client.close()` / `Symbol.asyncDispose` releases the sidecar.

### What we do not take
- **Bundled binary model** (Codex, Claude): Nexus is installed as one binary already; the SDK spawns `nexus`/`sidecar.ts` from the install, it does not ship a second binary. [FIX] The original listed this under "what we take" in §13; it is a rejection.

### What we reject
- **In-process hosting** (OpenCode `OpenCode.create()` in memory): Nexus's security model (sandbox, policy, verification) is enforced in the sidecar process; in-process embedding would let an embedder skip start-up checks. `docs/EMBEDDING.md` records this. Out-of-process only.
- **Long-lived app-server process** (Codex Python): Nexus operations are durable and resumable but foreground-only in v1.3 (BG-1 detached runner is Phase C of the v1.3 plan and a v1.4 candidate). A per-client short-lived sidecar is the right v1.4 boundary.
- **Approvals that bypass the gate, and allow-always** (any peer that offers them): gate-bypass suite G-3 forbids both. [FIX] Reworded: the original said "client-answered approvals", which contradicts F-5 (the embedder answers approvals).
- **Copying code verbatim**: reference code is read-only inspiration; Nexus writes its own client.
- **MCP client-supplied servers** (ACP deviation already recorded): Nexus decides which MCP servers load via operator allowlist + workspace trust; a client-supplied non-empty `mcpServers` is reported in `_meta["nexus/mcp_servers_ignored"]`, never connected.

## 4. Design principles (carried from v1.3, unchanged unless marked)

1. **Protocol first:** nothing is built until the client protocol is published, schema'd, versioned, and conformance-tested (PF-1).
2. **One gate:** a client can request an approval but never answer one on Nexus's behalf. A client that answers "allow" to a denied action has no effect (G-3).
   [FIX] "Request" and "answer" were backwards for the SDK: Nexus raises the request and the embedder supplies one yes/no. Reworded: *Nexus raises approval requests. A client may supply a person's yes or no for one request; it can never approve an action Nexus refused, and an "allow" for a refused action has no effect (G-3).*
3. **Tighten only:** hooks and policy may deny, require a human, or rewrite toward safer values. They never grant.
4. **Unattended means stricter:** detached/scheduled runs never get allow-always, run in a fresh worktree, record the unattended flag.
5. **Explicit trust:** project-defined hooks/plugins/policy run only after a trust decision keyed by content hash.
6. **Schemas from types:** generate JSON Schema from TypeScript types and check it in with a parity test (Codex `app-server-protocol`, goose `acp-schema.json`).
7. **No new runtime dependency without a decision:** NDJSON is plain JSON; `node:crypto` only. [FIX] State that build-time and test-time tools (schema generator, test runner) are dev dependencies and allowed; the rule is about what ships to users. Type-only imports count too (see `JSONSchema7` in §6).
8. **Experimental is a flag:** new methods sit behind `experimental` at `initialize` until a conformance suite has run against two real clients.
9. **[NEW] Fail closed on every ambiguity:** a missing or throwing approval handler, a handler that does not answer in time, an unknown or malformed event, a protocol version outside the SDK's supported range, an unreadable receipt: each refuses or denies. None falls back to a default that proceeds.
10. **[CORE] Governing principle: the SDK is Nexus's own integration layer.** Mike: the SDK is "an integral part of Nexus.. used for internal interconnectivity, connectivity with other platforms/tools/etc ... a true developer integration point", not an afterthought. This principle governs the others where they touch the SDK.
    - **Internal and external alike.** The SDK (and the sidecar protocol contract behind it) is how Nexus's own surfaces reach the core, as well as how outside integrators do.
    - **"If Nexus can't do it through the SDK, nobody can."** A capability or gate that a Nexus surface offers is reachable through the contract. A surface that needs something the contract lacks is a signal to extend the contract, not to add a private path around it.
    - **SDK-first rule.** A new capability lands in the SDK contract (protocol schema, ledger entry, SDK types, tests) **before or with** any surface that uses it, never after. A change that adds a capability to a surface without it fails CI (NF-11).
    - **One implementation of each gate.** Approvals, sandbox, policy and verification are enforced in the sidecar/core once. Surfaces and the SDK only present them.
    - [DEC] **Decided 2026-12-08 (D-SDK-1):** "the SDK" is the versioned protocol, with clients in each language built on it (TypeScript library, Rust TUI client, others later). Q23 is closed. Which surfaces must move onto it, and in what order, is Q24. Stability tiers are Q22.

## 5. SDK architecture

The SDK has three layers. Layers 1 and 2 exist in v1.3 (PF-4); layer 3 and ACP conformance are v1.4.0. (The ACP server itself, `nexus acp`, already exists from AC-1.)

```
┌─────────────────────────────────────────────────────────┐
│  Layer 3 — NexusClient (convenience, v1.4.0)            │
│  runTask(), resumeSession(), streamTurns(), receipt()   │
└──────────────────▲──────────────────────────────────────┘
                   │ typed events, options
┌──────────────────┴──────────────────────────────────────┐
│  Layer 2 — SidecarClient (exists, v1.3 PF-4)            │
│  prompt(), receipt(), cancel(), shutdown(), initialize()│
│  one sidecar process per client, NDJSON over stdio      │
└──────────────────▲──────────────────────────────────────┘
                   │ NDJSON events, protocol version 1
┌──────────────────┴──────────────────────────────────────┐
│  Layer 1 — Nexus sidecar process (exists)               │
│  approval gates, sandbox, verification, receipts        │
└─────────────────────────────────────────────────────────┘
```

[FIX] Diagram: the original said "Rust/TS" for layer 1 and listed `getReceipt()`; the class method is `receipt()`.

### 5.1 Layer 1 — the sidecar (exists)
Spawned as a child process with piped stdio. Speaks sidecar protocol v1 (NDJSON). Enforces all gates itself; the embedder cannot skip start-up checks. `ApplicationCore` is not exported (see `docs/EMBEDDING.md`).

### 5.2 Layer 2 — SidecarClient (exists, `cli/src/sidecar_client.ts`)
- `spawnSidecar(options) → Promise<SidecarClient>` — starts the sidecar, resolves on `hello`; rejects `TIMEOUT` (child killed) if no `hello` within `readyTimeoutMs`.
- `SidecarClient.initialize({ name, version })` — optional version negotiation; a client that skips it gets protocol 1.
- `SidecarClient.prompt(text, { onApproval, signal }) → Promise<turn.result>` — one turn at a time; `BUSY` if another is active. [FIX] Abort behaviour as implemented: aborting during a turn cancels it and the promise **resolves** with the interrupted result; `ABORTED` is thrown only when the signal was already aborted before the prompt was sent.
- `SidecarClient.receipt() → Promise<receipt>` — evidence receipt of the last turn. [NEW] Rejects `BUSY` while a turn is running (PROTOCOL.md: `BUSY` = a turn or command is running).
- `SidecarClient.cancel()` — cancels the running turn.
- `SidecarClient.shutdown({ graceMs }) → Promise<SidecarExit>` — asks the sidecar to shut down and closes stdin; if it has not exited after `graceMs`, SIGTERM, then SIGKILL 5 s later. [FIX] The original said "SIGTERM then SIGKILL after grace", which omits the graceful first step and the 5 s.
- Events: `event` (every sidecar event), `protocol-error`, `exit`.
- Approvals: `onApproval(request) → "approve" | <anything else>`; no `always: true`, no raw send.
- Errors: `SidecarClientError` with codes `ABORTED`, `BUSY`, `CLOSED`, `CHILD_EXITED`, `SPAWN_FAILED`, `TIMEOUT`, plus protocol `ErrorCode`s (`BAD_REQUEST`, `BUSY`, `NOT_FOUND`, … see PROTOCOL.md).

### 5.3 Layer 3 — NexusClient (v1.4.0, new)
A convenience wrapper that manages session lifecycle across turns. [FIX] The original had two class definitions (here and in §6) that disagreed on `resumeSession`'s return type (`Promise<NexusClient>` vs `Promise<void>`). §6 is now the single definition. Behaviour is specified here.
> [DEC] Q2 (2026-12-09): `resumeSession(sessionId): Promise<void>` resumes on the same connected client; it rejects while a turn is active. The current protocol uses the session ID as the operation ID internally.

- Sessions map to durable operations (worktree-backed, resumable via `--resume`). [NEW] Resume must apply the **current** operator policy, mode, and sandbox, never ones saved with the old session; an unknown id rejects `NOT_FOUND`; resuming a session while a turn is active rejects `BUSY`.
- `TaskResult` carries the sidecar's own `execution` and `outcome` values, copied from `turn.result.turn` (see §6). The SDK never computes them.
- `TurnEvent` is the sidecar event union narrowed to turn-relevant events (`turn.result`, `tool.detail`, `approval.request`, `checkpoint.choice.request`, `error`).
- Structured output: `runTask(prompt, { outputSchema })` asks the model for JSON matching a schema (mirrors Codex `outputSchema`). See Q3: this needs a sidecar protocol addition.
- Working directory, endpoint, model, mode (`review`/`read-only`), sandbox (`bwrap`/`docker`/`none`), deliverable files, env, `node`, `sidecarScript`, `authoritativeVerifier`, and `extraArgs` — forwarded to `spawnSidecar`. Q4 options select/configure the child process and are the embedder's authority; they do not grant approval or change Nexus policy. `sandbox: "none"` explicitly requests no enforcing sandbox and must not be described as sandboxed.

**`streamTurns` semantics [NEW].** Yields events for exactly one turn, in the order the sidecar sent them; the last element is `turn.result`, then the iterator ends. Leaving the loop early (`break`, `return()`, a thrown error in the loop body) cancels the turn. A sidecar failure throws from the iterator. Approval requests are answered **only** through `onApproval`; the copy that appears in the stream is informational and answering it from the loop has no effect. If nobody consumes the stream, the turn is not allowed to wait forever on an approval (see timeout, Q5, and buffering, Q10).

**Result handling [NEW].** `runTask` resolves for every turn that ends, whatever the outcome (this matches `SidecarClient.prompt`). "It did not throw" never means "it was verified". Callers must read `outcome`. Throwing is reserved for failures to run (spawn, protocol, abort-before-send, child exit).
> [DEC] Q1 (2026-12-09): `TaskResult` exposes the raw `execution` and `outcome` fields; `VERIFIED` is the sole success outcome.

### 5.4 Transport B — ACP over stdio (for IDEs, AC-1; exists)
IDEs and security tooling (HOL Guard adapters) speak ACP, not the sidecar protocol. Nexus exposes an ACP server mode, `nexus acp`, that speaks JSON-RPC 2.0 over stdio. [FIX] The original also named `--transport acp`; `main` has only the `acp` subcommand. `docs/ACP.md` is normative for the details below.

- `initialize` with capability negotiation (version range, `experimental` flag).
- `session/new`, `session/load`, `session/prompt`, `session/cancel`.
- Streaming `tool_call` / `tool_call_update` with diff content.
- `session/request_permission` with `allow_once` / `reject_once` only (no `allow_always`).
- Nexus extensions `_nexus/receipt/get` (read a turn or verification receipt, by `sessionId` and `receiptId`) and `_nexus/verify` (verify a session's working tree; params are `{ sessionId }` only).
- Verification is returned as the `_nexus/verify` result (verdict and receipt id) and also emits `session/update` with `update.sessionUpdate: "session_info_update"` and `_meta["nexus/verification"]` carrying the same verification result (Q11, decided 2026-12-09). The event is additive and has a fixture; it does not claim that a human answered an approval.
- Limits already in `docs/ACP.md` (restated so the SDK spec and the code cannot drift): at most 4 sessions, 32 in-flight requests, one pending permission per session, bounded line length (three overlong lines close the connection); an unanswered permission request is denied after ten minutes; `nexus acp` refuses to start under auto approval; a running verification is stopped on SIGTERM/SIGINT with up to 15 s grace.
- Deviations declared (no client-supplied MCP servers; batch refused; `allow_once`/`reject_once` only). [FIX] `docs/ACP.md` does not mention batch refusal; confirm it is implemented and documented.

The SDK may offer an `AcpClient` helper in a later slice; v1.4.0 specifies the protocol and the server side. The SDK's `NexusClient` uses the sidecar transport (Layer 1/2); ACP is a separate transport for hosts that already speak ACP (IDEs, HOL Guard).

## 6. API surface (TypeScript, draft)

```ts
// @nexus-code-ai/nexus-sdk  (exports map: "." → types + import)

export const NEXUS_LIB_API_VERSION: number;   // existing entry point version; increment to 2 for these exports (Q6)

export interface NexusClientOptions {
  workspace: string;            // git repo (required)
  endpoint?: string;            // inference base URL
  model?: string;
  mode?: "review" | "read-only"; // "auto" not offered to SDK embedders
  sandbox?: "bwrap" | "docker" | "none";   // Q4: embedder selects sandbox posture
  authoritativeVerifier?: string;          // embedder selects verifier configuration
  deliverableFiles?: readonly string[];
  env?: NodeJS.ProcessEnv;      // child env; SDK does not read HOME itself
  node?: string;                // node binary for the sidecar (embedder's own authority)
  sidecarScript?: string;       // sidecar script (embedder's own authority)
  extraArgs?: readonly string[]; // embedder's process authority; may include permissive sidecar flags
  signal?: AbortSignal;         // closes the client
  readyTimeoutMs?: number;      // default 30s
  experimental?: boolean;       // unlocks experimental methods
}
// [FIX] outputSchema removed from NexusClientOptions: it is per turn (PromptOptions), not per client.

export interface TurnEvent {
  type: "turn.result" | "tool.detail" | "approval.request" |
        "checkpoint.choice.request" | "error" | "models.catalog" | ...;
  [key: string]: unknown;
}
// [NEW] Unknown event types are passed through typed as TurnEvent and never treated as approvals.

export interface TaskResult {
  execution: ExecutionState;     // copied from turn.result.turn.execution (Q1)
  outcome: EngineeringOutcome;   // copied from turn.result.turn.outcome (Q1)
  finalResponse: string;
  turnId: string;
  receiptId: string | null;      // [NEW] null means: no receipt was issued for this turn. Document when.
  deliverableFiles: string[];
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
}

export interface Receipt { /* verify_contract shape */ }

export type ApprovalDecision = "approve" | "deny";
export type ApprovalHandler = (request: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>;

export interface PromptOptions {
  onApproval?: ApprovalHandler;   // without it, every approval is denied
  signal?: AbortSignal;
  outputSchema?: JsonSchemaObject; // Q3; [FIX] JSONSchema7 would add a type dependency (NF-1)
}

export class NexusClient implements AsyncDisposable {
  constructor(options: NexusClientOptions);
  get hello(): SidecarHello | undefined;   // negotiated protocol info
  connect(): Promise<void>;
  runTask(prompt: string | TextBlock[], options?: PromptOptions): Promise<TaskResult>;   // TextBlock[]: Q3
  streamTurns(prompt: string | TextBlock[], options?: PromptOptions): AsyncIterable<TurnEvent>;
  resumeSession(sessionId: string): Promise<void>;   // Q2
  receipt(): Promise<Receipt>;
  cancel(): void;
  [Symbol.asyncDispose](): Promise<void>;
  close(): Promise<void>;
  on<K extends keyof ClientEvents>(name: K, listener: ...): this;
  off<K extends keyof ClientEvents>(name: K, listener: ...): this;
}

export class NexusClientError extends Error {
  constructor(public readonly code: NexusClientErrorCode, message: string);
}
export type NexusClientErrorCode =
  | "ABORTED" | "BUSY" | "CLOSED" | "CHILD_EXITED" | "SPAWN_FAILED" | "TIMEOUT"
  | "PROTOCOL_ERROR" | "APPROVAL_DENIED" | "VERIFICATION_FAILED";
```

`TextBlock` = `{ type: "text"; text: string } | { type: "local_image"; path: string }` (mirrors Codex image input; images passed to the sidecar via `--image`).
> [DEC] Q13 (2026-12-09): denied approvals and non-verified outcomes are returned in `TaskResult`; `NexusClientError` is a separate class from `SidecarClientError`. `APPROVAL_DENIED` and `VERIFICATION_FAILED` are not in the error codes.

**Error table [NEW]** (existing codes from `sidecar_client.ts`; to confirm in tests):

| Code | When | Client usable after? |
|------|------|----------------------|
| `SPAWN_FAILED` | child could not start | no |
| `TIMEOUT` | no `hello` within `readyTimeoutMs`; child is killed | no |
| `CHILD_EXITED` | sidecar exited before answering or mid-turn | no |
| `CLOSED` | after `close()`, or sidecar input closed | no |
| `BUSY` | a turn or command is already running | yes |
| `ABORTED` | `signal` already aborted before send | yes |
| `PROTOCOL_ERROR` | malformed or oversized line, unknown version, version outside the SDK's supported range, or a `turn.result` without a supported `execution` and `outcome`; the affected `connect()`, turn or request rejects at once and the discarded line is not delivered | no (fail closed) |
| `NOT_FOUND`, `BAD_REQUEST` | passed through from the sidecar | yes |
> [DEC] Q3 (2026-12-09): v1.4.0 accepts string prompts only. `outputSchema`, `local_image`, and `TextBlock[]` are deferred to SDK-1a in v1.4.x.

> Q4 — **DECIDED 2026-12-09: expose the complete process option set.** `sandbox: "none"`, `extraArgs`, `authoritativeVerifier`, `node`, and `sidecarScript` are forwarded to `spawnSidecar`; so are the already specified `env` and enforcing sandbox choices `bwrap`/`docker`. These values select/configure a child process and are the embedder's own authority. Nexus still controls approval, policy, and verification behavior in the selected sidecar; this decision does not give the embedder a protocol path to approve a Nexus refusal. `sandbox: "none"` means no enforcing sandbox was requested. Receipt recording is unchanged and follows the receipt provenance rules elsewhere in this spec.
> [DEC] Q5 (2026-12-09): there is no SDK-side approval timer; an embedder `AbortSignal` is the timeout mechanism and abort denies/cancels. Any embedder or human provenance is untrusted metadata, never authority.
> [DEC] Q10 (2026-12-09): `streamTurns` has a bounded buffer; overflow cancels the turn and throws.

**Approval handler contract [NEW].** Called once per approval request, sequentially, never with `always`. The SDK sends `approve` only when the handler returns the exact string `"approve"`. A missing handler, a thrown error, a rejected promise, any other return value, or no answer within the timeout all send `deny` and the turn continues with that denial. The SDK's wire message for an approval always has `always: false`.

## 7. Package, publishing, and versioning (D13)

- Package name: `@nexus-code-ai/nexus-sdk` (to be confirmed; D13 default is "no publish; entry point documented but not published").
  > OPEN QUESTION (Q7, shifted by D-SDK-1 [DEC]): with the protocol as the SDK, naming splits in two: (a) the **protocol's name and version identity** (today: "sidecar protocol", `PROTOCOL_VERSION` = 1, `docs/PROTOCOL.md`, `docs/protocol/sidecar-v1.schema.json`), and (b) the **client package names** (TypeScript client, Rust TUI client). Three names are in play on `main` for the package: this spec's `@nexus-code-ai/nexus-sdk`, `cli/package.json`'s `@nexus-code-ai/nexus-code` (1.3.1), and `local-code-harness` in `docs/EMBEDDING.md`. Does `@nexus-code-ai/nexus-sdk` now name the protocol, the TypeScript client, or neither? Also: does the TypeScript client ship from `cli/` or a nested `sdk/` package? (This question appeared twice in the original, in §7 and §12; it is now one.)
- Licence: [FIX] marked as proposed, since D13 leaves the licence undecided: MIT for the TS SDK (mirrors `cli/package.json`). The sidecar/core it spawns would remain Apache-2.0 (`core/`) — confirm against the repo `LICENSE`; dual-licensing noted in README.
- `cli/package.json` already has `private: false`, `exports`/`types`, `bin`, and a `prepublishOnly` → `npm run build` hook (PF-4, v1.3).
- **Publish guard [NEW]:** D13's default is "no publish" and `docs/EMBEDDING.md` says "`npm publish` is made to fail". On `main` today, `prepublishOnly` only builds and `publishConfig` is `access: public`, so `npm publish` would succeed. Until D13 is authorised, `npm publish` must fail, and a CI test must prove it (for example, a `prepublishOnly` that exits non-zero unless an owner-set flag is present). Publishing is irreversible, so the default must fail closed.
- API version ledger: add an entry to `docs/protocol/LIB_API_VERSIONS.json` for the SDK export and type list.
> [DEC] Q6 (2026-12-09, API-ledger identity): use the existing `NEXUS_LIB_API_VERSION` and `LIB_API_VERSIONS.json`; adding `NexusClient` increments the entry to version 2. Do not add a separate `NEXUS_SDK_API_VERSION` or second ledger. This is the decision recorded in PLAN.md §SDK-2.
- [DEC] Q6/NF-9 (2026-12-11, compatibility mapping): SDK API v2 supports Nexus Code 1.4.x and sidecar protocol v1. SDK API v2 first ships with Nexus Code 1.4.0. A sidecar whose protocol does not overlap v1 fails closed during `NexusClient.connect()` with `PROTOCOL_ERROR`; the client does not silently downgrade.
- [DEC] Q15 (2026-12-11, deprecation and rollback): a deprecated export remains available for at least two SDK API releases or 90 days, whichever is longer; removal requires a ledger entry and migration note. For a major incompatibility, roll back to the last compatible release, fail closed for incompatible pairings, mark the affected version deprecated, and publish an advisory and corrected release when publishing is authorized.

| SDK API version | Supported Nexus Code | Sidecar protocol | First Nexus release |
|---|---|---|---|
| 2 | 1.4.x | v1 | 1.4.0 |

- Schema-diff CI: a change to exported types without a new ledger entry fails CI.
- [NEW] Compatibility: the SDK declares the sidecar protocol versions it supports. A sidecar outside that range fails `connect()` with `PROTOCOL_ERROR`; there is no silent downgrade. The release notes list the supported Nexus versions per SDK version.
- [NEW] Deprecation: removing or changing an export needs a ledger entry, a migration note, and the Q15 minimum support period recorded above.
- [INT] **Integrator-facing policy (goal).** The compatibility, versioning and deprecation rules above are written for third-party integrators (HOL Guard, IDEs, desktop clients), published in one place (`docs/SDK.md` or a compatibility table), and CI-checked (NF-9). Q6's API-ledger identity is decided above; the policy must still state which Nexus and sidecar protocol versions each SDK API version supports.
- Node ≥ 22 (matches `cli/`); ES module only.
> [DEC] Q8 (2026-12-09): promoting macOS to supported and adding platforms are deferred. The protocol wire format, schema, and versioning must remain platform-neutral; Linux x86_64 and arm64 are supported, macOS arm64 is best effort.

## 8. HOL Guard integration considerations

HOL Guard (`hol-guard`, PyPI) is a local-first security layer that reviews agent actions before they run. It connects to coding agents via native hooks, managed MCP proxies, Guard-owned overlays, or launcher shims, and ships agent adapters (Cursor, Copilot CLI, OpenCode, Claude Code, Codex, …) plus a plugin kit that converts one plugin source into per-runtime packages.

For Nexus, the relevant integration points are:
- **Nexus as an agent HOL Guard protects:** a HOL Guard adapter for Nexus would watch Nexus's actions and surface allow/block/ask to a person. The Nexus SDK is the programmatic surface such an adapter drives (session create → prompt → stream events → receipt). [FIX] The original said the adapter would "review `run_command`, file writes, package installs, and MCP tool calls **before they run**, returning allow/block/ask". The SDK as specified gives an adapter two things: events about actions (`tool.detail`) and approval requests for actions Nexus already routes to a person. It gives no pre-execution veto point for actions Nexus would allow on its own. Either the claim shrinks, or a hook point is added (Q9).
- **Nexus consuming HOL Guard policy:** Nexus's own approval/sandbox gates remain authoritative (one gate, G-3). HOL Guard's receipts can be recorded alongside Nexus's receipts in the audit bundle (GV-2) as **untrusted annotations**: stored by id and hash, labelled as coming from Guard, and never an input to a Nexus verdict or approval. [NEW]
- **Guard never answers Nexus approvals.** [FIX] The original says this here and in §3, but also says the adapter returns "allow/block/ask" for Nexus actions. An adapter that feeds Guard's "allow" into `onApproval` is Guard answering. State the rule precisely: Guard's decision may **deny or escalate** (it can only tighten; principle 3); it may never turn a request into an approval without a person. How that is enforced, as opposed to documented, is Q5.
- **Failure behaviour [NEW]:** if Guard (or its adapter) is unavailable, slow, or errors, Nexus behaves as if Guard were not there: Nexus's gates still decide, and any approval the adapter was responsible for is **denied**. Guard being down never loosens anything.
- **No new dependency:** integrating with HOL Guard means documenting how its adapter spawns `nexus` (or uses the SDK), not adding `hol-guard` as a runtime dependency.

**Requirement area [INT]:** because the SDK exists to prepare a proper Guard integration, the **gate-status query** and the **pre-execution decision point** are now a stated requirement area (§9, F-16 to F-18), no longer a candidate. Their shape stays open:
> [DEC 2026-12-13] Q9 assigns SDK-8 to v1.4.1. See the [integrator specification](../v1.4.1/GUARD_INTEGRATION_SPEC.md) for registration, wire format, gate status and deadlines.

[INT] The integration guide (SDK-6) is documentation. The gate-status and pre-execution requirement area (F-16 to F-18, unit SDK-8) is code planned for v1.4.1.

## 9. Requirements

Each requirement has a pass/fail check. IDs are unchanged where they existed; new ones continue the numbering.

### Functional (F)
- F-1: Importing the SDK runs nothing (no commander, no HOME read, no output, no listener, no timer) — same as PF-4 lib entry. *Check:* the import test in `cli/test/lib_entry.test.ts` extended to the SDK entry: no stdout/stderr, no active handles, no HOME read, closed module graph.
- F-2: `connect()` spawns the sidecar, resolves on `hello`, and negotiates the protocol version in `initialize`. A version outside the SDK's supported range rejects `PROTOCOL_ERROR` and shuts the child down. No `hello` within `readyTimeoutMs` rejects `TIMEOUT` and kills the child. *Check:* fake sidecar emitting a supported version, an unsupported one, and no `hello`.
- F-3: `runTask()` sends one prompt and resolves with `TaskResult`; `execution` and `outcome` are copied from the sidecar's `turn.result` unchanged (Q1). *Check:* fixtures for every combination of `ExecutionState` × `EngineeringOutcome` come back identical.
- F-4: `streamTurns()` yields `TurnEvent`s in sidecar order, ends after `turn.result`, and cancels the turn if the consumer stops early. *Check:* order test; `break` mid-turn results in a `cancel` on the wire and no sidecar still running the turn.
- F-5: Approvals are answered only by the embedder's `onApproval`; one call at a time; `always` is never `true`; missing handler, thrown error, rejected promise, non-`"approve"` return, or timeout all deny. *Check:* wire-fixture test per case asserting the exact message sent; static check that no code path in the SDK writes `always: true`; no raw-send export.
- F-6: `cancel()` aborts the running turn; `AbortSignal` aborts too. The in-flight turn resolves with an interrupted `execution`; aborted before send rejects `ABORTED`. *Check:* both paths.
- F-7: `receipt()` returns the sidecar's evidence receipt unchanged and rejects `BUSY` during a turn. `verifyReceiptChain()` is a separate experimental SDK call with no arguments. It sends `receipt.verify` (`{type, id}`) and receives `receipt.verify.result` (`{type, id, verdict}`), where `verdict` has the `ChainVerdict` shape (`intact`/`unchained`/`broken`, with the fields defined by the schema). It verifies only the **current sidecar session's flight-recorder log**; it does not search workspace or global logs. The feature is advertised as `receipt.verify` and remains disabled unless the client opts in through `initialize.experimental: true`; a call without opt-in receives `EXPERIMENTAL_DISABLED`. It rejects `BUSY` during a turn. `intact` means the recorded links are internally consistent, not signed or protected against a rewritten/truncated tail without an external head anchor. `broken`, `unchained`, missing, malformed, unreadable or ambiguous data never means intact; unreadable data returns an error and never an intact verdict. *Check:* pass-through and wire fixtures for each verdict, experimental opt-in/denial, BUSY, malformed data and fail-closed read error (Q16, decided 2026-12-09).
- F-8: `close()` / `[Symbol.asyncDispose]()` shuts the sidecar down (graceful, then SIGTERM, then SIGKILL 5 s later), is safe to call twice, and leaves no child process behind even if the sidecar ignores SIGTERM. *Check:* a fake sidecar that ignores signals; assert the pid is gone.
- F-9: A second `runTask`/`streamTurns` while one is active rejects `BUSY`. *Check:* both methods, plus `receipt()` and `resumeSession()` during a turn.
- F-10: Structured output: `outputSchema` reaches the sidecar and the model request (Q3). *Check:* wire fixture shows the schema; behaviour for non-conforming model output defined in Q3.
- F-11: Image inputs (`local_image`) are forwarded to the sidecar (Q3). *Check:* wire fixture; a path outside the workspace is handled per the sidecar's existing file rules (state which).
- F-12: ACP server mode speaks JSON-RPC 2.0 over stdio and supports `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, `tool_call`/`tool_call_update` streaming, `session/request_permission` (`allow_once`/`reject_once`), `_nexus/receipt/get`, `_nexus/verify`, within the limits in §5.4. *Check:* AC-1 fixture suite; AC-2 two real clients.
- F-13: ACP deviations enforced: no client-supplied MCP servers (reported in `_meta`), batch refused, `allow_always`/`reject_always` never offered. [FIX] The original said `reject_never`; ACP's option is `reject_always`. *Check:* a fixture for each.
- F-14 [NEW]: If the sidecar exits mid-turn, the pending turn rejects `CHILD_EXITED`, any pending approval is treated as denied, the client becomes `CLOSED`, and nothing restarts it. *Check:* kill the fake sidecar mid-turn.
- F-15 [NEW]: An unknown event type is passed through as a `TurnEvent` and never answered or treated as an approval. A malformed line emits `protocol-error` and does not crash the client. *Check:* fixtures.
- F-16 [INT] **Gate status (read-only).** The contract offers a query that reports whether Nexus's verification/merge record for the current worktree is present and matches the current branch, head commit and tree. The query has no side effects and never changes a verdict. Anything that prevents an answer (missing record, unreadable file, mismatch, error) is reported as **not valid**, never as valid. *Check:* fixtures for present-and-matching, absent, stale head, wrong tree, corrupt record; each non-matching case returns not valid.
- F-17 [INT] **Pre-execution decision point.** Before an action in scope runs, Nexus can pause it and let an integrator (e.g. a Guard adapter) see it. The integrator's answer may only deny or escalate; it cannot turn a refusal into an allow. Required registrations deny on missing, late, failed or malformed answers. Optional registrations leave the decision to Nexus in those cases. Neither mode grants approval. *Check:* hostile-adapter tests (deny, escalate, allow, timeout, crash, garbage) with wire fixtures; the allow case must not change the outcome of a Nexus refusal.
- F-18 [INT] **Integrator identity is not authority.** Which integrator is connected (Guard, IDE, desktop client) is recorded where receipts record provenance (Q5), and never grants rights. *Check:* the same request from different integrators gets the same gate result.

Scope and shape of F-16 and F-17 are Q9.

### Non-functional (NF)
- NF-1: No new runtime dependency (NDJSON + `node:crypto` only), including type-only dependencies (so no `JSONSchema7` import). *Check:* the published package's `dependencies` list is unchanged.
- NF-2: The sidecar process enforces gates; the SDK cannot bypass approval, sandbox, or verification. [FIX] This was unqualified, but options such as `sandbox: "none"`, `extraArgs`, `sidecarScript`, and `node` can weaken enforcement. Restated: *nothing the SDK sends over the protocol can bypass a gate; options that choose the child process or its flags are the embedder's own authority and are limited per Q4.* *Check:* G-3 suite against the SDK.
- NF-3: Socket/listener (if any future HTTP transport) is mode 0600 with token + origin check (PF-3 principle). No such transport in v1.4.0.
- NF-4: All exported types have a checked-in JSON Schema; a parity test fails CI on drift.
- NF-5: `make test` green; the hostile gate-bypass suite (G-3) passes against the SDK.
- NF-6: Docs + runnable example in CI (G-6): an example script runs a verified task through the SDK entry point.
- NF-7 [NEW] Observability: the SDK emits `event`, `protocol-error`, and `exit` (with the child's stderr tail on failure); it logs nothing by default, sends no telemetry, and makes no network calls of its own. Events and errors never contain credentials (sidecar `models.catalog` already omits them). Every `TaskResult` carries `turnId`, and `receiptId` where one exists, so a caller can correlate with Nexus's records. *Check:* a test that scans SDK output for the env values passed in.
- NF-8 [NEW] Compatibility: see §7. *Check:* fake sidecars at the lowest and highest supported versions, and one just outside.
- NF-9 [INT] **Integrator compatibility policy.** A published policy states, per SDK release: supported Nexus versions and sidecar protocol versions; whether a change is breaking; deprecation rules; and how an incompatible pairing fails (fail closed at `connect()`, per NF-8 and §7). *Check:* the policy document exists, the supported-version table matches the ledger, and a CI test covers an out-of-range pairing. Contents are Q6 and Q15.
- NF-10 [INT] **Platforms.** The supported-platform list and the behaviour when no enforcing sandbox exists are stated and tested (Q8).
- NF-11 [CORE] **Parity, mostly by construction, plus a test.** Parity is achieved mainly **structurally**: Nexus's own surfaces use the SDK/contract, so they cannot drift from it. The test is the safety net for whatever has not moved yet.
  - *Structural:* each surface in the §16 inventory is classified as "via contract" or "bypasses contract". A surface that bypasses is listed with a reason and a target. The list of allowed bypasses is checked in, and a new bypass that is not on it fails CI.
  - *Test:* (1) every sidecar command and event in the protocol schema is either usable from the SDK or listed with a reason in the "not exposed to the SDK" table (§15.3); (2) the SDK, the TUI (Rust) and the other protocol clients are built and tested against the same protocol schema and ledger entry (the existing `cli/test/protocol_parity.test.ts` already ties the TypeScript and Rust sides to one schema); (3) for a fixed set of scenarios (approval, denial, sandbox denial, verification verdict, cancel, resume), driving them through the SDK and through each Nexus surface produces the same `execution`, `outcome`, verdict and receipt hash.
  - *SDK-first check:* a pull request that adds a protocol command/event or a surface capability without a matching SDK/ledger change fails CI, unless it carries a recorded exception.
  - *Check:* the parity test and the bypass inventory run in CI and are release gates (§10). The scenario set and thresholds are Q19.

## 10. Acceptance criteria and release gates

Gate G-2 (protocol conformance): schema parity test + wire-fixture suite green; **AC-2** passes against two real ACP clients (Zed and JetBrains AI Assistant) or the release marks ACP "experimental". G-2, G-3 and E-1…E-11 run on Linux. The macOS arm64 CI job is also a blocking release check for the Rust test suite and CLI unit tier, as required by E-6 and §11.1.6; passing it does not by itself promote macOS to a supported platform (D-SDK-2).
Gate G-3 (gate bypass): a hostile client/hook/plugin/schedule/policy cannot approve a denied action, raise a verdict, widen a policy tier, or remove verification-file protection — tested against the SDK.
Gate G-6 (docs/examples): `docs/PROTOCOL.md`, SDK docs, hooks, plugins, policy, schedules, audit documented with runnable examples in CI. [FIX] `docs/PROTOCOL.md` still says "No Agent Client Protocol (ACP)… planned as AC-1"; updating it is part of SDK-3.
New for v1.4.0: SDK example script runs a verified task through `NexusClient` in CI (F-1/F-2/F-3/F-5/F-7/F-8).

**Release and rollout [NEW]**
1. Merge SDK-5's v1.4.0 publish guard (PR 1), then SDK-0 (PR 2). Nothing is published.
2. After SDK-0, merge the v1.4.0 protocol, client, ledger, docs and test packages according to §11.1.2 and the accepted plan. Nothing is published.
3. ACP ships as "experimental" unless AC-2 has run against Zed and JetBrains AI Assistant.
4. External publishing happens only on the owner's explicit authorisation (D13).
5. A release is blocked if any G-3 test is red; the schema, either ledger or exports disagree; the publish guard test is red; or the first-class parity test (NF-11) is red.
6. [INT] Integrator readiness is not claimed until the compatibility/deprecation policy is published (NF-9), ACP client targets are confirmed, and the Guard exit criterion is completed in v1.4.x (Q17/X-1). This is not a v1.4.0 release gate.
7. [CORE] SDK-first gate applies from v1.4.0: no new surface capability ships without its contract and SDK counterpart (or a recorded exception). Existing bypasses (§16) migrate in the v1.4.x order in Q24; each migration is a separate, revertible slice with parity green before and after.
   > [DEC] Q15 (2026-12-11): deprecation lasts at least two SDK API releases or 90 days, whichever is longer. A major incompatibility triggers rollback to the last compatible release, fail-closed pairing checks, a deprecation notice, and an advisory; publish a corrected release only when authorized.

## 11. v1.4.0 work units

| Unit | What | Size | Pri | Depends |
|------|------|------|-----|---------|
| SDK-1 | `NexusClient` convenience layer over `SidecarClient`: `runTask`, `streamTurns`, `receipt`, `cancel`, `close`, `Symbol.asyncDispose`, options passthrough, approval-handler contract, `streamTurns` semantics. [FIX] `outputSchema` and image blocks moved to SDK-1a | M | P1 | PF-4 (done) |
| SDK-1b [DEC] | Protocol additions: experimental `session.resume` and `session.resumed`; stable optional `turn.result.receipt_id` and `turn.result.usage`; schema, ledger, fixtures, docs and Rust parity | M | P1 | PF-1 (done) |
| SDK-1a [NEW] | Sidecar protocol additions for `outputSchema` and image blocks (PF-1 schema, parity test, version/capability bump). Needed before F-10/F-11 can pass; not in the original plan. Pending Q3 | M? | P1 | PF-1 |
| SDK-2 | API version ledger entry + schema-diff CI test; exported-types parity test | S | P1 | SDK-1 |
| SDK-3 | Docs: `docs/SDK.md` (this), `docs/PROTOCOL.md` update for client transport, runnable CI example script | S | P1 | SDK-1 |
| SDK-4 | ACP transport conformance (AC-2): fixture suite + two real ACP clients (decision D14); mark experimental until green | M | P1 | AC-1 (done) |
| SDK-5 | Publish guard (v1.4.0); package name, licence and publishing decision remain governed by D13 (v1.4.x). The guard keeps the package private and blocks unauthorized publish paths. | S | P1 | none for guard; SDK-2 for D13 remainder |
| SDK-6 | HOL Guard integration guide (documented, no code): how a Guard adapter drives Nexus via the SDK; Guard receipts recorded beside Nexus receipts as untrusted annotations | S | P2 | SDK-1 |
| SDK-7 | Gate-bypass suite additions targeting the SDK (hostile client cannot approve-denied, no allow-always, handler failure denies) | S | P1 | SDK-1 |
| SDK-11 [CORE] | Internal-consumer inventory kept as a checked-in bypass list (§16.1); CI check that no new bypass appears; SDK-first check on protocol/ledger changes (NF-11) | S | P1 | SDK-2 |
| SDK-9 [PAR] | First-class parity test (NF-11): SDK-exposed command/event inventory vs protocol schema, shared ledger/schema check, scenario parity between SDK and the TUI's protocol use | S | P1 | SDK-1 |
| SDK-10 [PAR] | Quality-bar gap closure for the items marked GAP in §15.1 that Mike accepts: SDK changelog/compatibility table, quickstart and runnable examples per integrator type, error-reference page | S | P1 | SDK-3 |
| SDK-8 [INT, requirement area; v1.4.1 per Q9] | Gate-status query (read-only) and pre-execution decision point for integrators, per F-16/F-17 | ? | ? | SDK-1 |
| SDK-12 | Session listing and forking over the protocol (`session.list`, `session.fork`) | M | P1 | SDK-1b, SDK-1 |

[DEC] Release sequence: merge the SDK-5 publish guard first, then SDK-0 (this specification and its decisions). After SDK-0 merges, start only units whose owner decisions and dependencies are clear. SDK-1 slices (i) and (ii), SDK-1b, SDK-11, SDK-3 prose and test scaffolding may proceed on their planned branches; SDK-1 slice (iii) waits for SDK-1b, and dependent SDK-2/SDK-3/SDK-7/SDK-9 work follows the dependency table. The D13 package and publishing remainder of SDK-5 stays in v1.4.x after SDK-2.

Roll-over rule [FIX]: SDK-4 remains v1.4.x and ACP stays experimental unless AC-2 passes. D13 package naming/licence/publishing remains v1.4.x; the v1.4.0 fail-closed publish guard cannot slip.

### 11.1 Accepted v1.4.0 cut line (Q29, 2026-12-09)

Mike (2026-12-08): *"being very specific about what's included in the v1.4.0 vs v1.4.x is imperative."* This accepted cut line assigns **every** work unit, **every** requirement and **every** internal-consumer row to exactly one release: **v1.4.0**, **v1.4.x** or **later**. There is no "conditional" bucket. An item that depends on an open question has a provisional placement and names the question that could move it. The assignments and counts below follow the v1.4.0 plan accepted on 2026-12-09. Context: D-SDK-1 (the protocol is the SDK; clients are built on it) and D-SDK-2 (v1.4.0 is the SDK/protocol work; promoting macOS to supported and adding platforms are deferred).

#### 11.1.1 Release assignment — one table

Columns: **Release** is the provisional placement. **Decided by** names the open question that could move it; a dash means no open question remains. **Depends on** is copied from the work-unit table (units) or is the unit that delivers it (requirements, rows). `S-1` is not a dependency id: rows 60, 61 and 65 depend on row 59.

| # | Item | Kind | Release (provisional) | Decided by | Depends on |
|---|------|------|-----------------------|------------|------------|
| 1 | SDK-1 `NexusClient` TypeScript client over `SidecarClient` | Work unit | **v1.4.0** | — | PF-4 (done) |
| 2 | SDK-1a protocol additions for `outputSchema` and image blocks | Work unit | **v1.4.x** | Q3 | PF-1 |
| 3 | SDK-2 ledger entry, schema-diff CI, exported-types parity | Work unit | **v1.4.0** | — | SDK-1 |
| 4 | SDK-3 docs (`docs/SDK.md`, `docs/PROTOCOL.md`), runnable CI example | Work unit | **v1.4.0** | — | SDK-1 |
| 5 | SDK-4 ACP conformance: fixture suite + two real ACP clients | Work unit | **v1.4.x** | Q14/D14 | AC-1 (done) |
| 6 | SDK-5 publish guard (part of SDK-5 that makes `npm publish` fail) | Work unit, part | **v1.4.0** | — | — |
| 7 | SDK-5 package name, licence, publishing (rest of SDK-5) | Work unit, part | **v1.4.x** | D13, Q7 | SDK-2 |
| 8 | SDK-6 HOL Guard integration guide (docs, no code) | Work unit | **v1.4.x** | — | SDK-1 |
| 9 | SDK-7 gate-bypass suite additions for the SDK | Work unit | **v1.4.0** | — | SDK-1 |
| 10 | SDK-8 gate-status query and pre-execution decision point | Work unit | **v1.4.1** | Q9 (d) | SDK-1 |
| 11 | SDK-9 first-class parity test (NF-11) | Work unit | **v1.4.0** | — | SDK-1 |
| 12 | SDK-10 quality-bar gap closure: changelog/compatibility table, per-integrator examples, error-reference page | Work unit | **v1.4.x** | — | SDK-3 |
| 13 | SDK-11 checked-in bypass list, CI check for new bypasses, SDK-first check | Work unit | **v1.4.0** | — | SDK-2 |
| 14 | F-1 import runs nothing | Requirement | **v1.4.0** | — | SDK-1 |
| 15 | F-2 `connect()`, `hello`, version negotiation, `PROTOCOL_ERROR`, `TIMEOUT` | Requirement | **v1.4.0** | — | SDK-1 |
| 16 | F-3 `runTask` copies `execution` and `outcome` | Requirement | **v1.4.0** | Q1 (which fields) | SDK-1 |
| 17 | F-4 `streamTurns` order, end, early-exit cancels | Requirement | **v1.4.0** | — | SDK-1 |
| 18 | F-5 approvals only via `onApproval`, never `always`, failures deny | Requirement | **v1.4.0** | — | SDK-1, SDK-7 |
| 19 | F-6 cancel and `AbortSignal` | Requirement | **v1.4.0** | — | SDK-1 |
| 20 | F-7 `receipt()` pass-through, `BUSY` during a turn | Requirement | **v1.4.0** | — | SDK-1 |
| 21 | F-8 `close()` / dispose, no orphan child | Requirement | **v1.4.0** | — | SDK-1 |
| 22 | F-9 second turn rejects `BUSY` | Requirement | **v1.4.0** | — | SDK-1 |
| 23 | F-10 structured output (`outputSchema`) | Requirement | **v1.4.x** | Q3 | SDK-1a |
| 24 | F-11 image inputs | Requirement | **v1.4.x** | Q3 | SDK-1a |
| 25 | F-12 ACP server methods and limits | Requirement | **v1.4.0** (exists since AC-1; v1.4.0 re-verifies by the AC-1 fixture suite) | — | AC-1 (done) |
| 26 | F-13 ACP deviations (no client MCP servers, batch refused, no `allow_always`/`reject_always`) | Requirement | **v1.4.0** (exists; re-verified) | — | AC-1 (done) |
| 27 | F-14 sidecar exits mid-turn → `CHILD_EXITED`, pending approval denied, no restart | Requirement | **v1.4.0** | — | SDK-1 |
| 28 | F-15 unknown event passed through, malformed line → `protocol-error` | Requirement | **v1.4.0** | — | SDK-1 |
| 29 | F-16 gate status (read-only) | Requirement | **v1.4.1** | Q9 (d) | SDK-8 |
| 30 | F-17 pre-execution decision point | Requirement | **v1.4.1** | Q9 (d) | SDK-8 |
| 31 | F-18 integrator identity is not authority | Requirement | **v1.4.1** | Q9 (d), Q5 | SDK-8 |
| 32 | NF-1 no new runtime dependency | Requirement | **v1.4.0** | — | SDK-1 |
| 33 | NF-2 nothing sent over the protocol bypasses a gate | Requirement | **v1.4.0** | Q4 (options) | SDK-7 |
| 34 | NF-3 socket/listener mode 0600, token, origin | Requirement | **later** (no such transport in v1.4.0) | — | — |
| 35 | NF-4 exported types have checked-in JSON Schema, parity test | Requirement | **v1.4.0** | — | SDK-2 |
| 36 | NF-5 `make test` green, G-3 passes against the SDK | Requirement | **v1.4.0** | — | SDK-7 |
| 37 | NF-6 docs + runnable example in CI | Requirement | **v1.4.0** | — | SDK-3 |
| 38 | NF-7 observability, no telemetry, no secrets in output | Requirement | **v1.4.0** | — | SDK-1 |
| 39 | NF-8 compatibility: supported protocol versions, out-of-range fails closed | Requirement | **v1.4.0** | — | SDK-2 |
| 40 | NF-9 integrator compatibility policy published | Requirement | **v1.4.0** | Q6, Q15 (contents) | SDK-2, SDK-3 |
| 41 | NF-10 supported-platform list | Requirement | **later** | D-SDK-2 | — |
| 42 | NF-11 parity: structural + test + bypass list + SDK-first check | Requirement | **v1.4.0** | Q19 (scenario set) | SDK-9, SDK-11 |
| 43 | Migration row 1: Rust TUI | Internal consumer | **v1.4.0** (already uses the protocol; add to parity test, no migration) | — | SDK-9 |
| 44 | Migration row 2: Node REPL / `nexus run` | Internal consumer | **v1.4.x** | — | SDK-11 (list) |
| 45 | Migration row 3: ACP server `nexus acp` (in-process `SidecarServer`) | Internal consumer | **v1.4.x** | — | SDK-11 (list) |
| 46 | Migration row 4: GitHub Action, run | Internal consumer | **v1.4.x** | Q26 | SDK-11 (list) |
| 47 | Migration row 5: GitHub Action, verify | Internal consumer | **v1.4.x** | Q26, Q9 | SDK-11 (list) |
| 48 | Migration row 6: `stream-json` | Internal consumer | **v1.4.x** | Q27 | SDK-11 (list) |
| 49 | Migration row 7: batch and team | Internal consumer | **v1.4.x** | — | SDK-11 (list) |
| 50 | Migration row 8: background runner / jobs | Internal consumer | **v1.4.x** | — | SDK-11 (list) |
| 51 | Migration row 9: schedules and triggers | Internal consumer | **v1.4.x** (follows row 8) | — | row 8 |
| 52 | Migration row 10: MCP `serve-mcp` (`nexus_verify`) | Internal consumer | **v1.4.1** | Q9 | SDK-11 (list) |
| 53 | Migration row 11: unix-socket attach | Internal consumer | **v1.4.0** (already uses the protocol; add to parity test, no migration) | — | SDK-9 |
| 54 | Migration row 12: embedding example | Internal consumer | **v1.4.0** (already uses the library entry point; keep as reference) | — | SDK-3 |
| 55 | Migration row 13: audit export | Internal consumer | **v1.4.x** | — | SDK-11 (list) |
| 56 | Promoting macOS to supported, and adding new platforms | Deferred work | **later** | D-SDK-2 | — |
| 57 | SDK-1b protocol additions: `session.resume`, `session.resumed`, `turn.result.receipt_id`, `turn.result.usage` | Work unit | **v1.4.0** | — | PF-1 (done) |
| 58 | SDK-12 session listing and forking (`session.list`, `session.fork`) | Work unit | **v1.4.x** | — | SDK-1b, SDK-1 |
| 59 | Secure sandbox defaults: Linux bwrap, macOS Seatbelt, explicit opt-out when unavailable | Security control | **v1.4.0** | — | — |
| 60 | Proxy-enforced registry host allowlist in the sandbox, with operator-configurable additions | Security control | **v1.4.0** | — | row 59 |
| 61 | Baseline seccomp deny filter under bwrap | Security control | **v1.4.0** | — | row 59 |
| 62 | OS keychain-backed API keys, with config.env fallback | Security control | **v1.4.0** | — | — |
| 63 | Rust cargo-fuzz targets and TypeScript fast-check parser properties | Quality control | **v1.4.0** | — | — |
| 64 | Block new TypeScript `any` and enforce measured changed-line coverage floor | Quality control | **v1.4.0** | — | — |
| 65 | macOS CI cargo test and unit tier | Quality control | **v1.4.0** | — | row 59 |
| 66 | Supported-version and advisory process update in `SECURITY.md`; private reporting enabled | Security documentation | **v1.4.0** | — | — |
| 67 | Second-review gate for security-sensitive paths, satisfied by manually triggered CodeRabbit review | Release control | **v1.4.0** | — | — |

**Accepted counts:** v1.4.0 = 42 items; v1.4.x = 22 items; later = 3 items. Total 67. On 2026-12-09 the owner added nine security/quality controls in rows 59–67. macOS CI testing is in scope but does not promote macOS to a supported platform (D-SDK-2).

Notes on placements:
- **SDK-5 is split** into two lines by the accepted plan: the fail-closed publish guard is v1.4.0; package naming, licence and publishing remain v1.4.x under D13.
- **F-12/F-13** describe the ACP server that exists since AC-1. Placing them in v1.4.0 means "re-verified by the AC-1 fixture suite", not new work. The real-client conformance (SDK-4) is v1.4.x, so v1.4.0 ships ACP marked **"experimental"** (G-2).
- **NF-9** (integrator compatibility policy) is placed in v1.4.0 because third parties cannot rely on a contract with no compatibility statement. Q6 and Q15 are now resolved by the dated decisions above; any later policy change requires a new owner decision.
- **First internal migration slice:** none is placed in v1.4.0. v1.4.0 ships the inventory and the bypass list (SDK-11) so that no *new* bypass appears; moving existing bypasses starts in v1.4.x (Q24) in the order recorded in §16.1.

#### 11.1.2 Dependency check

Rule: nothing placed in v1.4.0 may depend on an item placed in v1.4.x or later.

| v1.4.0 item | Depends on | Where the dependency is placed | Result |
|-------------|-----------|-------------------------------|--------|
| SDK-2, SDK-3, SDK-7, SDK-9 | SDK-1 | v1.4.0 | OK |
| SDK-5 guard | — | — | OK |
| SDK-11 | SDK-2 | v1.4.0 | OK |
| F-5, NF-2, NF-5 | SDK-1, SDK-7 | v1.4.0 | OK |
| NF-4, NF-8, NF-9 | SDK-2 (, SDK-3) | v1.4.0 | OK |
| NF-11, rows 1 and 11 | SDK-9 (, SDK-11) | v1.4.0 | OK |
| Rows 2–10, 13 (v1.4.x) | SDK-11 list | v1.4.0 | OK (a later item may depend on an earlier one) |
| SDK-1a, SDK-10 (v1.4.x) | PF-1, SDK-3 | earlier / v1.4.0 | OK |
| Rows 60, 61, 65 | row 59 | v1.4.0 | OK |

**Result: no dependency conflicts found** between releases. Two things to note, not conflicts:
1. **SDK-2 depends on SDK-1** in the table, but the ledger and schema work is about the protocol. If SDK-1 slips, SDK-2 need not. Consider changing SDK-2's dependency to PF-1/PF-4 (both done). Not changed here.
2. **Migration row 9 (schedules/triggers)** follows row 8 (background runner). Both are v1.4.x, so no release boundary is crossed.

#### 11.1.3 v1.4.0 exit criteria (each pass/fail; Linux)

| # | Criterion | Pass when |
|---|-----------|-----------|
| E-1 | Protocol schema and ledger agree | Published protocol schema, TypeScript types and Rust TUI types match on shared fixtures, including `session.resume`, `session.resumed`, `turn.result.receipt_id`, `turn.result.usage`, and experimental `receipt.verify` (Q16); ACP verification update fixtures match the documented `session_info_update` metadata (Q11); `VERSIONS.json` and `LIB_API_VERSIONS.json` list their changes; the ledger lists every exported client symbol. |
| E-2 | TypeScript client works end to end | Runnable example starts the sidecar through the client, runs a task with trusted verifier, and exits 0 only if outcome is `VERIFIED`; `TaskResult.receiptId` matches the receipt for that turn (`null` if none); `usage` appears only when the provider reported it; `verifyReceiptChain()` returns only the sidecar's explicit chain verdict. |
| E-3 | Fail-closed approvals | No handler, throw, rejection, non-`"approve"` result, or embedder `AbortSignal` timeout produces anything but denial on wire; no code path writes `always: true`; no raw-send export. |
| E-4 | Fail-closed lifecycle and sandbox default | Child exit, unsupported protocol version, and missing `hello` fail as specified; unknown resume ID returns `NOT_FOUND` without a fresh session or conversation change; active turn returns `BUSY`; missing experimental flag returns `EXPERIMENTAL_DISABLED`; unix-socket resume returns `NOT_PERMITTED`. Linux defaults to bwrap; macOS defaults to Seatbelt; unavailable enforcing engines refuse unless `--sandbox none` is explicit. |
| E-5 | Gate bypass | G-3 hostile suite passes against SDK and protocol. |
| E-6 | Parity and security test coverage | NF-11 passes: no surface outside the checked-in bypass list reaches core without protocol; in-process `SidecarServer` handling is allowed only where the surface goes through protocol dispatch (Q25); SDK-first check is green; scenario parity between TypeScript client and Rust TUI covers approval, denial, sandbox denial, verdict, cancel and resume. Fuzz targets, new-`any` gate, changed-line coverage floor, macOS CI unit/cargo tests and the security-controls validation matrix in §11.1.6 pass. |
| E-7 | Publish guards | `private: true`; dry-run publish fails through `prepublishOnly` without the owner-set marker; release check rejects `npm publish --ignore-scripts`; `lib_entry.test.ts` asserts the package remains private. |
| E-8 | Compatibility and security policy | Integrator compatibility/deprecation policy is published and its supported-version table matches the ledger; `SECURITY.md` lists supported versions and the advisory process, and private vulnerability reporting is enabled. |
| E-9 | Docs | `docs/PROTOCOL.md` no longer says ACP or the library entry point is planned; `docs/SDK.md` and this spec exist; example runs in CI; sandbox/network residual limits are documented. |
| E-10 | Release-line integrity | Every v1.4.0 item in §11.1.1 and §11.1.6 is done; none depends on v1.4.x; CHANGELOG lists what moved to v1.4.x. |
| E-11 | No partial surface | No v1.4.x protocol command, event or client method (including `outputSchema`, images, gate status, session listing or forking) is exposed, half-implemented or documented as available in v1.4.0. |

#### 11.1.6 Security and quality controls added 2026-12-09

**RC3 acceptance amendment for E-6 and E-10.** The owner accepts the post-merge review of #1309 and the reviewed fix #1317 for GOV-1. All remaining external S-2 qualification rows in this matrix move to v1.4.1 under the [owner disposition](SECURITY_SCOPE.md#rc3-owner-disposition). The table preserves the full validation plan. The v1.4.0 decision applies only to the retained controls. Unrun rows carry no pass claim.

The following controls are part of the v1.4.0 cut line subject to this amendment. The network allowlist defaults to `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `index.crates.io`, `static.crates.io`, `proxy.golang.org`, `sum.golang.org`, `github.com`, and `raw.githubusercontent.com`. Operators may add private registry or mirror hosts. No wildcard grant is enabled by default; if an operator explicitly configures one, it matches complete DNS labels only (for example, `*.example.org` matches `a.example.org`, not `example.org` or `badexample.org`) and is covered by positive and negative tests. `--sandbox-network` and `NEXUS_SANDBOX_NETWORK` request allowlisted proxy access on Linux Bubblewrap. Operators can add DNS names or explicit wildcard entries using `NEXUS_SANDBOX_NETWORK_ALLOWLIST`. The proxy rejects off-list connection targets. For plain HTTP it checks the host on the first plain HTTP request and forwards later bytes to the same pinned destination without rechecking subsequent request headers. For HTTPS it checks CONNECT and the initial TLS server name without inspecting encrypted requests. Allowlisted registry hosts can still receive data through authenticated upload or publish operations; this residual risk must be documented.

| Control | Required validation evidence |
|---|---|
| Sandbox default | Linux uses bwrap and macOS uses Seatbelt by default. If no enforcing engine is available, startup refuses and names explicit `--sandbox none` opt-out. Docker profile matches bwrap. Read-only, worktree and files-only worker behavior is preserved; SDK `sandbox: "none"` is explicit. |
| Network bypass resistance | Inside the sandbox, off-list domains, raw IPv4/IPv6 literals, UDP/QUIC, direct TCP that bypasses the proxy (including to an allowlisted host), and tools ignoring `HTTP_PROXY` fail. The network namespace has no route except to the proxy. |
| DNS | In-box DNS queries fail; the proxy resolves names. Rebinding to private addresses after host validation is refused. |
| Host matching | Filter CONNECT host and TLS SNI; reject mismatch/domain fronting and redirects to off-list hosts. Wildcard behavior is explicit and tested. No TLS interception or custom CA. |
| Ecosystems | Lockfile installs pass for npm, pnpm, yarn, pip, uv, poetry, cargo and go with defaults, behind a corporate upstream proxy, and against operator-configured private registries. |
| Regression and performance | Real-project smoke suite, evaluator suites and T4 fault-injection matrix pass with sandbox default. Measure and publish per-command and per-install overhead. |
| Platforms | Run the matrix on Ubuntu 22.04/24.04, Debian 12, Fedora 40 and macOS. macOS CI includes `cargo test` and the unit tier; this does not itself promote macOS to supported status (D-SDK-2). |
| Seccomp, keychain and fuzzing | Test the bwrap seccomp deny-list; macOS Keychain and Linux libsecret key storage with `config.env` fallback; Rust `cargo-fuzz` targets and TypeScript `fast-check` properties for diffs/`patch_file`, safe paths, sidecar/ACP JSON-RPC, registry JSON, TOML policy and webhook payloads. |
| Static quality and review | CI rejects new TypeScript `any` and enforces a changed-line coverage floor. Security-sensitive path changes require a second review; a manually triggered CodeRabbit review satisfies this gate. |

#### 11.1.4 Rules for v1.4.x releases (proposal)

A v1.4.x release may contain:
1. **Only additive protocol changes.** New optional fields, event types, commands or capabilities. No removal, renaming or changed meaning of an existing message within the protocol version. A breaking change needs a new protocol version and Mike's decision.
2. **No weakening of fail-closed behaviour.** Nothing may turn a denial, refusal or "not valid" into an allow or valid. The G-3 suite stays green.
3. **No new bypass of the protocol.** The bypass list may shrink, never grow, unless Mike records an exception.
4. **Only items listed as v1.4.x in §11.1.1**, plus bug fixes. Anything else needs a decision.
5. **Each internal migration is one revertible slice**, with the parity test green before and after.

#### 11.1.5 Rules for slipping an item out of v1.4.0 (proposal)

1. **Who decides:** only Mike. A slip is recorded in the changelog and in §11.1.1 with the date and reason.
2. **What must remain true:**
   - No fail-open path is shipped. If the slipped item is needed to keep a path fail-closed, it cannot slip.
   - A slipped item leaves **no partial surface**: no protocol command/event, client method, flag or doc that exposes half of it. It is removed or hidden behind the `experimental` flag and documented as not available.
   - Items that depend on it are re-checked (§11.1.2) and slip with it or are re-planned.
   - The publish guard, G-3 suite and parity test stay green.
3. **What cannot slip:** the publish guard, the G-3 gate-bypass suite, the fail-closed semantics (E-3, E-4) and the parity test (E-6).

**Q29 decided (2026-12-09):** accept this cut line, exit criteria and release/slip rules. No internal migration slice is placed in v1.4.0; existing consumers begin migrating in v1.4.x in the order recorded in §16.1.

## 12. Open decisions

**Decision reconciliation (updated 2026-12-11 against `docs/v1.4.0/PLAN.md`):**

- Closed decisions recorded above: D-SDK-1/D-SDK-2; Q1–Q6 (including Q4's process-option surface and Q6's API-ledger identity), Q8–Q11, Q13–Q14, Q16–Q25, Q28–Q29; the 2026-12-09 platform and Linux-only conformance decisions; SDK-1b and SDK-12 placement; and the SDK-5 publish guard.
- Open by plan: Q7 (D13 package/licence/publish decision), Q12 (event-trigger wording/target), Q26 (GitHub Actions contract and `-y`), Q27 (`stream-json` contract).
- **R-5 reconciliation:** the plan's header labels Q4, Q6, Q11, Q16 and Q25 closed. Q6's API-ledger identity is one constant, version 2; the recorded owner decisions resolve Q4 (complete process-option surface), Q6/NF-9 (SDK API v2 supports Nexus Code 1.4.x and protocol v1), Q11 (ACP verification update), Q15 (two-release/90-day deprecation floor and major-incompatibility rollback), Q16 (experimental chain-verification call) and Q25 (in-process `SidecarServer` dispatch is allowed). Q18 is resolved only for v1.4.0 scope by the plan's explicit non-goal; no decision is made about later releases.
- Remaining gates: NF-9 still requires its compatibility test against the supported protocol range; the policy values themselves are decided. Q11, Q16 and Q25 no longer block their corresponding SDK slices. These decisions do not promote any v1.4.x surface into v1.4.0.


**Decided (2026-12-08) [DEC]**
- **D-SDK-1:** the versioned protocol is the SDK; language clients (TypeScript library, Rust TUI client, others later) are built on top of it. Closes Q23.
- **D-SDK-2:** v1.4.0 is the SDK/protocol work in its entirety. Promoting macOS to a supported platform and adding new platforms are deferred to a later release (target not named); macOS arm64 remains best effort.

- D13: Publish `@nexus-code-ai/nexus-sdk` to npm? Package name and licence; owner authorisation required. Default: no publish, entry point documented only (and now enforced by the publish guard).
- D14/Q14 (decided 2026-12-09): test AC-2 against Zed and JetBrains AI Assistant on Linux.

Questions raised by the review. **Effect of Mike's clarification** ("prepare for a proper integration with HOL Guard, integration with IDEs, desktop clients, etc...") is noted per item.

**Narrowed by the clarification**
- Q9 — **Decided 2026-12-13.** v1.4.1 exposes read-only gate status via CLI, sidecar and SDK. Nexus launches the operator-registered integrator and exchanges NDJSON over stdio. Decisions default to 30 seconds with a 600-second ceiling. Required registrations fail closed. See [GUARD_INTEGRATION](../v1.4.1/GUARD_INTEGRATION_SPEC.md) §§3–4 and §9.
- Q14/D14 — **Decided 2026-12-09:** AC-2 targets are Zed and JetBrains AI Assistant on Linux. (§2)
- Q6 — *Decided.* The API-ledger identity is one `NEXUS_LIB_API_VERSION` constant and `LIB_API_VERSIONS.json`, incremented to v2 for the new exports. SDK API v2 supports Nexus Code 1.4.x and sidecar protocol v1, beginning with Nexus Code 1.4.0. Out-of-range pairing fails closed at `connect()`. (§7)
- Q15 — *Decided.* Deprecated exports remain available for at least two SDK API releases or 90 days, whichever is longer. Major incompatibility requires rollback to the last compatible release, fail-closed pairing, a deprecation notice and advisory, and an authorized corrected release. (§7, §10)
- Q8 — *Mostly deferred [DEC].* CLI expansion to other platforms is out of v1.4.0 (D-SDK-2). Still open in v1.4.0: the protocol must not preclude other platforms, and how a client learns whether an enforcing sandbox exists. (§7)

**New because of the clarification**
- Q17 — **Decided 2026-12-09:** Guard conformance is v1.4.x criterion X-1, not a v1.4.0 gate. (§2.1)
- Q18 — **Decided for v1.4.0 scope:** no Nexus-built desktop or mobile app in this release; future-release scope remains undecided. (§2)

**New from the "SDK as Nexus's own integration layer" direction**
- Q22 — **Decided 2026-12-09:** stable and experimental tiers only; no internal tier. (§16.2)
- Q23 — **CLOSED 2026-12-08 (D-SDK-1):** the protocol is the SDK; clients are built on top of it. (§16.2)
- Q24 — **Decided 2026-12-09:** internal bypass migrations start in v1.4.x, in this order: REPL/`nexus run`, `nexus acp`, GitHub Actions. (§16.1)
- Q25 — **Decided 2026-12-09:** in-process use is allowed only through `SidecarServer` protocol dispatch; direct core/agent access remains a bypass. (§16.2)
- Q26 — GitHub Actions: call the SDK, or is a CLI `--json` call fine if the schema is part of the contract? (§16.2)
- Q27 — Make `stream-json` a projection of the sidecar protocol? (§16.2)
- Q28 — **Decided 2026-12-09:** SDK-first applies starting in v1.4.0; exceptions are recorded. (§16.2)

**New from the first-class / parity-bar direction**
- Q19 — **Decided 2026-12-09:** NF-11 scenarios are approval, denial, sandbox denial, verdict, cancel and resume; no numeric coverage threshold. (§15)
- Q20 — **Decided 2026-12-09:** checkpoint choices auto-cancel; the embedder cannot answer. (§15.3)
- Q21 — **Decided 2026-12-09:** session listing/forking are SDK-12 in v1.4.x. (§15.4)

**New from the decisions of 2026-12-08**
- Q29 — **Decided 2026-12-09:** accept the cut line and exit criteria; no internal migration slice in v1.4.0. (§11.1)

**Unchanged**
- Q1 — `TaskResult` outcome model: real `execution` + `outcome`, or a flattened enum; is `REGRESSION_FREE` success? (§5.3)
- Q2 — session id vs operation id; `resumeSession` signature. (§5.3)
- Q3 — `outputSchema` and images need sidecar protocol additions; accept in 1.4.0 or defer; `string` only or also `TextBlock[]`; what happens when model output does not match the schema.
- Q4 — **Decided 2026-12-09:** expose and forward `sandbox: "none"`, `extraArgs`, `authoritativeVerifier`, `node`, and `sidecarScript`, alongside `env` and `bwrap`/`docker`; these are embedder-controlled child-process options. (§6)
- Q5 — Approval timeout, and whether approval provenance (integrator vs human) is recorded in the receipt or only documented. Related to F-18.
- Q7 — *Shifted [DEC].* Now two names: the protocol's name/version identity, and the client package names (TypeScript, Rust). Which is `@nexus-code-ai/nexus-sdk`? Layout (`cli/` vs nested `sdk/`). (§7)
- Q10 — `streamTurns` buffering limit and what happens when it is exceeded (proposed: cancel the turn, fail closed).
- Q11 — **Decided 2026-12-09:** return verification from `_nexus/verify` and also emit `session_info_update` with matching verification metadata. (§5.4)
- Q12 — Event triggers non-goal wording vs BG-3 "in scope". (§2)
- Q13 — `APPROVAL_DENIED` / `VERIFICATION_FAILED` and error class relationship. (§6)
- Q16 — **Decided 2026-12-09; scope clarified 2026-12-10:** add the experimental SDK chain-verification call `verifyReceiptChain()`, with no arguments, to verify the current sidecar session's flight-recorder log. It does not select an arbitrary workspace/global log. (§9, F-7)

## 13. Reference coding record

Peer SDKs reviewed (read-only, nothing run; no code copied verbatim):
- OpenAI Codex SDK (`@openai/codex-sdk`, npm 0.173): took `runStreamed` event streaming, `resumeThread`, `outputSchema`, `local_image`, `env`/`config`/`configOverrides`, not taken: bundled-binary model (Nexus ships one binary), on-request approvals. Rejected: Python app-server long-lived process, in-process hosting.
- Anthropic Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`, npm 0.3.x): took async-generator `query()`, session CRUD, `/core` bundling entry, `settingSources` isolation. Rejected: bundled native binary (Nexus installs one binary), approvals decided by the SDK or client without the gate.
- OpenCode SDK (`@opencode/sdk`, npm 2.3.2): took `await using`/`Symbol.asyncDispose` cleanup, resource-grouped methods. Not taken: Effect API (no new runtime dependency, NF-1): the in-process host (rejected for Nexus's security model), resource-grouped methods.
- ACP (`@agentclientprotocol/sdk`, agentclientprotocol.com): took `initialize`/session lifecycle/`request_permission` (`allow_once`/`reject_once`), `_` extension prefix, JSON-RPC 2.0 over stdio. Rejected: client-supplied MCP servers, batch requests, `allow_always`.
- HOL Guard (`hol-guard`, PyPI): took local-first receipt model, adapter-per-harness pattern, plugin-kit conversion idea (documented only). Rejected: adding `hol-guard` as a dependency; Guard answering Nexus approvals.

Sources consulted: `developers.openai.com/codex/sdk`, `code.claude.com/docs/en/agent-sdk`, `opencode.ai/sdk`, `agentclientprotocol.com`, `hol.org/guard/docs`, `github.com/hashgraph-online/hol-guard`, `github.com/openai/codex`, `github.com/anthropics/claude-code`, `github.com/openopencode/codecode` (OpenCode), `docs/v1.3.0/PLAN.md` §2, `docs/v1.2.1/GAP_ANALYSIS.md` §2.

## 14. Appendix: existing Nexus SDK surface (v1.3, PF-4)

`cli/src/lib.ts`: `NEXUS_LIB_API_VERSION = 1`; exports `spawnSidecar`, `SidecarClient`, `SidecarClientError`; types `ApprovalDecision`, `ApprovalHandler`, `ApprovalRequest`, `PromptOptions`, `SidecarChild`, `SidecarClientErrorCode`, `SidecarExit`, `SpawnSidecarOptions`, plus protocol/turn types (`ErrorCode`, `SidecarCommand`, `SidecarEvent`, `EngineeringOutcome`, `ExecutionState`, `TurnResult`). `cli/package.json`: `exports["."] = { types, import }`, `main` = `dist/lib.js`, `types` = `dist/types/lib.d.ts`, `private: false`, `publishConfig.access = public`, `prepublishOnly` → `npm run build`, `bin.nexus`/`bin.harness` unchanged. [FIX] The original said `main`/`types` are both `dist/lib.js`; `types` is `dist/types/lib.d.ts`. Ledger: `docs/protocol/LIB_API_VERSIONS.json` (api_version 1). Test: `cli/test/lib_entry.test.ts` (no side effects, closed module graph, ledger parity, package.json shape). Baseline checked against `main` of `github.com/mikeholownych/nexus-code` at review time (package version 1.3.1).

## 15. Quality bar and parity [PAR]

Mike's direction: *"I'm looking to ensure that the SDK is a first-class citizen of Nexus... on par with the cream of the crop."* This section turns that into a checklist against two leading agent SDKs, and lists where Nexus deliberately differs.

**Benchmark sources (read-only, read Dec 8, 2026):**
- OpenAI Codex SDK docs: https://developers.openai.com/codex/sdk ; TypeScript README: https://github.com/openai/codex/blob/main/sdk/typescript/README.md (source: `sdk/typescript/src/events.ts`, `thread.ts`).
- Claude Agent SDK overview: https://code.claude.com/docs/en/agent-sdk/overview ; TypeScript reference: https://code.claude.com/docs/en/agent-sdk/typescript
- Nexus: `docs/PROTOCOL.md`, `cli/src/sidecar_client.ts`, `cli/src/lib.ts`, `docs/EMBEDDING.md`, `CHANGELOG.md` on `main`.

What the sources show (only what the pages say):
- **Codex:** the TypeScript SDK "spawns the CLI and exchanges JSONL events over stdin/stdout". `run()` buffers events; `runStreamed()` returns an async generator of events (`thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.started`, `item.updated`, `item.completed`, `error`). `resumeThread(savedThreadId)` reconstructs a thread. `outputSchema` on `run()`. Turn options carry a `signal`. TypeScript needs Node.js 18 or later; a Python library exists. It says to use the Codex app server for custom clients that handle authentication, conversation history, approvals and streamed events.
- **Claude Agent SDK:** "gives you the same tools, agent loop, and context management that power Claude Code", in Python and TypeScript. Capabilities listed include hooks, subagents, MCP, permissions, sessions ("resume or fork later"), skills and plugins. `query()` returns a `Query` that extends `AsyncGenerator`. `abortController` cancels operations, and `interrupt()` exists on `Query`. `canUseTool` is a permission callback returning a `PermissionResult`. Hook events include `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionDenied`. `outputFormat` takes a JSON schema (structured outputs). Result subtypes include `error_max_turns`, `error_during_execution`, `error_max_budget_usd`, `error_max_structured_output_retries`. Session helpers include `listSessions()`, `getSessionMessages()`, `renameSession()`, `forkSession()`. The overview links a TypeScript and a Python CHANGELOG.md.

### 15.1 Checklist

Status key. **Met:** the current spec or `main` covers it. **Gap:** the bar is higher than what the spec or `main` provides. **Differs:** Nexus deliberately does it differently; this is a differentiator, not a gap. **Open:** depends on an open question.

| # | Bar item | Codex SDK | Claude Agent SDK | Nexus SDK (spec / `main`) | Status |
|---|----------|-----------|------------------|---------------------------|--------|
| 1 | Typed API | TypeScript library | TypeScript and Python | Typed TypeScript over `SidecarClient`; exported types ledgered | **Met** for TS. Python/other languages are a non-goal (v1.4.0). |
| 2 | Streaming events | `runStreamed()` async generator | `query()` returns an `AsyncGenerator` | `streamTurns()` async iterable; semantics defined in §5.3 | **Met** in the spec; **Gap** until SDK-1 exists |
| 3 | Session resume | `resumeThread(id)` | sessions resume or fork; `listSessions()`, `forkSession()` | `resumeSession(sessionId): Promise<void>` resumes the same connected client; operation ID is the session ID (Q2). Listing/forking is deferred to SDK-12 (Q21). | **Met** for resume in the spec; **Gap** until SDK-1 exists. |
| 4 | Cancellation | `signal` in turn options | `abortController`; `interrupt()` | `cancel()`, `AbortSignal`; early exit of `streamTurns` cancels | **Met** (spec) |
| 5 | Structured output | `outputSchema` | `outputFormat` (JSON schema) | `outputSchema` per turn, needs sidecar protocol work (SDK-1a, Q3) | **Gap** until SDK-1a |
| 6 | Error taxonomy | events `turn.failed`, `error` | result subtypes such as `error_max_turns`, `error_during_execution` | `NexusClientError` codes in §6; result `execution`/`outcome` from the sidecar; separate error-reference documentation remains missing (Q13) | **Gap** (error-reference documentation) |
| 7 | Hooks / permission callbacks | app server recommended for clients handling approvals | `canUseTool`; hook events incl. `PreToolUse` | `onApproval` per turn; checkpoint-choice requests are auto-cancelled by `SidecarClient` (Q20); pre-execution point is F-17 (Q9) | **Deliberate limitation** for checkpoint choices; **Planned for v1.4.1** for pre-execution (Q9) |
| 8 | Docs / examples | install + usage examples in docs | quickstart, examples, TypeScript reference | `docs/EMBEDDING.md` and `examples/embed/`; SDK docs unit SDK-3 | **Gap**: no SDK quickstart, no per-integrator examples |
| 9 | Semver / changelog | (not assessed on the pages read) | overview links TypeScript/Python changelogs | `CHANGELOG.md` exists at repo level; ledger `LIB_API_VERSIONS.json`; integrator policy NF-9 (Q6, Q15) | **Gap**: no SDK-specific changelog or compatibility table |
| 10 | Test coverage | (not assessed) | (not assessed) | `make test`, G-3 suite, `lib_entry.test.ts`; NF-11 parity scenarios (Q19) | **Spec defined**: required scenarios are named; implementation evidence is required by SDK-9. No numeric coverage threshold is set. |
| 11 | Packaging | `npm install @openai/codex-sdk` | npm package (page links changelog) | publish guard; D13 default no publish; three names in play (Q7) | **Gap**: not installable by integrators until D13 and Q7 are decided |

Cells marked "not assessed" mean I did not find or check that item; they are not claims that the peer lacks it.

### 15.2 Where Nexus deliberately differs (differentiators)

- **Fail-closed by default** (principle 9): a missing, slow or broken approval handler denies; an unsupported protocol version refuses to connect; an early exit from a stream cancels the turn. The peers' docs I read describe approvals and permissions but do not state a fail-closed default.
- **Nexus-authoritative verification and merge:** results carry Nexus's own `execution` and `outcome`; the SDK copies them and cannot raise a verdict. Neither benchmark page I read describes independent verification of the change.
- **One gate, tighten only:** an integrator (including Guard) can deny or escalate but never approve a refused action, and never send allow-always.
- **Out-of-process only:** the SDK spawns the sidecar, as Codex's TypeScript SDK also does, so an embedder cannot skip start-up checks.
- **Receipts and audit hash chain** as evidence (GV-2/GV-3).
- **No new runtime dependency.**

### 15.3 First-class parity: CLI/TUI and SDK on one core

Evidence from `main`: `docs/PROTOCOL.md` says "The Nexus terminal UI is one such client" of the sidecar protocol. So the SDK and the TUI already share the sidecar process and protocol; the SDK is another client of the same core. The parity test (NF-11) makes this a checked property instead of a claim.

Known places where the SDK client is currently **not** on par with the TUI (from `cli/src/sidecar_client.ts` and `docs/PROTOCOL.md`):
- **Checkpoint choices:** when the sidecar sends `checkpoint.choice.request`, `SidecarClient` cancels the turn ("No choice is granted on the embedder's behalf") rather than letting the embedder answer. The TUI lets the operator choose. Q20 records this as the intended fail-closed behavior for embedders; checkpoint choices remain a deliberate capability difference between the SDK and TUI. The `TurnEvent` union includes the event, but an embedder cannot answer it.
> [DEC] Q20 (2026-12-09): checkpoint choices auto-cancel; an embedder cannot answer `checkpoint.choice.request`.
- **Other protocol commands** (for example `slash`, `answer`, provider or model changes): not exposed by the SDK client. Whether any of them should be exposed is a separate decision; the SidecarClient surface table below lists each one with a reason.

#### SidecarClient surface

This table inventories `SidecarClient`. NexusClient surface rows follow in SDK-1. A command is exposed only when `cli/src/sidecar_client.ts` sends it. Every schema event is observable because that client emits `event` for each parsed message. A row marked not-exposed records the current client; it does not add the command.

| Message | Kind | Surface | Reason |
|---|---|---|---|
| `approve` | command | exposed | SidecarClient sends this command with `always: false`. |
| `cancel` | command | exposed | SidecarClient sends this command. |
| `attachment.store` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `child.steer` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `child.subscribe` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `child.unsubscribe` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `deny` | command | exposed | SidecarClient sends this command. |
| `initialize` | command | exposed | SidecarClient sends this command. |
| `prompt.submit` | command | exposed | SidecarClient sends this command. |
| `receipt` | command | exposed | SidecarClient sends this command. |
| `gate.status` | command | exposed | SidecarClient sends this read-only request through gateStatus. |
| `receipt.verify` | command | exposed | SidecarClient sends this experimental command through protocol dispatch; NexusClient.verifyReceiptChain requires experimental: true at connect(). |
| `shutdown` | command | exposed | SidecarClient sends this command. |
| `session.resume` | command | exposed | SidecarClient sends this experimental command through protocol dispatch; NexusClient.resumeSession requires experimental: true at connect(). |
| `answer` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `checkpoint.choice` | command | not-exposed | SidecarClient does not send it. A `checkpoint.choice.request` cancels the turn. An embedder cannot answer (Q20, decided 2026-12-09). |
| `model.select` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `models.list` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `provider.cancel` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `provider.connect` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `provider.disconnect` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `provider.local-cancel` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `slash` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `steer` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `tool.detail` | command | not-exposed | SidecarClient does not send this command. Adding it is a separate decision. |
| `activity` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `attachment.stored` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `child.detail` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `child.snapshot` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `child.status` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `approval.request` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `assistant.delta` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `checkpoint.choice.request` | event | observable | SidecarClient emits this event and cancels the turn. An embedder cannot answer it (Q20, decided 2026-12-09). |
| `error` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `file.diff` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `hello` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `history` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `initialized` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `model.result` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `models.catalog` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `notice` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `provider.auth` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `provider.result` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `receipt` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `gate.status.result` | event | observable | SidecarClient emits the gate status on `event`. |
| `receipt.verify.result` | event | observable | SidecarClient emits every parsed schema event on `event`, including this protocol-only verification result. |
| `session.resumed` | event | observable | SidecarClient emits every parsed schema event on `event`, including this acknowledgement. |
| `session.state` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `slash.result` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `steer.ack` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `stream.stall` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `tool.detail` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `tool.end` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `tool.start` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |
| `turn.result` | event | observable | SidecarClient emits every parsed schema event on `event`, including this one. |

### 15.4 Gaps to close to be "on par" (ranked)

1. **Not installable by integrators** (row 11): D13 default is no publish, and the package name is unsettled (Q7). Without a package, the SDK cannot be first-class for third parties.
2. **Structured output not wired** (row 5, SDK-1a, Q3).
3. **No SDK-specific changelog or compatibility table** (row 9, NF-9, Q6/Q15).
4. **No SDK quickstart or per-integrator examples** (row 8; Guard, IDE, desktop).
5. **Checkpoint-choice parity** (row 7, Q20): intentionally unavailable to embedders; requests auto-cancel.
6. **Error taxonomy incomplete** (row 6, Q13): undefined `APPROVAL_DENIED` / `VERIFICATION_FAILED`, no error-reference page.
7. **Session listing/forking deferred** (row 3): SDK-12 in v1.4.x (Q21); it is outside this release.
8. **Parity scenario coverage** (row 10, Q19): the scenario set is specified; there is no numeric code-coverage threshold.
> [DEC] Q19 (2026-12-09): NF-11 parity scenarios are approval, denial, sandbox denial, verdict, cancel, and resume. No numeric code-coverage threshold is set.
> [DEC] Q21 (2026-12-09): session listing and forking are SDK-12 in v1.4.x; they are not v1.4.0 protocol methods.

## 16. Internal consumers: inventory and migration [CORE]

Read-only inventory of `main` of `github.com/mikeholownych/nexus-code` (Dec 8, 2026). "How it talks to the core today" is what the imports and code show. Where I could not tell, it says so.

**Key facts**
- The core (`ApplicationCore`, `cli/src/core/app.ts`) can be reached two ways: **in-process** (a Node surface imports it) or **through the sidecar** (`cli/src/sidecar.ts`, class `SidecarServer`, which "drives one ApplicationCore from protocol commands"), spoken over the sidecar protocol.
- The TypeScript SDK entry point (`cli/src/lib.ts`, `SidecarClient`) is imported by **no** file under `cli/src/` except itself. It is used by the example `examples/embed/embed.mjs`. So today the SDK is an external-facing add-on, exactly the "afterthought" Mike describes.
- The Rust TUI is a sidecar-protocol client: `core/src/bin/nexus_tui/sidecar.rs` "owns the sidecar child process", and `nexus` launches it with `--sidecar <sidecar.js>` (`cli/src/index.ts`, `spawnTui`). Its protocol types are tied to the TypeScript ones by `cli/test/protocol_parity.test.ts`.

### 16.1 Inventory and migration table

"Bypasses contract" = reaches the core in-process, or through a CLI command's JSON output, without going through the sidecar protocol or the SDK. Effort is "?" unless evident from the code; migration order is recorded in Q24 below.

| # | Component (repo path) | How it talks to the core today | Bypasses contract? | Target (via SDK/contract) | Effort | Order |
|---|-----------------------|-------------------------------|--------------------|---------------------------|--------|-------|
| 1 | Rust TUI (`core/src/bin/nexus_tui/sidecar.rs`, `protocol.rs`) | Spawns the sidecar; speaks sidecar protocol (Rust client) | No: uses the contract (not the TS SDK) | Keep; the Rust client is a client of the SDK protocol [DEC] | ? | ? |
| 2 | Node REPL / `nexus run` (`cli/src/repl.ts`, `cli/src/index.ts`) | Imports `createAdmittedApplicationCore` in-process | **Yes** | Same behaviour through the contract (protocol). Direct core access remains a bypass (Q25) | ? | ? |
| 3 | ACP server `nexus acp` (`cli/src/acp_stdio.ts`) | Creates `SidecarServer` with `new ApplicationCore(config)` in-process; translates ACP to sidecar events | **No** when all core operations pass through `SidecarServer` protocol dispatch (Q25) | Keep protocol dispatch; direct core/agent calls remain prohibited bypasses | ? | ? |
| 4 | GitHub Action, run (`action/action.yml`) | Runs `nexus run -y -w … --json` and reads the JSON result and exit code. **Also:** `-y/--yes` is "Run non-interactively without approval prompts (forces auto mode)" (`cli/src/index.ts`), so this action runs with approvals forced to auto.| **Yes**: CLI JSON output, not the SDK | Use the SDK (Q26: Node-based action vs shell calling `nexus`) | ? | ? |
| 5 | GitHub Action, verify (`action/verify/action.yml`) | Runs `nexus verify --worktree=… --base=… --head=… --json --receipt=…` | **Yes**: CLI JSON output | Verification through the SDK/contract (for example the same query as the gate-status requirement F-16, or `_nexus/verify`) | ? | ? |
| 6 | `nexus run --output stream-json` (`cli/src/stream_json.ts`) | In-process `AgentObserver`; own NDJSON format with `schemaVersion` | **Yes**: a second event format beside the sidecar protocol | One event contract; stream-json becomes a projection of it, or is documented as separate (Q27) | ? | ? |
| 7 | Batch (`cli/src/batch.ts`, `batch_plan_execution.ts`) and team (`cli/src/team.ts`) | Use `core/operation_runner*.js` and `AutonomousAgent` in-process | **Yes** | Drive durable operations through the contract (Q24, Q25) | ? | ? |
| 8 | Background runner / jobs (`cli/src/background_cli.ts`, `core/job_runner.ts`, `core/job_worker.ts`) | Runner starts a worker process ("this same program"); worker uses `AutonomousAgent` | **Yes** (worker in-process agent) | Worker drives turns through the contract (Q24, Q25); unattended rules stay stricter | ? | ? |
| 9 | Schedules and triggers (`cli/src/schedule_cli.ts`, `triggers_cli.ts`, `core/scheduler.ts`, `core/trigger_firer.ts`) | Edit/read schedule and trust files; runner fires jobs | Indirect (through the runner) | Inherit whatever the runner does; no separate change expected | ? | ? |
| 10 | MCP server `serve-mcp` (`cli/src/mcp.ts`, tool `nexus_verify`) | Shared execution spine and `VerifyService.verifyWithGate` | No | Verification and read-only gate status through the contract (F-16, N11) | v1.4.1 | `mcp_verify.test.ts` |
| 11 | Unix-socket attach (`cli/src/session_socket.ts`, `examples/attach/attach.mjs`) | Attaches extra clients to a running sidecar; token; one controller, observers watch only | No: uses the contract | Keep; a candidate for multi-client desktop/IDE use | ? | ? |
| 12 | Embedding example (`examples/embed/embed.mjs`) | Uses `spawnSidecar` from the library entry point | No | Reference for the others | - | - |
| 13 | Audit export (`cli/src/audit_cli.ts`) | Reads records from the stores; not traced further | Not determined | Decide whether receipts are read through the SDK | ? | ? |

Summary: of the surfaces I traced, the ones that **use the contract** are the Rust TUI, ACP when it routes operations through `SidecarServer`, the unix-socket attach and the embedding example. The ones that **bypass it** are the Node REPL/`nexus run`, the two GitHub Actions, stream-json, batch, team, the background runner and MCP. Q24 sets the migration order for the REPL/`nexus run`, ACP and GitHub Actions; effort and the order of remaining rows are not estimated here.

### 16.2 Stability tiers
> [DEC] Q22 (2026-12-09): the only stability tiers are stable and experimental; there is no internal tier or private protocol path.

> **[DEC] Q23 — CLOSED 2026-12-08.** Mike: *"the protocol as the SDK, with the clients built on top of it."* The versioned protocol is the SDK; the TypeScript library, the Rust TUI client and later language clients are clients built on it. Consequence: a surface "uses the SDK" when it uses the protocol, whatever language its client is written in. The earlier text of this question is kept in §12 as history.
> [DEC] Q24 (2026-12-09): existing internal bypass migrations start in v1.4.x; the planned order is REPL/`nexus run`, then `nexus acp`, then GitHub Actions.

> [DEC] Q25 (2026-12-09): in-process protocol handling is allowed when the Nexus surface goes through `SidecarServer` protocol dispatch. Direct `ApplicationCore`/agent access is still a bypass. This applies to Nexus surfaces and does not authorize in-process embedding by external SDK consumers.

> OPEN QUESTION (Q26, hinged on D-SDK-1 [DEC]): the GitHub Actions are shell scripts calling the `nexus` CLI and reading `--json`. With the protocol as the SDK, is a CLI call acceptable as "using the SDK" if the `--json`/`--output stream-json` result schema is part of the protocol contract, or should the actions use a protocol client? Separately, the run action passes `-y` (forces auto mode); whether that is intended is not decided here.

> OPEN QUESTION (Q27, hinged on D-SDK-1 [DEC]): `nexus run --output stream-json` is a second event format with its own `schemaVersion`. If the protocol is the SDK, a second event format is a second contract. Should stream-json become a documented projection of the protocol (one schema, generated or checked against it), stay separate with its own compatibility rules, or be deprecated? Not decided.
> [DEC] Q28 (2026-12-09): the SDK-first rule starts in v1.4.0; exceptions must be recorded.
