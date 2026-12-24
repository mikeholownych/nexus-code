import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { DesktopBridge } from "../preload/index.js";
import type { Output } from "../contracts/protocol.js";
import type { Profile } from "../ssh/profiles.js";

declare global { interface Window { nexusDesktop: DesktopBridge } }
const api = window.nexusDesktop;
type Reply<T> = { ok: true; value: T } | { ok: false; error: string };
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
  const [file, setFile] = useState("");
  const [text, setText] = useState("");
  const [remote, setRemote] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState(false);
  async function refresh() { setProfiles(await call<Profile[]>(api.listProfiles())); }
  useEffect(() => {
    void refresh().catch(e => setStatus(String(e)));
    return api.onDisconnected(() => { setRoot(""); setRemote(false); setPosture(null); setText(""); setStatus("Connection lost"); });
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
  return <main>
    <header><strong>Nexus Desktop</strong><span role="status">{status}</span>
      <button onClick={() => void run(async () => { await call(api.newWindow()); })}>New window</button></header>
    <div className="workbench">
      <aside aria-label="Workspace and hosts">
        <h2>Workspace</h2>
        <button disabled={busy || !!root} onClick={() => void run(async () => {
          const result = await call<{ display: string; posture: Output<"workspace.open">["posture"] }>(api.openLocal());
          setRoot(result.display); setPosture(result.posture); setStatus("Local workspace connected");
        })}>Open local folder</button>
        {root && <><p className="path">{root}</p><button disabled={busy} onClick={() => void run(async () => {
          await call(api.close()); setRoot(""); setRemote(false); setPosture(null); setText(""); setStatus("Disconnected");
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
                const result = await call<{ display: string; posture: Output<"workspace.open">["posture"] }>(api.connectProfile(p.id));
                setRoot(result.display); setRemote(true); setPosture(result.posture); setStatus("SSH workspace connected");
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
      </aside>
      <section aria-label="Editor">
        <h1>Workbench</h1>
        <p>{root ? "Workspace connected" : "Choose a trusted workspace to begin."}</p>
        <form onSubmit={e => { e.preventDefault(); void run(async () => {
          const result = await call<{ text: string }>(api.read(file.split("/"))); setText(result.text); setStatus("File loaded");
        }); }}>
          <label htmlFor="file">Workspace-relative file</label>
          <input id="file" value={file} onChange={e => setFile(e.target.value)} placeholder="src/main.ts" />
          <button disabled={!root || busy || !file}>Read file</button>
        </form>
        <pre tabIndex={0} aria-label="File contents">{text}</pre>
      </section>
      <aside aria-label="Execution policy"><h2>Execution</h2><p>{posture?.state === "sandboxed" ? "Sandboxed · " + posture.engine : "Blocked"}</p>
        <p>{posture?.state === "blocked" ? posture.reason : "Agent execution requires a qualified sandbox."}</p>
        {remote && <button disabled={busy} onClick={() => void run(async () => {
          const result = await call<{ display: string; posture: Output<"workspace.open">["posture"] }>(api.rollback());
          setRoot(result.display); setPosture(result.posture); setStatus("Previous runtime connected");
        })}>Roll back runtime</button>}
        <button disabled={!root || busy} onClick={() => void run(async () => {
          await call(api.checkRuntime()); setStatus("Bundled SDK and sidecar connected");
        })}>Check bundled runtime</button></aside>
    </div>
    {editing && <div className="overlay"><form className="dialog" role="dialog" aria-modal="true" aria-label="SSH profile"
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
    </form></div>}
  </main>;
}
createRoot(document.getElementById("root")!).render(<App />);
