# Integrating a security layer with Nexus

This guide is for the author of a security layer (HOL Guard is the reference case) that wants to protect Nexus sessions and read their state. It covers Nexus Code 1.4.1 and later; the last section covers 1.3.1 to 1.4.0. The specification is [`v1.4.1/GUARD_INTEGRATION_SPEC.md`](v1.4.1/GUARD_INTEGRATION_SPEC.md). This page is the practical route through it.

## The rule that shapes everything

Nexus is the only authority on verification, approvals and merge. An integrator can make Nexus **stricter**. It can never make Nexus more permissive.

| An integrator can | An integrator cannot |
|---|---|
| refuse a tool call (`deny`) | approve a call; an `allow` answer is a malformed answer |
| send a call to the operator's own approval prompt (`escalate`) | skip any Nexus gate, sandbox or approval |
| read gate status and receive events | change a verdict, a receipt or the merge decision |
| attach its own receipt to a call as an untrusted annotation | be turned off by a flag, an env var, an SDK option or a project file |

Answering `none` means "no objection": the call then meets every Nexus gate exactly as it would without you.

## 1. Drive a session through the SDK

`NexusClient` starts a sidecar and speaks protocol v1 to it. See [`SDK.md`](SDK.md) for versions and [`examples/sdk/sdk.mjs`](../examples/sdk/sdk.mjs) for a runnable end-to-end task. The pieces an adapter needs:

```js
const client = new NexusClient({ workspace, mode: "review", authoritativeVerifier: "node --test" });
await client.connect();
const result = await client.runTask(prompt, { onApproval: request => decideInYourOwnPolicy(request) });
```

`onApproval` is where your layer answers *Nexus's* approval questions for a client you control. It is separate from the integrator registration below, which protects sessions you do not drive (the terminal agent, sub-agents, `serve-mcp`).

## 2. Read the verification gate

Nexus will not merge a task worktree without a signed verification record that matches the branch head and tree. You can read that state without changing it:

```sh
nexus worktree gate-status [<branch>] --json     # read-only, allowed in --read-only mode
```

```js
const status = await client.gateStatus({ cwd: workspace, branch }); // needs the "gate.status" capability
```

```json
{"schema_version":1,"valid":false,"reason":"stale_head","branch":"feature/x","head":"…","tree":"…","checked_at":"…"}
```

`valid` is true only when the answer would let `nexus worktree merge` proceed. `reason` is one of `match`, `absent`, `stale_head`, `wrong_tree`, `signature_invalid`, `key_unavailable`, `registry_unreadable`, `not_a_worktree`, `hunk_feedback_open` (review comments on the diff are still open), `rules_proof_missing` (a Markdown rule requires a check the receipt does not cover), `rules_stale` (the rules changed after the receipt) or `proof_invalid` (the composite proof the receipt names is missing, altered or incomplete). Treat a value you do not know as not verified. The query creates no key and writes nothing, so it is safe to poll. Treat `valid: true` as information, not as permission: Nexus re-checks at merge.

## 3. Register an integrator

Registration is operator-owned. Put `~/.config/nexus/integrators.json` in place (owned by the operator or root, not writable by group or others, outside any project):

```json
{"version":1,"integrators":[{"name":"example-guard","command":["python3","-I","/opt/guard/guard.py","example-guard"],"required":true,"events":true,"decision_deadline_ms":30000}]}
```

- One program only. `required` is mandatory; `events` defaults to off; the deadline defaults to 30000 ms (1000 to 600000).
- Use an absolute path for the command, or a bare name that resolves in the operator's trusted directories.
- `nexus integrators list --json` shows what Nexus parsed and whether the command resolves. It never starts the program and never prints its arguments.
- Nexus consults the integrator for **every** tool call in every session type (agent, sub-agent, operation unit, sidecar, ACP, `serve-mcp`, `!` commands), including `mcp__*` tools and tools Nexus does not know. It runs after the operator's `pre-tool` hooks. If you also keep a `pre-tool` hook that runs the same program, every call is checked twice.

## 4. Speak the wire contract

Newline-delimited JSON on the program's stdin and stdout, at most 1 MiB per line. stdout is protocol only; log to stderr. A complete working program is [`examples/integrator/guard_example.py`](../examples/integrator/guard_example.py) (about 40 lines).

| Direction | Message | Notes |
|---|---|---|
| Nexus → you | `hello` | `schema_version`, `nexus_version`, `platform`, `session_kind` |
| you → Nexus | `hello` | `name` must equal the registered name; `accepts` must include `decide`, and `event` if you want events |
| Nexus → you | `decide` | session and per-attempt `call_id`, tool name and redacted `tool_input`, `effect`, `worktree`, `deadline_ms`, `rewrite` |
| you → Nexus | `decision` | echo `call_id`; `decision` is `none`, `deny` or `escalate`; `reason` at most 500 characters |
| you → Nexus | `annotation` | optional: `call_id`, `id`, `sha256` |
| Nexus → you | `event` | observe-only, never answered |

Things that matter in practice:

- `tool_input` is redacted and carries secret references, never secret values.
- `call_id` is unique per attempt. Bind any approval you grant in your own UI to the session, the exact command and your policy, not to the attempt.
- When a plugin rewrites a call's arguments, you get a second `decide` for the same `call_id` with `rewrite: true`. Judge the rewritten call, not the original.
- Your `reason` is shown to the model as quoted data from another program, never as an instruction.
- Escalation reaches an operator only where one exists. In `serve-mcp` and unattended sessions `escalate` is a deny.

## 5. Failure behaviour

| Event | `required: true` | `required: false` |
|---|---|---|
| program missing, crashed, handshake mismatch | call refused (`INTEGRATOR_UNAVAILABLE`) | warning, Nexus's own gates decide |
| no answer within the deadline | refused (`INTEGRATOR_TIMEOUT`) | warning, Nexus decides |
| malformed answer, `allow`, wrong `call_id` | refused (`INTEGRATOR_MALFORMED`) | warning, Nexus decides |
| `deny` / `escalate` | applies | applies |
| Ctrl-C during the decision | call cancelled | call cancelled |
| invalid `integrators.json` | every call refused | every call refused |

A crashed program restarts on the next call, at most three restarts in 60 seconds; beyond that it counts as unavailable until the window passes. Choose `required: true` for a control you rely on.

## 6. Events and annotations

With `"events": true` and `"event"` in your `accepts`, Nexus streams observe-only events: each call's receipt (status, denial reason, output capped at 4 KiB and redacted), and in sidecar sessions `tool.detail` and `turn.result`. Events never delay a call. They wait in a queue of 1024; when it is full the oldest are dropped. A sidecar `turn.result` reports the loss as `integrator_events_dropped` (absent means none), so a gap is visible.

To record your own receipt next to Nexus's, send an `annotation` with your receipt's `id` and its SHA-256. Nexus stores it on the call's receipt as `integratorAnnotations`, labelled with your name and `untrusted: true`. Keep the content on your side. No Nexus gate ever reads an annotation, and a malformed or late one is dropped.

## 7. Try it in a throwaway HOME

Nothing below needs a model or touches your real configuration. Run it from the repository root.

```sh
export HOME=$(mktemp -d); mkdir -p "$HOME/.config/nexus"
cat > "$HOME/.config/nexus/integrators.json" <<JSON
{"version":1,"integrators":[{"name":"example-guard","command":["python3","-I","$PWD/examples/integrator/guard_example.py","example-guard"],"required":true,"events":true}]}
JSON
chmod 600 "$HOME/.config/nexus/integrators.json"
nexus integrators list --json     # state "registered", resolved true
cd "$(mktemp -d)" && git init -q && nexus worktree gate-status --json   # valid false, not_a_worktree
```

`cli/test/integrator_guide_example.test.ts` runs the example program through the real execution spine and asserts that it refuses a destructive command before the command takes effect and leaves ordinary calls alone.

## 8. Nexus 1.3.1 to 1.4.0: hooks only

Before 1.4.1 there is no registration, no events and no gate status. The supported fallback is an operator `pre-tool` hook in `~/.config/nexus/hooks.json` that runs your program and refuses a call by exiting 2 or printing `{"decision":"deny","reason":"…"}`; [`HOOKS.md`](HOOKS.md) lists exactly what a hook receives and how its answer is read. Compared with an integrator, a hook has no handshake, no events and no annotations, and each hook is limited to 60 seconds where an integrator's decision deadline can reach 600 seconds. In 1.4.0, `serve-mcp` runs operator `pre-tool` hooks too. On 1.4.1 and later prefer the registration; keep the hook only for versions you still support, and do not run both against the same program.
