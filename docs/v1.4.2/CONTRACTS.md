# Internal interface sketches

**Scope change · owner decision, 26 December 2026** — Nexus Desktop moves out of v1.4.2 to a later release. This document stays as the design for that release. Nothing in it gates v1.4.2.

These non-executable design examples define the initial adapter boundary. See [the release spec](SPEC.md) for required behavior. A type assertion cannot replace runtime schema checks.

## Workspace session

~~~ts
// Draft contracts. Only the main process constructs a session.
// The renderer receives a validated, window-bound subset via preload.
export type WorkspaceURI = `nexus-fs://${string}/${string}`
type Scope = Readonly<{ workspaceId: string; generation: string }>
type FileRef = { uri: WorkspaceURI; revision: string }
type Context = Scope & { turnId: string; requestId: string; actionDigest: string }
type Posture =
  | { state: "probing" | "blocked"; reason: string }
  | { state: "sandboxed"; engine: string; policyDigest: string }
  | { state: "waived"; waiverId: string; expiresAt: string; action: Context }
type Operations = {
  "fs.read": [ { uri: WorkspaceURI }, FileRef & { text: string } ]
  "fs.save": [ FileRef & { text: string }, FileRef ]
  "fs.watch": [ { root: WorkspaceURI }, { stream: string } ]
  "git.diff": [ { before: FileRef; after: FileRef }, { stream: string } ]
  "git.status": [ {}, { changed: FileRef[] } ]
  "pty.open": [ { cwd: WorkspaceURI; rows: number; cols: number }, { stream: string } ]
  "search.start": [ { root: WorkspaceURI; query: string }, { stream: string } ]
  "lsp.open": [ { root: WorkspaceURI; language: string }, { stream: string } ]
  "debug.open": [ { trustedConfigId: string }, { stream: string } ]
  "test.run": [ { targetId: string }, { stream: string } ]
  "agent.start": [ { intent: "plan" | "execute" | "verify"; prompt: string; files: FileRef[] }, { turnId: string; stream: string } ]
  "agent.decide": [ Context & { decision: "approve" | "deny" }, { accepted: boolean } ]
  "policy.requestWaiver": [ Context & { reason: string }, { reviewId: string } ]
  "agent.cancel": [ { turnId: string }, { acknowledged: boolean } ]
  "agent.receipt": [ { turnId: string }, { receiptId: string | null } ]
}
export interface WorkspaceSession {
  readonly scope: Scope
  readonly root: WorkspaceURI
  readonly posture: Posture
  readonly capabilities: ReadonlySet<keyof Operations>
  request<K extends keyof Operations>(op: K, input: Operations[K][0], signal?: AbortSignal): Promise<Operations[K][1]>
  events(signal: AbortSignal): AsyncIterable<Scope & { stream: string; seq: number; payload: unknown }>
  send(stream: string, data: Uint8Array): Promise<void>
  close(): Promise<void>
}
~~~

## Execution sandbox

~~~rust
// Proposed host-side interface. Policy and launch handles stay outside the UI.
pub enum Engine { WindowsAppContainer, WindowsRestrictedToken, Seatbelt, Bubblewrap, Docker }
pub enum Posture {
    Probing,
    Blocked { reason: String },
    Sandboxed { engine: Engine, policy_digest: String },
    Waived { grant_id: String, action_digest: String, expiry_unix_ms: u64 },
}
pub struct Request {
    pub workspace_id: String,
    pub generation: String,
    pub turn_id: String,
    pub request_id: String,
    pub action_digest: String,
}
pub trait ExecutionSandbox {
    type Error;
    type Prepared;
    type Running;
    fn probe(&self) -> Posture;
    // Resolve the immutable action from trusted host state and check policy.
    fn prepare(&self, request: &Request) -> Result<(Self::Prepared, Posture), Self::Error>;
    // Recheck policy, binding and expiry, then consume the one-use handle.
    fn launch(&self, handle: Self::Prepared) -> Result<Self::Running, Self::Error>;
    fn cancel_and_reap(&self, child: Self::Running) -> Result<(), Self::Error>;
}
~~~

## Wire protocol proposal

The types above describe internal APIs, never a generic renderer bridge. Expose per-feature preload operations and validate payloads in both directions. The controller must check stream ownership and direction on every send. Filesystem changes, Git mutations and execution are distinct grants. The host dispatches only registered methods. A terminal stream handle cannot serve as an agent tool.

1. Main resolves a pinned launch profile and creates a fresh opaque connection generation. Host negotiates `host.hello` with supported major/minor versions, host build digest, architecture, capability names, maximum frame and stream credit, heartbeat interval and lease. One compatible major and mandatory features are required. Reject unsupported pairings before opening a workspace. Use the lower negotiated limits.
2. `workspace.open` resolves the selected native root on the host and returns an opaque workspace ID, its URI, canonical display path, trust level, policy and runtime state. Keep the root mapping private to the host. Require a new scope after a root or endpoint change. The SSH channel uses stdin and stdout for framed RPC only. Consume stderr separately with redaction and limits.
3. Each request has a unique ID and scope. Each response carries the same ID and exactly one result or error. Validate types and ownership before delivering it. Only explicitly requested stream notifications may lack an ID. Reject unknown requests, unexpected responses and malformed framing without applying partial input.

Example after handshake, before framing:

```json
{"jsonrpc":"2.0","id":"g7-19","method":"fs.read","params":{"workspaceId":"w7","generation":"g7","uri":"nexus-fs://w7/src/main.rs"}}
```

```json
{"jsonrpc":"2.0","id":"g7-19","result":{"uri":"nexus-fs://w7/src/main.rs","revision":"r32","text":"fn main() {}"}}
```

4. Start with proposed caps of 1 MiB per JSON frame, 48 KiB binary chunks before base64, 256 KiB outstanding per stream and 8 MiB per session. Negotiate downward. Reserve control credit even when data queues fill. Large files use chunked reads and staged writes. Never split text decoding across invalid UTF-8 boundaries. A stream has open, ordered data, credit, cancellation and exactly one terminal status. A gap invalidates the affected view. Test out-of-order replies across streams, duplicate chunks, zero-credit cancellation and stdout contamination.
5. Mutations carry operation IDs, expected revisions or index/tree identities and a declared target set. Validate immediately before commit. A receipt of transport bytes is insufficient proof of mutation. Track pending → committed, rejected or uncertain. Reconcile uncertain writes against the original operation and live revision, show a diff if necessary and require an explicit new action to retry. Prevent accidental second submissions and discard stale replies.
6. Send heartbeats every 5 s with a proposed 30 s remote lease and 5 s termination grace. On transport loss immediately disable controls, settle pending authorizations as denied and preserve uncertain work. On orderly close drain subscriptions, stop owned tasks, close the SDK and reap the host. On lease expiry revoke grants and reap only processes owned by that session. Measure remote cleanup directly. Never infer it from local SSH exit.
7. Emit typed errors with a stable reason, recoverability, correlation ID and sanitized display description. A disconnected mutation with unknown outcome cannot be automatically retried. For denied access show policy origin. For unsupported features provide setup guidance. For stale revisions offer reload or explicit comparison. Unknown security posture always blocks agent launch.

### Service groups to freeze before implementation

| Service | Additional methods beyond the sketch | Required invariant |
|---|---|---|
| Files, search, watch | list, stat, openBinary, create, move, remove, replacePreview, replaceApply, rescan | Root confinement at use, bounded pagination, versioned changes and overflow recovery |
| Git | history, branches, worktrees, stage, unstage, commit, resolve | Bind repo, worktree, index and selection at preview and commit |
| PTY, tasks, language, debug | resize, signal, close, tasks.run, tests.discover, language diagnostics, adapter events | User-owned handles, capability and cancellation per stream |
| Agent | session list, open, model discovery, events, context, decision, stop, receipt and gate | Host-owned session state, turn-scoped evidence and explicit capability checks |
| Policy | posture, waiver request, disposition, revoke | Independent policy decision and single-use launch handle |
| Health | heartbeat, diagnostics preview, reconcile, close | Ownership, redaction and explicit unknown state |

The method names in this section are proposed Desktop RPC names. Implement missing SDK capabilities through reviewed additions. Never read private session files from the renderer or import application internals to emulate missing public APIs.
