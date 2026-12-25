import { Modal } from "./modal.js";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Output } from "../contracts/protocol.js";
import { feature, listen, ack, cancel, newId, pathOf } from "./api.js";
import { Editor, DiffEditor, disposeEditorModel, restoreNewlines } from "./editor.js";
import { GitPanel } from "./git-panel.js";
import { TerminalPane } from "./terminal.js";
import { LanguagePanel } from "./language-panel.js";
import { AgentPanel } from "./agent-panel.js";

type Doc = Output<"fs.document"> & { value: string; conflict?: Output<"fs.document">; model: number };
type Layout = { left: number; right: number; drawer: number; explorer: boolean; agent: boolean; bottom: boolean };
const defaults: Layout = { left: 250, right: 360, drawer: 230, explorer: true, agent: true, bottom: false };
function readLayout(key = ""): Layout {
  try {
    const x = JSON.parse(localStorage.getItem("nexus.layout:" + key) ?? "{}") as Partial<Layout>;
    return { ...defaults, ...x, left: Math.max(180, Math.min(480, Number(x.left) || 250)),
      right: Math.max(240, Math.min(600, Number(x.right) || 360)), drawer: Math.max(120, Math.min(600, Number(x.drawer) || 230)) };
  } catch { return defaults; }
}
function Resize({ label, value, min, max, change }: { label: string; value: number; min: number; max: number; change(v: number): void }) {
  return <label className="resize" title={label}><span className="srOnly">{label}</span>
    <input type="range" aria-label={label} min={min} max={max} value={value} onChange={e => change(Number(e.target.value))} /></label>;
}
export function Workbench({ connected, root, workspaceKey, hostLabel, hosts, policy, report, switchWorktree, display }: {
  connected: boolean; root: string; display: string; hostLabel: string; workspaceKey: string; switchWorktree(path: string): Promise<void>; hosts: ReactNode; policy: ReactNode; report(s: string): void;
}) {
  const [layout, setLayout] = useState(() => readLayout());
  const [layoutKey, setLayoutKey] = useState("");
  const [quickEntries, setQuickEntries] = useState<Output<"fs.find">["entries"]>([]);
  const [activity, setActivity] = useState<"files" | "search" | "git" | "hosts">("hosts");
  const [docs, setDocs] = useState<Record<string, Doc>>({});
  const docsRef = useRef(docs); docsRef.current = docs;
  const [active, setActive] = useState(""); const [split, setSplit] = useState("");
  const [tree, setTree] = useState<Record<string, Output<"fs.list">["entries"]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [palette, setPalette] = useState(false);
  const [quick, setQuick] = useState(false); const [quickText, setQuickText] = useState("");
  const [nameDialog, setNameDialog] = useState<{ kind: "create"; directory: boolean } | { kind: "move"; uri: string }>();
  const [nameValue, setNameValue] = useState("");
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [query, setQuery] = useState(""); const [replacement, setReplacement] = useState("");
  const [searchId, setSearchId] = useState("");
  const [previewQuery, setPreviewQuery] = useState("");
  const [previewReplacement, setPreviewReplacement] = useState("");
  const [hits, setHits] = useState<Output<"search.preview">>();
  const [terminals, setTerminals] = useState<string[]>([]); const [terminal, setTerminal] = useState("");
  const [drawerTab, setDrawerTab] = useState<"terminal" | "language">("terminal");
  const [cursor, setCursor] = useState({ line: 0, column: 0 });
  const [model, setModel] = useState(0);
  const modelRef = useRef(model); modelRef.current = model;
  const pendingOpens = useRef(new Map<string, symbol>());
  const refreshVersions = useRef(new Map<string, number>());
  const saveDraft = useCallback((current: Record<string, Doc>) => {
    if (!workspaceKey) return;
    try {
      const drafts = Object.values(current).filter(d => d.value !== d.text).map(d => ({
        path: pathOf(d.uri), revision: d.revision, text: d.text, value: d.value, encoding: d.encoding, bom: d.bom
      }));
      localStorage.setItem("nexus.drafts:" + workspaceKey, JSON.stringify(drafts));
    } catch { report("Draft storage is full. Save your changes before closing."); }
  }, [workspaceKey, report]);
  const update = useCallback((fn: (d: Record<string, Doc>) => Record<string, Doc>) => {
    const next = fn(docsRef.current); docsRef.current = next; setDocs(next); saveDraft(next);
  }, [saveDraft]);
  useEffect(() => { setLayout(readLayout(workspaceKey)); setLayoutKey(workspaceKey); }, [workspaceKey]);
  useEffect(() => {
    if (layoutKey === workspaceKey) {
      try { localStorage.setItem("nexus.layout:" + workspaceKey, JSON.stringify(layout)); } catch { /* storage unavailable */ }
    }
  }, [layout, layoutKey, workspaceKey]);
  useEffect(() => {
    if (!quick || !connected) return;
    let live = true;
    const timer = setTimeout(() => {
      void feature("fs.find", { query: quickText }).then(r => { if (live) setQuickEntries(r.entries); }).catch(e => report(String(e)));
    }, 150);
    return () => { live = false; clearTimeout(timer); };
  }, [quick, quickText, connected, report]);
  useEffect(() => {
    for (const [uri, doc] of Object.entries(docsRef.current)) disposeEditorModel(`${uri}:${doc.model}:${modelRef.current}`);
    pendingOpens.current.clear(); refreshVersions.current.clear();
    setTree({}); setExpanded(new Set()); setActive(""); setSplit(""); setHits(undefined); setTerminals([]); setTerminal("");
    const next: Record<string, Doc> = {};
    if (workspaceKey && root) {
      try {
        const drafts = JSON.parse(localStorage.getItem("nexus.drafts:" + workspaceKey) ?? "[]") as { path: string; revision: string; text: string; value: string; encoding: Doc["encoding"]; bom: boolean }[];
        for (const d of drafts) {
          const uri = root + d.path.split("/").map(encodeURIComponent).join("/");
          next[uri] = { ...d, uri, model: 0 };
        }
        setActive(Object.keys(next)[0] ?? "");
      } catch { report("Could not restore saved drafts."); }
    }
    docsRef.current = next; setDocs(next);
    // A new host generation gets its own document identities.
  }, [root, workspaceKey]);
  async function loadTree(uri: string) {
    const list = await feature("fs.list", { uri });
    setTree(t => ({ ...t, [uri]: list.entries }));
    if (list.partial) report("Directory listing is partial.");
  }
  useEffect(() => {
    if (!connected || !root) return;
    let live = true, stream = "", off = () => {};
    void loadTree(root).catch(e => report(String(e)));
    void feature("fs.observe", {}).then(result => {
      stream = result.stream;
      if (!live) { cancel(stream); return; }
      off = listen(stream, ({ data, terminal: end }) => {
        if (data) {
          ack(stream, data);
          for (const directory of new Set([root, ...expanded])) void loadTree(directory).catch(e => report(String(e)));
          for (const d of Object.values(docsRef.current)) {
            const version = (refreshVersions.current.get(d.uri) ?? 0) + 1;
            refreshVersions.current.set(d.uri, version);
            void feature("fs.document", { uri: d.uri }).then(remote => {
              if (!live || refreshVersions.current.get(d.uri) !== version || remote.revision === d.revision) return;
              update(old => {
                const local = old[d.uri]; if (!local) return old;
                return { ...old, [d.uri]: local.value !== local.text ? { ...local, conflict: remote } :
                  { ...remote, value: remote.text, model: local.model + 1 } };
              });
            }).catch(() => report("A file was removed or became inaccessible."));
          }
        } else if (end === "failed") report("File watching stopped. Refresh files to rescan.");
      });
    }).catch(e => report(String(e)));
    return () => { live = false; off(); if (stream) cancel(stream); };
  }, [connected, root, expanded, update, report]);
  async function open(uri: string, secondary = false) {
    if (!connected) return;
    if (!docsRef.current[uri]) {
      const request = Symbol(uri); pendingOpens.current.set(uri, request);
      try {
        const doc = await feature("fs.document", { uri });
        if (pendingOpens.current.get(uri) !== request) return;
        pendingOpens.current.delete(uri);
        update(d => d[uri] ? d : ({ ...d, [uri]: { ...doc, value: doc.text, model: 0 } }));
      } catch (e) {
        if (pendingOpens.current.get(uri) === request) pendingOpens.current.delete(uri);
        throw e;
      }
    }
    if (secondary) setSplit(uri); else setActive(uri);
  }
  function change(uri: string, text: string) {
    update(d => d[uri] ? { ...d, [uri]: { ...d[uri], value: restoreNewlines(d[uri].value, text) } } : d);
  }
  async function save(uri: string) {
    const doc = docsRef.current[uri]; if (!doc || doc.value === doc.text || !connected) return;
    const value = doc.value;
    try {
      const result = await feature("fs.write", { uri, revision: doc.revision, text: value, operationId: newId() });
      update(d => {
        const current = d[uri]; if (!current) return d;
        return { ...d, [uri]: { ...current, revision: result.revision, text: value, conflict: undefined } };
      });
      report("File saved");
    } catch (e) {
      try {
        const remote = await feature("fs.document", { uri });
        if (remote.revision !== doc.revision) update(d => d[uri] ? ({ ...d, [uri]: { ...d[uri], conflict: remote } }) : d);
      } catch { /* retain draft */ }
      report(String(e));
    }
  }
  function closeDoc(uri: string) {
    const doc = docsRef.current[uri];
    if (doc && doc.value !== doc.text && !confirm("Discard this unsaved buffer?")) return;
    pendingOpens.current.delete(uri);
    if (doc) disposeEditorModel(`${uri}:${doc.model}:${model}`);
    update(d => { const next = { ...d }; delete next[uri]; return next; });
    if (active === uri) setActive(Object.keys(docsRef.current)[0] ?? "");
    if (split === uri) setSplit("");
  }
  function showDialog(commands: boolean) {
    setQuick(!commands); setPalette(commands);
  }
  function closeDialog() {
    setQuick(false); setPalette(false);
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key.toLowerCase() === "s") { e.preventDefault(); void save(active); }
      if (e.key.toLowerCase() === "p") { e.preventDefault(); showDialog(e.shiftKey); }
      if (["+", "=", "-", "0"].includes(e.key)) {
        e.preventDefault(); void window.nexusDesktop.zoom(e.key === "0" ? 0 : e.key === "-" ? -1 : 1);
      }
      if (e.key === "`") { e.preventDefault(); setLayout(l => ({ ...l, bottom: !l.bottom })); }
      if (e.key === "1") { e.preventDefault(); setLayout(l => ({ ...l, explorer: !l.explorer })); }
    };
    window.addEventListener("keydown", key); return () => window.removeEventListener("keydown", key);
  });
  async function toggle(uri: string) {
    if (!tree[uri]) await loadTree(uri);
    setExpanded(old => { const next = new Set(old); if (next.has(uri)) next.delete(uri); else next.add(uri); return next; });
  }
  const safe = (fn: () => Promise<void>) => { void fn().catch(e => report(String(e))); };
  async function startTerminal(task?: "typescript-test" | "rust-test" | "typescript-build" | "rust-check") {
    const result = await feature("pty.start", { rows: 24, cols: 80, ...(task ? { task } : {}) });
    setTerminals(t => [...t, result.stream]); setTerminal(result.stream); setDrawerTab("terminal");
    setLayout(l => ({ ...l, bottom: true }));
  }
  async function search() {
    const operationId = newId(); setSearchId(operationId);
    try { const result = await feature("search.preview", { root, query, replacement, includeIgnored, operationId }); setPreviewQuery(query); setPreviewReplacement(replacement); setHits(result); }
    finally { setSearchId(""); }
  }
  function create(directory: boolean) {
    setNameValue(""); setNameDialog({ kind: "create", directory });
  }
  function move(uri: string) {
    setNameValue(pathOf(uri)); setNameDialog({ kind: "move", uri });
  }
  async function submitNameDialog() {
    const dialog = nameDialog, name = nameValue.trim();
    if (!dialog || !name) return;
    const destination = root + name.split("/").map(encodeURIComponent).join("/");
    if (dialog.kind === "create") {
      await feature("fs.create", { uri: destination, directory: dialog.directory, operationId: newId() });
      setNameDialog(undefined); await loadTree(root);
      if (!dialog.directory) await open(destination);
      return;
    }
    const doc = docsRef.current[dialog.uri] ?? await feature("fs.document", { uri: dialog.uri });
    if ("value" in doc && doc.value !== doc.text) { report("Save or discard the buffer before renaming."); return; }
    await feature("fs.move", { uri: dialog.uri, destination, revision: doc.revision, operationId: newId() });
    if (docsRef.current[dialog.uri]) closeDoc(dialog.uri);
    setNameDialog(undefined); await loadTree(root);
  }
  async function remove(uri: string) {
    const doc = docsRef.current[uri] ?? await feature("fs.document", { uri });
    if ("value" in doc && doc.value !== doc.text) { report("Save or discard the buffer before deleting."); return; }
    await feature("fs.remove", { uri, revision: doc.revision, operationId: newId() });
    if (docsRef.current[uri]) closeDoc(uri);
    await loadTree(root);
  }
  function renderTree(uri: string, depth: number): ReactNode {
    return (tree[uri] ?? []).slice().sort((a,b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)).map(e =>
      <div key={e.uri} style={{ paddingLeft: depth * 12 }}>
        <button className="treeItem" onClick={() => safe(async () => { if (e.directory) await toggle(e.uri); else await open(e.uri); })}>
          {e.directory ? expanded.has(e.uri) ? "▾ " : "▸ " : "· "}{e.name}
        </button>
        {!e.directory && <span className="fileActions"><button onClick={() => move(e.uri)}>Rename</button>
          <button onClick={() => safe(() => remove(e.uri))}>Delete</button></span>}
        {e.directory && expanded.has(e.uri) && renderTree(e.uri, depth + 1)}
      </div>);
  }
  function resize(key: "left" | "right" | "drawer", value: number) { setLayout(l => ({ ...l, [key]: value })); }
  const selected = docs[active];
  return <div className="shell">
    <div className="hostBar"><button onClick={() => { setActivity("hosts"); setLayout(l => ({ ...l, explorer: true })); }}>
      Host: {connected ? display : "Disconnected"} ▾</button>
      <button onClick={() => showDialog(true)}>Commands</button></div>
    <div className="zones" style={{ gridTemplateColumns: "44px " + (layout.explorer ? layout.left + "px " : "") + "minmax(180px, 1fr) " + (layout.agent ? layout.right + "px" : "") }}>
      <nav className="rail" aria-label="Workbench views">
        {(["files", "search", "git", "hosts"] as const).map((v, i) => <button key={v} title={v} aria-label={v} aria-pressed={layout.explorer && activity === v}
          onClick={() => { setActivity(v); setLayout(l => ({ ...l, explorer: activity === v ? !l.explorer : true })); }}>{["F", "S", "G", "H"][i]}</button>)}
        <button title="Toggle execution panel" aria-label="Toggle execution panel" onClick={() => setLayout(l => ({ ...l, agent: !l.agent }))}>A</button>
      </nav>
      {layout.explorer && <aside className="explorer" aria-label={activity}>
        {activity === "hosts" && hosts}
        {activity === "files" && <><h2>Files</h2>{connected ? <><button onClick={() => safe(() => loadTree(root))}>Refresh</button>
          <button onClick={() => create(false)}>New file</button>
          <button onClick={() => create(true)}>New folder</button>{renderTree(root, 0)}</> : <p>Connect a workspace.</p>}</>}
        {activity === "search" && <><h2>Search and replace</h2>
          <form onSubmit={e => { e.preventDefault(); safe(search); }}>
            <label>Find<input value={query} onChange={e => { setQuery(e.target.value); setHits(undefined); }} required /></label>
            <label>Replace with<input value={replacement} onChange={e => { setReplacement(e.target.value); setHits(undefined); }} /></label>
            <label><input type="checkbox" checked={includeIgnored} onChange={e => setIncludeIgnored(e.target.checked)} /> Include dependency and build folders</label>
            <button disabled={!connected || !!searchId}>Preview</button>
            {searchId && <button type="button" onClick={() => safe(async () => { await feature("search.cancel", { operationId: searchId }); })}>Cancel search</button>}
          </form>
          {hits?.partial && <p role="alert">Partial results: some files were unavailable or limits were reached.</p>}
          {hits?.hits.map((h, i) => <div key={i}><button onClick={() => safe(() => open(h.uri))}>{pathOf(h.uri)}:{h.line + 1}</button>
            <small>{h.preview}</small><button onClick={() => safe(async () => {
              if (!confirm("Replace all matches in " + pathOf(h.uri) + "?")) return;
              await feature("search.apply", { uri: h.uri, revision: h.revision, query: previewQuery, replacement: previewReplacement, operationId: newId() });
              await search();
            })}>Replace in file</button></div>)}
        </>}
        {activity === "git" && connected && <GitPanel report={report} switchWorktree={switchWorktree} root={root} open={name => safe(() => open(root + name.split("/").map(encodeURIComponent).join("/")))} />}
        {activity === "git" && !connected && <p>Connect a workspace.</p>}
        <Resize label="Explorer width" value={layout.left} min={180} max={480} change={v => resize("left", v)} />
      </aside>}
      <section className="center" aria-label="Editor and output">
        <div className="toolbar">
          <button onClick={() => showDialog(false)} disabled={!connected}>Quick open</button>
          <button disabled={!selected || !connected} onClick={() => void save(active)}>Save</button>
          <button disabled={!selected} onClick={() => setSplit(split ? "" : active)}>{split ? "Close split" : "Split"}</button>
          <button onClick={() => setLayout(l => ({ ...l, bottom: !l.bottom }))}>Output</button>
        </div>
        <div className="tabs" role="tablist" aria-label="Open files">{Object.values(docs).map(d =>
          <span key={d.uri}><button role="tab" aria-selected={active === d.uri} onClick={() => setActive(d.uri)}>{pathOf(d.uri)}{d.value !== d.text ? " ●" : ""}</button>
            <button aria-label={"Close " + pathOf(d.uri)} onClick={() => closeDoc(d.uri)}>×</button></span>)}</div>
        {selected?.conflict && <div role="alert" className="conflict"><strong>File changed externally</strong>
          <DiffEditor before={selected.conflict.text} after={selected.value} inline={false} />
          <button onClick={() => update(d => ({ ...d, [active]: { ...selected.conflict!, value: selected.conflict!.text, model: selected.model + 1 } }))}>Use disk version</button>
          <button onClick={() => safe(async () => {
            if (!confirm("Replace the external version with this buffer?")) return;
            const remote = selected.conflict!;
            const value = selected.value;
            const saved = await feature("fs.write", { uri: active, revision: remote.revision, text: value, operationId: newId() });
            update(d => {
              const current = d[active]; if (!current) return d;
              return { ...d, [active]: { ...current, revision: saved.revision, text: value, conflict: undefined } };
            });
          })}>Keep buffer and save</button></div>}
        <div className="editorGrid">
          {selected ? <Editor uri={active + ":" + selected.model + ":" + model} value={selected.value} onChange={v => change(active, v)}
            onCursor={(line, column) => setCursor({ line: line - 1, column: column - 1 })} /> : <p className="empty">Open a file from the explorer.</p>}
          {split && docs[split] && <Editor uri={split + ":" + docs[split].model + ":" + model} value={docs[split].value} onChange={v => change(split, v)} />}
        </div>
        <div className="drawer" hidden={!layout.bottom} style={{ height: layout.drawer }}>
          <div className="toolbar"><button onClick={() => setDrawerTab("terminal")}>Terminals & tasks</button>
            <button onClick={() => setDrawerTab("language")}>Language & debug</button>
            <Resize label="Output height" value={layout.drawer} min={120} max={600} change={v => resize("drawer", v)} /></div>
          <div hidden={drawerTab !== "terminal"}>
            <div className="toolbar"><button disabled={!connected} onClick={() => safe(() => startTerminal())}>New terminal</button>
              {(["typescript-test", "rust-test", "typescript-build", "rust-check"] as const).map(t => <button key={t} disabled={!connected} onClick={() => safe(() => startTerminal(t))}>{t}</button>)}</div>
            <div className="tabs">{terminals.map((t, i) => <span key={t}><button onClick={() => setTerminal(t)}>Terminal {i + 1}</button>
              <button aria-label="Close terminal" onClick={() => { cancel(t); setTerminals(v => v.filter(x => x !== t)); if (terminal === t) setTerminal(""); }}>×</button></span>)}</div>
            {terminals.map(t => <TerminalPane key={t} stream={t} visible={terminal === t} />)}
          </div>
          <div hidden={drawerTab !== "language"}><LanguagePanel connected={connected} root={root} doc={selected} cursor={{ line: cursor.line, character: cursor.column }} open={uri => safe(() => open(uri))}
            apply={(uri, v) => { change(uri, v); setModel(m => m + 1); }} getDoc={async uri => {
              await open(uri); return docsRef.current[uri];
            }} report={report} /></div>
        </div>
      </section>
      <aside className="inspector" hidden={!layout.agent} aria-label="Execution inspector">{policy}{<AgentPanel connected={connected} root={workspaceKey} host={hostLabel + (display ? " · " + display : "")} documents={docs} report={report} />}
        <Resize label="Inspector width" value={layout.right} min={240} max={600} change={v => resize("right", v)} />
      </aside>
    </div>
    {palette && <Modal label="Commands" close={closeDialog}>
        {(["files", "search", "git", "hosts"] as const).map(v => <button key={v} onClick={() => {
          setActivity(v); setLayout(l => ({ ...l, explorer: true })); closeDialog();
        }}>Show {v}</button>)}
        <button onClick={() => { closeDialog(); showDialog(false); }}>Quick open</button>
        <button onClick={() => { setLayout(l => ({ ...l, bottom: !l.bottom })); closeDialog(); }}>Toggle output</button>
        <button onClick={closeDialog}>Cancel</button>
    </Modal>}
    {quick && <Modal label="Quick open" close={closeDialog}>
        <label>Find loaded file<input value={quickText} onChange={e => setQuickText(e.target.value)} /></label>
        {quickEntries.map(e =>
          <button key={e.uri} onClick={() => { closeDialog(); safe(() => open(e.uri)); }}>{pathOf(e.uri)}</button>)}
        <button onClick={closeDialog}>Cancel</button>
    </Modal>}
    {nameDialog && <Modal label={nameDialog.kind === "create" ? (nameDialog.directory ? "New folder" : "New file") : "Rename file"} close={() => setNameDialog(undefined)}>
      <label>Workspace relative path<input autoFocus value={nameValue} onChange={e => setNameValue(e.target.value)} onKeyDown={e => {
        if (e.key === "Enter") { e.preventDefault(); safe(submitNameDialog); }
      }} /></label>
      <button disabled={!nameValue.trim()} onClick={() => safe(submitNameDialog)}>Save</button>
      <button onClick={() => setNameDialog(undefined)}>Cancel</button>
    </Modal>}
  </div>;
}
