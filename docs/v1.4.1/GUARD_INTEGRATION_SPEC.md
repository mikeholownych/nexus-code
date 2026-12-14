# Integrator decision point and gate status (SDK-8): v1.4.1 spec

**Status** — v1.4.1 implementation specification. Owner decisions recorded 2026-12-13.<br>
**Owner:** platform track (security-boundary lane: approvals, authority, hooks, wire protocols)<br>
**Related:** [`../v1.4.0/SDK.md`](../v1.4.0/SDK.md) §8, §9 (F-16 to F-18), §12 (Q9), §16 (row 10); [`../HOOKS.md`](../HOOKS.md); [`WORKTREE_HARDENING_SPEC.md`](WORKTREE_HARDENING_SPEC.md); [`PLAN.md`](PLAN.md)

**Evidence base.** Every line reference below was checked on `release/v1.4.1` at `5986c1e2` (2026-12-13). The code under `cli/src` and `core/src` there is identical to the `v1.4.0` tag (`83c62d7a`). Statements marked *probe* were observed by running the source build in a throwaway `HOME`. Everything else comes from reading the code.

**How to read this.** `[DEC]` marks an owner decision. Section 9 records GI-Q1 through GI-Q6. Other proposals describe the implementation to verify.

## 1. Purpose and scope

v1.4.0 settled the principles and kept every SDK-8 surface out of the release (E-11):

- Nexus is the sole authority on verification, approvals and merge.
- An integrator may deny or escalate, and never approve.
- Integrator identity grants nothing.
- Gate status is read-only.

v1.4.1 ships SDK-8 complete. It contains:

- **F-17, the pre-execution decision point.** An operator-registered integrator sees every tool call, in every session type, before the call runs (N1 to N6).
- **F-16, gate status.** A read-only query, as a CLI command and as an SDK method (N7).
- **F-18, provenance.** The integrator's identity is recorded and grants nothing.
- **Conformance fixtures and published schemas** (N8), with a doctor check (N10).
- **serve-mcp.** Coverage by the integrator, and SDK migration row 10 (N11).
- **Observe-only event streaming** to the integrator (N12).

[DEC 2026-12-09/10] The integration is SDK-native. Its first consumer is a HOL Guard harness adapter for Nexus Code. Guard uses operator hooks (`~/.config/nexus/hooks.json`) only as an install-time fallback, for Nexus 1.3.1 to 1.4.0. They are never a runtime backup, and never a second path for some session types. serve-mcp coverage and event streaming are in v1.4.1.

**Out of scope for v1.4.1:**

- Prompt screening. Nexus has no prompt decision point.
- Approving anything on Nexus's behalf.
- Platforms other than Linux. WSL counts as Linux. macOS is `best-effort` (officially planned), and Windows is `planned`. A later v1.4.x release formalizes both.

## 2. Findings on v1.4.0 that shape the design

| # | Finding | Evidence | Consequence |
| --- | --- | --- | --- |
| G1 | Tool calls go through exactly two `ExecutionSpine` constructions. The agent's spine covers the CLI, REPL, TUI, `nexus run`, sidecar, ACP and SDK sessions, subagents, operation units and `!cmd`, according to `docs/HOOKS.md` "Consequences". serve-mcp builds its own spine. | `cli/src/agent.ts` L585 and L723 (`setHook("contextAdmission", …)`); `cli/src/mcp.ts` L1130–1136; `git grep "new ExecutionSpine("` finds no other site | Wire the integrator in one factory that both spines use, so the two cannot drift (§4.3). |
| G2 | **serve-mcp runs the operator's `pre-tool` hooks.** `docs/HOOKS.md` says it does not, at L253 ("`nexus serve-mcp` does not run hooks") and L328. | `cli/src/mcp.ts` L1114–1136 builds a `HookRegistry` and passes `preToolAdmission` as the spine's `contextAdmission`. *Probe:* with a deny-all operator `pre-tool` hook, a `tools/call` of `read_file` through `serve-mcp` ran the hook and returned the hook's denial; without the hook file, the call reached the tool. | Correct `docs/HOOKS.md` and add a regression test (D1 in `PLAN.md`). Guard's hook fallback does cover serve-mcp. N11 is still required so that the integrator path covers it too. |
| G3 | **Plugin middleware can rewrite a call's arguments after the `pre-tool` stage.** Stage 5 re-runs authority, confinement and egress on rewritten arguments, but not `contextAdmission`. A `pre-tool` hook, and any integrator placed at the same point, can therefore review arguments that differ from the ones that run. | `cli/src/core/spine.ts` L645–690 (`rewrittenReq` rechecks three hooks); `cli/src/plugins.ts` L539–554 (`preToolExecution` middleware) | Re-run the full Stage 2 decision on rewritten arguments (N3a). This also closes the same gap for hooks. |
| G4 | F-17 contradicts Q9(c). F-17 says that when no answer comes, Nexus's own gates decide, which fails open with respect to the integrator. Q9(c) says "fail closed either way". Hooks fail closed today, so a weaker SDK path would be a regression. | `docs/v1.4.0/SDK.md` L376, L619 | A `required` registration fails closed. An optional one keeps F-17's wording (N2). |
| G5 | Facts a tool normalization map needs. There are 36 built-in model tools. `run_tests` takes `{ filter?: string }`, so the command it runs is auto-detected and is not in its input. MCP tools are named `mcp__<server>__<tool>`. | `cli/src/core/capability_definitions/*.ts` (`modelToolName`); `proc.ts` `run_tests`; `cli/src/mcp.ts` L854 | The `tool_name` and `tool_input` schemas in N5 publish these. |
| G6 | Sidecar `capabilities` are command types announced in `hello` and `initialized`. | `cli/src/protocol.ts` L29–35 (`SIDECAR_CAPABILITIES`) | Gate status is a new command type (`gate.status`). Support for the decision point is detected through `nexus integrators list --json` (N10), because it is not a sidecar command. |

## 3. Answers to Q9 (a)–(d)

| Q9 | Answer | Status |
| --- | --- | --- |
| (a) Command, SDK method, or both | Gate status: both, `nexus worktree gate-status --json` and `NexusClient.gateStatus()`. Decision point: neither; it is a registration, which Nexus calls (N1). | [PROPOSED] |
| (b) How the decision point reaches the integrator | Nexus starts the program named in an operator-owned registration file and speaks NDJSON to it over stdio (N1, N5). Every session type consults it (N1, N4, N11). | [DEC 2026-12-09] SDK-native, every session. [PROPOSED] wire details. |
| (c) Timeout, and what an unanswered check means | There is a per-decision deadline with an upper bound (N6). For a `required` integrator, no answer, a late answer, a crash or a malformed answer is a deny. For an optional one, Nexus decides alone (N2). | [PROPOSED]; resolves G4 |
| (d) v1.4.0 or later | v1.4.1, as unit SDK-8. | [DEC 2026-12-13] all SDK-8 items in v1.4.1 |

When this spec is accepted, mark Q9 decided in `docs/v1.4.0/SDK.md` §12, with a pointer here. Move rows 10, 29, 30, 31 and 52 of §11.1 to "v1.4.1".

## 4. Requirements

### 4.1 Registration (N1)

The operator registers an integrator in `~/.config/nexus/integrators.json` (GI-Q1: the file name). A project file cannot register one. No CLI flag, environment variable, sidecar command or SDK option can add, remove, disable or make optional a registered integrator. Only editing the operator file changes it. This follows the v1.4.0 trust model: no protocol message may widen authority, and removing a required check widens it.

```json
{
  "version": 1,
  "integrators": [
    {
      "name": "example-guard",
      "command": ["example-guard", "nexus-integrator"],
      "required": true,
      "decision_deadline_ms": 30000,
      "events": true
    }
  ]
}
```

- **Loading and safety.** The file gets the same treatment as the operator's `hooks.json`, by reusing `loadHooksFile`'s checks (`cli/src/core/hooks.ts` L278): regular file, owned by the user, not writable by group or others, size-capped. The command is resolved by `trustedProgram` (L21): an absolute path, or a bare name looked up in the trusted system directories plus the operator's additional directories. A file that exists but is invalid denies **every** tool call, with `INTEGRATOR_CONFIG_INVALID`, as an invalid `hooks.json` does with `HOOKS_CONFIG_INVALID`. A missing file means that no integrator is registered.
- **Cardinality.** At most one integrator in schema version 1. [PROPOSED] One integrator avoids having to define how two answers combine. A later schema version can add more, with first-deny-wins.
- **Reload.** The file is re-read when its identity on disk changes (device, inode, size, mtime, mode, owner), as `hooks.json` is (`hooks.ts` L846). A change takes effect on the next tool call.

### 4.2 Required mode (N2)

| Integrator outcome | `required: true` | `required: false` |
| --- | --- | --- |
| `none` | The call goes on to Nexus's own gates. | The call goes on to Nexus's own gates. |
| `deny` | Denied: `INTEGRATOR_DENIED`, with the integrator's reason quoted as data. | Same. |
| `escalate` | Nexus's operator prompt. If no operator can be asked (serve-mcp, headless, a job, or auto mode without a prompt), denied with `INTEGRATOR_ESCALATION_NO_OPERATOR`. | Same. |
| No process, spawn failure, or handshake failure | Denied: `INTEGRATOR_UNAVAILABLE`. | Logged once per process; Nexus decides alone. |
| Deadline passes (N6) | Denied: `INTEGRATOR_TIMEOUT`. | Logged; Nexus decides alone. |
| Crash while deciding | Denied: `INTEGRATOR_UNAVAILABLE`. | Logged; Nexus decides alone. |
| Malformed answer, including an `allow` or any unknown value | Denied: `INTEGRATOR_MALFORMED`. | Logged; Nexus decides alone. |

An integrator answer never turns a Nexus refusal into an allow. If a later stage refuses a call (authority, confinement, egress, approval, managed policy), the call stays refused.

### 4.3 Position in the execution path (N3, N3a)

- **N3.** The decision runs in Stage 2 (`contextAdmission`, `spine.ts` L442–486), after the command hooks of the same stage. One factory, `createContextAdmission({ hooks, integrator })` (new, `cli/src/core/context_admission.ts`), builds the stage for both spines (G1). `agent.ts` and `mcp.ts` stop wiring `HookRegistry.preToolAdmission` directly. A hook denial stops the stage, and the integrator then receives the refusal as an N12 event, not a decision request.
- **N3a.** When plugin middleware rewrites arguments (G3), Stage 5 re-runs the composed Stage 2 (hooks, then the integrator) on the rewritten request before it re-runs authority, confinement and egress. A denial there carries `MIDDLEWARE_REWRITE_DENIED` plus the underlying reason. The integrator's decision request carries `rewrite: true` and the call id of the original request.

### 4.4 Scope (N4)

Every tool call that reaches either spine is in scope: the 36 built-in tools and every `mcp__<server>__<tool>`, in every session type listed in G1, plus serve-mcp. A tool name Nexus does not know still produces a decision request (`known_tool: false`); the integrator does not have to know the tool to deny it.

Out of scope: slash commands an operator types (`/worktree merge`, `/hooks …`), because a person issues them, not the model. Also out of scope: lifecycle hook events (`session-start`, `pre-verify` and the others), which `hooks.json` keeps covering.

### 4.5 Wire contract (N5)

The transport is NDJSON over the integrator's stdin and stdout. Each line is one JSON object of at most 1 MiB. Its stderr is captured, capped at 64 KiB per process, and redacted. Nexus starts the integrator lazily, on the first in-scope call or event of a process, and keeps it for that process's lifetime. After a crash, the next call starts it again, at most 3 times per 60 seconds (GI-Q4). Beyond that, the integrator counts as unavailable until the window passes.

**Handshake.**

```json
{"type":"hello","schema_version":1,"nexus_version":"1.4.1","platform":"linux","session_kind":"agent"}
{"type":"hello","schema_version":1,"name":"example-guard","version":"0.0.0","accepts":["decide","event"]}
```

The integrator must answer within the decision deadline. A `schema_version` it does not speak, or an answer without `decide` in `accepts`, means "unavailable" (N2).

**Decision request.**

```json
{
  "type": "decide",
  "schema_version": 1,
  "nexus_version": "1.4.1",
  "session_id": "s-…",
  "operation_id": "op-…",
  "call_id": "c-…",
  "rewrite": false,
  "cwd": "/abs/workspace",
  "permission_mode": "review",
  "session_kind": "agent",
  "tool_name": "run_command",
  "known_tool": true,
  "effect": "exec",
  "tool_input": { "command": "nexus worktree merge --no-verify-receipt --reason x" },
  "worktree": { "branch": "feature/x", "head": "0123abcd…" },
  "deadline_ms": 30000
}
```

- `session_id` is stable for the session. `call_id` is unique per attempt, so an integrator can bind an approval to the session, command and policy without the attempt (Guard's approval invariant needs this).
- `session_kind` is one of `agent`, `subagent`, `operation_unit`, `sidecar`, `acp`, `serve_mcp`, `bang_command`.
- `tool_input` passes through the same secret redaction as the post-tool hook payload (`InformationFlowBoundary.redactForTelemetry`). It carries secret references, never secret values (GI-Q2).
- `worktree` is present only when `cwd` is inside a Nexus-managed worktree.

**Decision answer.**

```json
{"type":"decision","call_id":"c-…","decision":"none","reason":""}
```

- `decision` is one of `none`, `deny` or `escalate`.
- `reason` is at most 500 characters. Nexus quotes it to the model as data from another program, exactly as it quotes a hook's reason (`hooks.ts` L1143–1146, `said`).
- An answer whose `call_id` matches no pending request is malformed for every pending request.

**Annotation (N9).** An integrator may attach its own receipt to a call it was asked about:

```json
{"type":"annotation","call_id":"c-…","id":"guard-receipt:1","sha256":"<64 lowercase hex>"}
```

- `id` matches `[A-Za-z0-9_.:-]{1,128}`. The message has no other field: it carries a reference and a hash, never the content.
- Nexus keeps it on the call's receipt as `integratorAnnotations`, with the integrator's registered name as `source` and `untrusted: true`. At most 16 per call.
- No gate, verdict or approval reads the field, and an annotation cannot change a decision.
- An annotation counts only when it names a `call_id` this process issued to this integrator and arrives before that call's receipt closes. A malformed, unknown, late or surplus annotation is dropped. It does not end the session and does not count as a malformed decision.

**Event (N12).** `{"type":"event","schema_version":1,"session_id":"…","event":{…}}` carries no answer. Its payload kinds are listed in §4.9.

### 4.6 Deadline (N6)

`decision_deadline_ms` defaults to 30000 and may be set from 1000 to 600000 [DEC 2026-12-13] (GI-Q3). That is long enough for a person to answer in the integrator's own approval UI, without the 60-second limit hooks have. The deadline covers one decision. It is separate from the hooks' 120-second budget per call. While the integrator decides, the session shows `waiting for <name>`, so the wait is visible and Ctrl-C cancels the call.

### 4.7 Gate status (N7, F-16)

- **CLI:** `nexus worktree gate-status [<branch>] [--json]`. It is read-only, and is accepted in `--read-only` mode.
- **SDK:** `NexusClient.gateStatus({ cwd, branch? })`, over a new sidecar command `gate.status`, added to `SIDECAR_CAPABILITIES`.
- **Result:**

  ```json
  {
    "schema_version": 1,
    "valid": false,
    "reason": "stale_head",
    "branch": "feature/x",
    "head": "…",
    "tree": "…",
    "checked_at": "…"
  }
  ```

  `reason` is one of `match`, `absent`, `stale_head`, `wrong_tree`, `signature_invalid`, `key_unavailable`, `registry_unreadable` or `not_a_worktree`.
- **Single source of truth.** `valid` is true only when `hasVerification` (`cli/src/worktrunk/verification.ts` L327) would let `worktree merge` go ahead. A test asserts that the two agree on every fixture. Gate status uses `readReceiptKey` and never calls `ensureReceiptKey`, so it creates no key and writes nothing.
- **Fixtures:** match, absent, stale head, wrong tree, a tampered MAC, a missing key and a corrupt registry. Every case except the first returns `valid: false`.

### 4.8 Provenance (F-18), conformance (N8) and doctor (N10)

- **F-18.** Each spine receipt records `integrator: { name, version, required, decision, latency_ms }`, or `integrator: null`. The same request gets the same Nexus gate result whichever integrator is registered. The conformance suite runs one request under two integrator names and checks this.
- **N8, the conformance suite** (`cli/test/integrator_conformance.test.ts`, built on a fixture integrator in `cli/test/fixtures/integrator/`). It covers:
  - deny, escalate with an operator, escalate without an operator, an `allow` answer (malformed), timeout, crash mid-decision, garbage output, a wrong `call_id`, a handshake mismatch, and the restart limit;
  - each of those in required and optional mode;
  - a Nexus refusal that the integrator answers with `none` (it must stay refused);
  - a middleware rewrite (N3a);
  - one case per `session_kind`.
- **Published schemas** (`docs/protocol/`):
  - `integrators-v1.schema.json` (the registration file) and `integrator-v1.schema.json` (the wire contract), with new ledgers `INTEGRATORS_VERSIONS.json` and `INTEGRATOR_VERSIONS.json`;
  - a new `VERSIONS.json` entry for the `gate.status` command;
  - a new `LIB_API_VERSIONS.json` entry for `gateStatus`.

  These schemas and wire fixtures are what an integrator builds its test vectors from.
- **N10, doctor.** `nexus integrators list --json` reports the parsed registration and whether its command resolves, and changes nothing. `nexus doctor` checks:
  - the registration file is valid;
  - the command resolves;
  - the handshake succeeds;
  - the warning: an integrator is registered **and** the operator's `hooks.json` has a `pre-tool` entry whose command resolves to the same program. The warning names both files, because every call would be checked twice.

### 4.9 serve-mcp (N11) and event streaming (N12)

- **N11.** serve-mcp consults the integrator through the shared Stage 2 factory, with `session_kind: "serve_mcp"`. Because serve-mcp has no operator, `escalate` is a deny there.

  SDK migration row 10 also lands in v1.4.1. `nexus_verify` gets its verdict and its gate information through the same `VerifyService` contract and the same gate-status code that `gate.status` uses, rather than through its own in-process path. `sdk_bypass_inventory.json` component 10 changes from `bypass` to `contract`, and the SDK-11 bypass check keeps it there.
- **N12, event streaming.** When `events` is true, Nexus streams the following observe-only events over the same process:
  - `tool.detail` and `turn.result`;
  - every spine receipt (status, denial reason, output capped at 4 KiB and redacted as for post-tool hooks);
  - calls refused before or during Stage 2 (schema failures, hook denials).

  Streaming never blocks or delays a call. Events go through a bounded queue (1024 events [DEC 2026-12-13]); when the queue is full, the oldest are dropped. The turn receipt counts dropped events in `integrator_events_dropped`, so a gap is visible rather than silent. Decision requests never wait behind queued events: they are written first.

## 5. Threat statement (security-boundary lane)

- **What an attacker controls:**
  - the model's tool calls and their arguments;
  - repository content;
  - a plugin's middleware rewrites (G3);
  - the timing and content of whatever a compromised or slow integrator writes to stdout.
- **What this permits:** an operator-registered program can refuse a call, or route it to the operator's own prompt.
- **What this forbids:**
  - an integrator approving anything;
  - a session, an SDK client, a project file or a CLI flag removing or weakening a registered integrator;
  - a rewritten call skipping review (N3a);
  - a slow integrator stalling Nexus beyond the deadline it was given.
- **How it fails:** closed, for a required integrator; open with respect to the integrator, for an optional one (Nexus's own gates still apply); closed for every call, when the registration file is invalid.
- **Residual risk:** a process that runs outside the sandbox with the user's rights can rewrite `integrators.json`, as it can `hooks.json`. The sandbox already refuses to bind `.config/nexus` (`cli/src/sandbox.ts` `HOME_DENIED`). Run the agent sandboxed, or keep approvals on.

## 6. Compatibility

- The change is additive to sidecar protocol v1: one new command (`gate.status`) and receipt fields (`integrator`, `integrator_events_dropped`). No existing message changes meaning.
- Hooks are unchanged, except for N3a, where a hook now also sees rewritten arguments. That is a behaviour change for any plugin that rewrites arguments; record it in `CHANGELOG.md`.
- Without `integrators.json`, behaviour is identical to v1.4.0.

## 7. Acceptance (v1.4.1)

- [ ] The N8 suite passes under `test-matrix (22)`, `test-matrix (24)` and `linux-x86_64`.
- [ ] The schemas and ledgers listed in §4.8 are generated and committed, and their generators run with `--check` in CI.
- [ ] The G2 correction is in `docs/HOOKS.md`, and the serve-mcp hook regression test passes.
- [ ] `docs/SDK.md` (user guide) and `docs/v1.4.0/SDK.md` §12 are updated, with Q9 marked decided.
- [ ] An installed check on Linux: the released build, with a fixture integrator registered as required, denies a `run_command` when the integrator is killed. Repeat on WSL2. Record exact versions and dates on the release PR.

## 8. Consumers

HOL Guard's planned `nexus-code` harness adapter is the first consumer. Guard detects SDK-8 by running `nexus integrators list --json`. It installs one Guard path per installation: this registration on v1.4.1 and later, and operator hooks on 1.3.1 to 1.4.0. Guard-side acceptance of an adapter of this kind is decided on the Guard PR. Nothing in Nexus depends on that outcome.

## 9. Owner decisions [DEC 2026-12-13]

- **GI-Q1** Use `~/.config/nexus/integrators.json`.
- **GI-Q2** Redact secrets in `tool_input` per §4.5. Rules cannot rely on matching raw secrets.
- **GI-Q3** Default to 30 seconds with a maximum of 600 seconds.
- **GI-Q4** Limit restarts to three per 60 seconds and queue up to 1024 events.
- **GI-Q5** Migrate row 10 through the in-process VerifyService contract and shared gate status per §4.9. No sidecar client is required.
- **GI-Q6** Keep optional registrations. Explicit denials still apply in optional mode per §4.2.
