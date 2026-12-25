import { useEffect, useRef, useState } from "react";
import type { Output } from "../contracts/protocol.js";
import { ack, cancel, feature, listen, pathOf } from "./api.js";

type Doc = Output<"fs.document"> & { value: string };
type Position = { line: number; character: number };
type Edit = { range: { start: Position; end: Position }; newText: string };
function offset(text: string, p: Position) {
  const lines = text.split("\n");
  if (p.line < 0 || p.line >= lines.length || p.character < 0 || p.character > lines[p.line].replace(/\r$/, "").length) throw new Error("Invalid edit range");
  return lines.slice(0, p.line).reduce((n, s) => n + s.length + 1, 0) + p.character;
}
export function applyEdits(text: string, edits: Edit[]) {
  const spans = edits.map(e => ({ start: offset(text, e.range.start), end: offset(text, e.range.end), text: e.newText })).sort((a,b) => b.start - a.start);
  let end = text.length;
  for (const e of spans) {
    if (e.end > end || e.end < e.start) throw new Error("Overlapping edits");
    text = text.slice(0, e.start) + e.text + text.slice(e.end); end = e.start;
  }
  return text;
}
export function LanguagePanel({ connected, root, doc, cursor, open, apply, getDoc, report }: {
  connected: boolean; root: string; doc?: Doc; cursor: Position; open(uri: string): void;
  apply(uri: string, text: string): void; getDoc(uri: string): Promise<Doc | undefined>; report(s: string): void;
}) {
  const [language, setLanguage] = useState<"typescript" | "rust">("typescript");
  const [server, setServer] = useState(""); const [debug, setDebug] = useState("");
  const [result, setResult] = useState(""); const [rename, setRename] = useState("");
  const [preview, setPreview] = useState<{ uri: string; before: string; after: string }[]>([]);
  const [targets, setTargets] = useState<Output<"tests.discover">>();
  const [output, setOutput] = useState(""); const [testStream, setTestStream] = useState("");
  const [program, setProgram] = useState(""); const [line, setLine] = useState(1);
  const [thread, setThread] = useState(1); const [frameId, setFrameId] = useState(0); const [reference, setReference] = useState(0);
  const [diagnostics, setDiagnostics] = useState<{ uri: string; message: string; line: number }[]>([]);
  const version = useRef(0), opened = useRef(new Map<string, Set<string>>()), mounted = useRef(true), requestGeneration = useRef(0);
  const run = (fn: () => Promise<void>) => { void fn().catch(e => report(String(e))); };
  async function syncDocument(current: Doc) {
    const documents = opened.current.get(server) ?? new Set<string>();
    opened.current.set(server, documents);
    const opening = !documents.has(current.uri);
    documents.add(current.uri);
    const documentVersion = ++version.current;
    await feature("language.call", { stream: server, method: opening ? "textDocument/didOpen" : "textDocument/didChange",
      params: { uri: current.uri, text: current.value, version: documentVersion } });
  }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!server) return;
    return listen(server, ({ data, terminal }) => {
      if (data) {
        try {
          const msg = JSON.parse(new TextDecoder().decode(data)) as { method?: string; params?: { uri: string; version?: number; diagnostics: { message: string; range: { start: Position } }[] } };
          const p = msg.params;
          if (msg.method === "textDocument/publishDiagnostics" && p && (p.version === undefined || p.version >= version.current))
            setDiagnostics(old => [...old.filter(d => d.uri !== p.uri), ...p.diagnostics.slice(0, 200).map(d => ({ uri: p.uri, message: d.message, line: d.range.start.line }))]);
        } finally { ack(server, data); }
      } else { opened.current.delete(server); setServer(""); report("Language server " + terminal); }
    });
  }, [server, report]);
  useEffect(() => {
    if (!server || !doc) return;
    setDiagnostics([]);
    const timer = setTimeout(() => {
      void syncDocument(doc).catch(e => report(String(e)));
    }, 200);
    return () => clearTimeout(timer);
  }, [server, doc?.uri, doc?.value, report]);
  useEffect(() => {
    if (!debug) return;
    return listen(debug, ({ data, terminal }) => {
      if (!data) { setDebug(""); report("Debugger " + terminal); return; }
      try {
        const msg = JSON.parse(new TextDecoder().decode(data)) as { body?: { threadId?: number }; event?: string };
        if (msg.body?.threadId) setThread(msg.body.threadId);
        setResult(JSON.stringify(msg, null, 2));
      } finally { ack(debug, data); }
    });
  }, [debug, report]);
  useEffect(() => {
    if (!testStream) return;
    const decoder = new TextDecoder();
    return listen(testStream, ({ data, terminal }) => {
      if (data) { const s = decoder.decode(data, { stream: true }); setOutput(t => (t + s).slice(-100000)); ack(testStream, data); }
      else { setOutput(t => t + decoder.decode() + "\n[" + terminal + "]"); setTestStream(""); }
    });
  }, [testStream]);
  useEffect(() => () => { if (server) { opened.current.delete(server); cancel(server); } }, [server]);
  useEffect(() => () => { if (debug) cancel(debug); }, [debug]);
  useEffect(() => () => { if (testStream) cancel(testStream); }, [testStream]);
  async function query(method: "textDocument/definition" | "textDocument/hover" | "textDocument/rename") {
    if (!doc) return;
    const generation = ++requestGeneration.current;
    const currentServer = server;
    await syncDocument(doc);
    const r = await feature("language.call", { stream: currentServer, method, params: { uri: doc.uri, position: cursor, ...(method.endsWith("rename") ? { newName: rename } : {}) } });
    if (!mounted.current || generation !== requestGeneration.current || currentServer !== server) return;
    setResult(JSON.stringify(r.result, null, 2));
    if (method.endsWith("definition")) {
      const locations = (Array.isArray(r.result) ? r.result : [r.result]) as { uri?: string; targetUri?: string }[];
      const uri = locations[0]?.uri ?? locations[0]?.targetUri;
      if (uri?.startsWith(root)) open(uri);
    }
    if (method.endsWith("rename")) {
      const changes = (r.result as { changes?: Record<string, Edit[]> } | null)?.changes;
      if (!changes) throw new Error("Server returned no supported text changes");
      const items = [];
      for (const [uri, edits] of Object.entries(changes)) {
        if (!uri.startsWith(root)) throw new Error("Foreign workspace edit");
        const d = await getDoc(uri); if (!d) throw new Error("File unavailable");
        if (!mounted.current || generation !== requestGeneration.current || currentServer !== server) return;
        items.push({ uri, before: d.value, after: applyEdits(d.value, edits) });
      }
      setPreview(items);
    }
  }
  async function debugCommand(command: "continue" | "next" | "stackTrace" | "scopes" | "variables" | "disconnect") {
    const args = command === "variables" ? { variablesReference: reference } : command === "scopes" ? { frameId } :
      command === "disconnect" ? {} : { threadId: thread };
    const r = await feature("debug.call", { stream: debug, command, args });
    setResult(JSON.stringify(r.result, null, 2));
    const body = r.result as { stackFrames?: { id: number }[]; scopes?: { variablesReference: number }[] } | undefined;
    if (body?.stackFrames?.[0]) setFrameId(body.stackFrames[0].id);
    if (body?.scopes?.[0]) setReference(body.scopes[0].variablesReference);
    if (command === "disconnect") setDebug("");
  }
  const uri = root + program.split("/").map(encodeURIComponent).join("/");
  return <div className="languagePanel">
    <label>Language<select value={language} onChange={e => setLanguage(e.target.value as typeof language)}><option value="typescript">TypeScript</option><option value="rust">Rust</option></select></label>
    <button disabled={!connected || !!server} onClick={() => run(async () => {
      const started = await feature("language.start", { language });
      if (!mounted.current) cancel(started.stream); else setServer(started.stream);
    })}>Start language server</button>
    <button disabled={!server} onClick={() => { requestGeneration.current++; opened.current.delete(server); cancel(server); setServer(""); }}>Stop server</button>
    <button disabled={!server || !doc} onClick={() => run(() => query("textDocument/definition"))}>Definition</button>
    <button disabled={!server || !doc} onClick={() => run(() => query("textDocument/hover"))}>Hover</button>
    <label>New name<input value={rename} onChange={e => setRename(e.target.value)} /></label>
    <button disabled={!server || !doc || !rename} onClick={() => run(() => query("textDocument/rename"))}>Preview rename</button>
    {preview.map(p => <details key={p.uri} open><summary>{pathOf(p.uri)}</summary><pre>{p.after}</pre></details>)}
    {!!preview.length && <><button onClick={() => {
      void (async () => {
        for (const p of preview) {
          const current = await getDoc(p.uri);
          if (!current || current.value !== p.before) { report("A rename target changed; preview again."); return; }
        }
        for (const p of preview) apply(p.uri, p.after);
        setPreview([]);
      })().catch(e => report(String(e)));
    }}>Apply to buffers</button><button onClick={() => setPreview([])}>Discard</button></>}
    <details><summary>Diagnostics ({diagnostics.length})</summary>
      {!diagnostics.length && <p>No diagnostics received.</p>}
      {diagnostics.map((d, i) => <button key={i} onClick={() => open(d.uri)}>{pathOf(d.uri)}:{d.line + 1} {d.message}</button>)}
    </details>
    <button disabled={!connected} onClick={() => run(async () => setTargets(await feature("tests.discover", { language })))}>Discover tests</button>
    {targets?.partial && <p>Test discovery is partial.</p>}
    {targets?.targets.map(t => <button key={t.id} onClick={() => run(async () => {
      if (testStream) cancel(testStream); setOutput("");
      const started = await feature("tests.run", { targetId: t.id });
      if (!mounted.current) cancel(started.stream); else setTestStream(started.stream);
    })}>{t.label}</button>)}
    {testStream && <button onClick={() => cancel(testStream)}>Cancel test</button>}<pre>{output}</pre>
    <label>Debug program (workspace relative)<input value={program} onChange={e => setProgram(e.target.value)} /></label>
    <label>Breakpoint line<input type="number" min={1} value={line} onChange={e => setLine(Number(e.target.value))} /></label>
    <button disabled={!connected || !program || !!debug} onClick={() => run(async () => {
      const started = await feature("debug.start", { language, program: uri, line });
      if (!mounted.current) cancel(started.stream); else setDebug(started.stream);
    })}>Start debug</button>
    {(["continue", "next", "stackTrace", "scopes", "variables", "disconnect"] as const).map(c =>
      <button key={c} disabled={!debug} onClick={() => run(() => debugCommand(c))}>{c}</button>)}
    <pre>{result}</pre>
  </div>;
}
