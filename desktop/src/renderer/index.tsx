import { useEffect, useState } from "react";
import { Modal } from "./modal.js";
import { Workbench } from "./workbench.js";
import { createRoot } from "react-dom/client";
import type { DesktopBridge } from "../preload/index.js";
import type { Output } from "../contracts/protocol.js";
import type { Profile } from "../ssh/profiles.js";

declare global { interface Window { nexusDesktop: DesktopBridge } }
const api = window.nexusDesktop;
type Reply<T> = { ok: true; value: T } | { ok: false; error: string };
type EndpointIdentity = ["local"] | ["ssh", string, string, number, string?];
function workspaceKeyFor(endpoint: EndpointIdentity, root: string): string { return JSON.stringify([endpoint, root]); }
function workspaceKeyForWorktree(key: string, root: string): string {
  try { const parsed = JSON.parse(key) as [EndpointIdentity, string]; return workspaceKeyFor(parsed[0], root); }
  catch { return workspaceKeyFor(["local"], root); }
}
async function call<T>(request: Promise<unknown>): Promise<T> {
  const result = await request as Reply<T>;
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
function App() {
  const [root, setRoot] = useState("");
  const [posture, setPosture] = useState<Output<"workspace.open">["posture"] | null>(null);
  const [status, setStatus] = useState("Disconnected");
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [alias, setAlias] = useState("");
  const [editing, setEditing] = useState<Profile | null>(null);
  const [workspaceKey, setWorkspaceKey] = useState("");
  const [workspaceUri, setWorkspaceUri] = useState("");
  const [remote, setRemote] = useState(false);
  const [hostLabel, setHostLabel] = useState("Local");
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState(false);
  async function refresh() { setProfiles(await call<Profile[]>(api.listProfiles())); }
  useEffect(() => {
    void refresh().catch(e => setStatus(String(e)));
    return api.onDisconnected(() => { setRoot(""); setRemote(false); setHostLabel("Local"); setPosture(null); setStatus("Connection lost"); });
  }, []);
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    try { await fn(); } catch (e) { setStatus(e instanceof Error ? e.message : "Unavailable"); }
    finally { setBusy(false); }
  }
  function newProfile() {
    setEditing({ id: crypto.randomUUID(), name: "", host: "", user: "", port: 22, directory: "/" });
  }
  async function saveProfile() {
    if (!editing) return;
    await call(api.saveProfile(editing)); setEditing(null); await refresh(); setStatus("Profile saved");
  }
  const hosts = <div className="hostPanel">      <div aria-label="Workspace and hosts">
        <h2>Workspace</h2>
        <button disabled={busy || !!root} onClick={() => void run(async () => {
          const result = await call<{ display: string; root: string; posture: Output<"workspace.open">["posture"] }>(api.openLocal());
          setWorkspaceUri(result.root); setRoot(result.display); setWorkspaceKey(workspaceKeyFor(["local"], result.display)); setPosture(result.posture); setStatus("Local workspace connected");
        })}>Open local folder</button>
        {root && <><p className="path">{root}</p><button disabled={busy} onClick={() => void run(async () => {
          await call(api.close()); setRoot(""); setRemote(false); setHostLabel("Local"); setPosture(null); setStatus("Disconnected");
        })}>Disconnect</button></>}
        {connecting && <button onClick={() => { void call(api.close()).catch(() => {}); }}>Cancel connection</button>}
        <h2>SSH hosts</h2>
        <button onClick={newProfile} disabled={busy}>Add profile</button>
        <form onSubmit={e => { e.preventDefault(); void run(async () => {
          setEditing(await call<Profile>(api.importAlias(alias))); setAlias("");
        }); }}>
          <label htmlFor="alias">SSH config alias</label><input id="alias" value={alias} onChange={e => setAlias(e.target.value)} />
          <button disabled={busy || !alias}>Import alias</button>
        </form>
        <ul>{profiles.map(p => <li key={p.id}>
          <strong>{p.name}</strong><small>{p.user}@{p.host}:{p.port}</small>
          <div className="actions">
            <button disabled={busy || !!root} onClick={() => void run(async () => {
              setConnecting(true); setStatus("Connecting");
              try {
                const result = await call<{ display: string; root: string; posture: Output<"workspace.open">["posture"] }>(api.connectProfile(p.id));
                setWorkspaceUri(result.root); setRoot(result.display); setWorkspaceKey(workspaceKeyFor(["ssh", p.user, p.host, p.port, p.key], result.display)); setRemote(true); setHostLabel(p.name + " (" + p.host + ")"); setPosture(result.posture); setStatus("SSH workspace connected");
              } finally { setConnecting(false); }
            })}>Connect</button>
            <button disabled={busy} onClick={() => setEditing(p)}>Edit</button>
            <button disabled={busy} onClick={() => void run(async () => {
              const fp = await call<string>(api.verifyProfile(p.id)); setStatus("Verified " + fp); await refresh();
            })}>Verify key</button>
            {p.key && <button disabled={busy} onClick={() => void run(async () => { await call(api.resetKey(p.id)); await refresh(); })}>Reset key</button>}
            <button disabled={busy} onClick={() => void run(async () => { await call(api.duplicateProfile(p.id)); await refresh(); })}>Duplicate</button>
            <button disabled={busy} onClick={() => void run(async () => { await call(api.deleteProfile(p.id)); await refresh(); })}>Remove</button>
          </div>
        </li>)}</ul>
      </div></div>;
  const policy = <div aria-label="Execution policy">      <h2>Execution</h2><p>{posture?.state === "sandboxed" ? "Sandboxed · " + posture.engine : "Blocked"}</p>
        <p>{posture?.state === "blocked" ? posture.reason : "Agent execution requires a qualified sandbox."}</p>
        {remote && <button disabled={busy} onClick={() => void run(async () => {
          const result = await call<{ display: string; root: string; posture: Output<"workspace.open">["posture"] }>(api.rollback());
          setWorkspaceUri(result.root); setRoot(result.display); setPosture(result.posture); setStatus("Previous runtime connected");
        })}>Roll back runtime</button>}
        <button disabled={!root || busy} onClick={() => void run(async () => {
          await call(api.checkRuntime()); setStatus("Bundled SDK and sidecar connected");
        })}>Check bundled runtime</button></div>;
  return <main>
    <header><strong>Nexus Desktop</strong><span role="status">{status}</span>
      <button onClick={() => void run(async () => { await call(api.newWindow()); })}>New window</button></header>
    <Workbench connected={!!root} hostLabel={hostLabel} display={root} root={workspaceUri} workspaceKey={workspaceKey} switchWorktree={async path => {
      try {
        const result = await call<{ display: string; root: string; posture: Output<"workspace.open">["posture"] }>(api.switchWorktree(path));
        setWorkspaceKey(k => workspaceKeyForWorktree(k, result.display));
        setRoot(result.display); setWorkspaceUri(result.root); setPosture(result.posture); setStatus("Worktree connected");
      } catch (e) { setStatus(String(e)); }
    }} hosts={hosts} policy={policy} report={setStatus} />
    {editing && <Modal label="SSH profile" close={() => setEditing(null)}><form
      onSubmit={e => { e.preventDefault(); void run(saveProfile); }}>
      <h2>SSH profile</h2>
      {(["name", "host", "user", "directory", "identity"] as const).map(k => <label key={k}>{k}
        <input value={editing[k] ?? ""} required={k !== "identity"} onChange={e => setEditing({ ...editing, [k]: e.target.value || (k === "identity" ? undefined : "") })} />
      </label>)}
      <label>Port<input type="number" min="1" max="65535" value={editing.port} onChange={e => setEditing({ ...editing, port: Number(e.target.value) })} /></label>
      <label>Jump profile<select value={editing.jumpId ?? ""} onChange={e => setEditing({ ...editing, jumpId: e.target.value || undefined })}>
        <option value="">None</option>{profiles.filter(p => p.id !== editing.id && !p.jumpId).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></label>
      <div className="actions"><button disabled={busy}>Save</button><button type="button" onClick={() => setEditing(null)}>Cancel</button></div>
    </form></Modal>}
  </main>;
}
createRoot(document.getElementById("root")!).render(<App />);
