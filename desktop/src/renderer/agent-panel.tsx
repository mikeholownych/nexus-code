import { useEffect, useRef, useState } from "react";
import { feature, listen, ack, cancel, newId, pathOf } from "./api.js";
import type { Attachment, DecisionScope } from "../contracts/agent.js";
import type { Output } from "../contracts/protocol.js";
import { DiffEditor } from "./editor.js";

type BufferView = { uri: string; revision: string; value: string; text: string };
type Event = { type: string; turnId: string; [key: string]: unknown };
type Approval = Event & DecisionScope;
type Receipt = Output<"agent.inspectReceipt">;
type Gate = Output<"agent.gate">;
function diffSides(patch: string): { before: string; after: string } | null {
  const before: string[] = [], after: string[] = [];
  let hunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@ ")) { hunk = true; before.push(line); after.push(line); }
    else if (hunk && line.startsWith(" ")) { before.push(line.slice(1)); after.push(line.slice(1)); }
    else if (hunk && line.startsWith("-")) before.push(line.slice(1));
    else if (hunk && line.startsWith("+")) after.push(line.slice(1));
  }
  return hunk ? { before: before.join("\n"), after: after.join("\n") } : null;
}
const show = (v: unknown) => typeof v === "string" ? v : v == null ? "Unknown" : String(v);

function VerifyPanel({ disabled, report }: { disabled: boolean; report(s: string): void }) {
  const [language, setLanguage] = useState<"typescript" | "rust">("typescript");
  const [targets, setTargets] = useState<Output<"tests.discover">["targets"]>([]);
  const [target, setTarget] = useState("");
  const [output, setOutput] = useState("");
  const [status, setStatus] = useState("Not run");
  const stream = useRef<{ id: string; off: () => void } | null>(null);
  const starting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => () => {
    mounted.current = false;
    const s = stream.current; stream.current = null;
    if (s) { s.off(); cancel(s.id); }
  }, []);
  async function discover() {
    try {
      const r = await feature("tests.discover", { language });
      setTargets(r.targets); setTarget(""); setStatus(r.partial ? "Discovery is partial" : "Targets discovered");
    } catch (e) { report(String(e)); }
  }
  async function run() {
    if (stream.current || starting.current || !target) return;
    starting.current = true;
    setOutput(""); setStatus("Starting");
    try {
      const r = await feature("tests.run", { targetId: target });
      if (!mounted.current) { cancel(r.stream); return; }
      const s = { id: r.stream, off: () => {} }, decoder = new TextDecoder();
      stream.current = s; setStatus("Running");
      s.off = listen(r.stream, ({ data, terminal }) => {
        if (data) {
          ack(r.stream, data);
          const text = decoder.decode(data, { stream: true });
          setOutput(v => (v + text).slice(-16000));
        } else {
          s.off(); if (stream.current === s) stream.current = null;
          setStatus(terminal === "complete" ? "Test process passed; refresh the gate for receipt status" : "Test failed or stopped");
        }
      });
    } catch (e) { setStatus("Unavailable"); report(String(e)); }
    finally { starting.current = false; }
  }
  return <section className="card"><h3>Verify with a test target</h3>
    <label>Language<select value={language} disabled={disabled} onChange={e => {
      setLanguage(e.target.value as typeof language); setTargets([]); setTarget("");
    }}><option value="typescript">TypeScript</option><option value="rust">Rust</option></select></label>
    <button disabled={disabled} onClick={() => void discover()}>Discover targets</button>
    <label>Target<select disabled={disabled} value={target} onChange={e => setTarget(e.target.value)}>
      <option value="">Select a target</option>{targets.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
    </select></label>
    <button disabled={disabled || !target || !!stream.current} onClick={() => void run()}>Run selected test</button>
    {stream.current && <button onClick={() => { if (stream.current) cancel(stream.current.id); }}>Stop test</button>}
    <p role="status">{status}</p><pre>{output}</pre>
  </section>;
}

export function AgentPanel({ connected, root, host, documents, report }: {
  connected: boolean; root: string; host: string; documents: Record<string, BufferView>; report(s: string): void;
}) {
  const [info, setInfo] = useState<Output<"agent.info">>();
  const [catalog, setCatalog] = useState<Output<"agent.models">>();
  const [route, setRoute] = useState("");
  const [session, setSession] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [intent, setIntent] = useState<"plan" | "execute" | "verify">("plan");
  const [prompt, setPrompt] = useState("");
  const [files, setFiles] = useState<Attachment[]>([]);
  const [query, setQuery] = useState("");
  const [choices, setChoices] = useState<Output<"fs.find">["entries"]>([]);
  const [picker, setPicker] = useState(false);
  const [events, setEvents] = useState<Event[]>([]);
  const [approval, setApproval] = useState<Approval>();
  const [waiverReason, setWaiverReason] = useState("");
  const [waiverReview, setWaiverReview] = useState<{ reviewId: string; expiresAt: number }>();
  const [turn, setTurn] = useState("");
  const [receipt, setReceipt] = useState<Receipt>();
  const [gate, setGate] = useState<Gate>();
  const [exportText, setExportText] = useState("");
  const [preview, setPreview] = useState<Event>();
  const [busy, setBusy] = useState(false);
  const [inspect, setInspect] = useState(false);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [child, setChild] = useState<{ title: string; events: Event[]; lost: boolean; decisions: Record<string, string> }>();
  const childStream = useRef<{ stream: string; off: () => void } | null>(null);
  const childRequest = useRef(0);
  const childFocus = useRef<HTMLElement | null>(null);
  const childPanel = useRef<HTMLElement | null>(null);
  const active = useRef<{ turn: string; stream: string; off: () => void } | null>(null);
  const submitting = useRef(false);
  const draftKey = "nexus.agent.draft:" + host + ":" + root;
  const run = async (fn: () => Promise<void>) => { try { await fn(); } catch (e) { report(e instanceof Error ? e.message : "Agent unavailable"); } };
  const refresh = async () => { setInfo(await feature("agent.info", {})); };
  useEffect(() => {
    submitting.current = false; setBusy(false);
    setFiles([]); setEvents([]); setApproval(undefined); setTurn(""); setReceipt(undefined); setGate(undefined);
    setCatalog(undefined); setInfo(undefined); setPreview(undefined); setExportText(""); setInspect(false);
    try { setPrompt(localStorage.getItem(draftKey) ?? ""); } catch { setPrompt(""); }
    if (connected) void run(refresh);
    return () => {
      childRequest.current++;
      const c = childStream.current; childStream.current = null;
      if (c) { c.off(); cancel(c.stream); }
      const a = active.current; active.current = null;
      if (a) { a.off(); cancel(a.stream); }
    };
    // Workspace identity owns all outstanding actions.
  }, [connected, root, host]);
  useEffect(() => {
    try { if (connected) localStorage.setItem(draftKey, prompt); } catch { /* storage unavailable */ }
  }, [prompt, draftKey, connected]);
  useEffect(() => {
    if (!picker || !connected) return;
    let live = true;
    const timer = setTimeout(() => {
      void feature("fs.find", { query }).then(r => { if (live) setChoices(r.entries.filter(e => !e.directory)); })
        .catch(() => { if (live) setChoices([]); });
    }, 150);
    return () => { live = false; clearTimeout(timer); };
  }, [picker, query, connected]);
  useEffect(() => {
    if (!active.current) return;
    const changed = files.some(f => {
      const d = documents[f.uri];
      return d && (d.revision !== f.revision || (d.value !== d.text) !== f.unsaved || (f.unsaved && d.value !== f.selection));
    });
    if (changed) {
      const a = active.current;
      setApproval(undefined);
      void feature("agent.stop", { turnId: a.turn }).catch(() => cancel(a.stream));
      report("Attached buffer changed; turn stopped.");
    }
  }, [documents, files, report]);
  async function attach(uri: string) {
    if (files.some(f => f.uri === uri) || files.length >= 32) return;
    const d = await feature("fs.document", { uri });
    const local = documents[uri];
    if (local && local.revision !== d.revision) throw new Error("Buffer revision is stale");
    const unsaved = !!local && local.value !== local.text;
    if (unsaved && local.value.length > 16000) throw new Error("Unsaved attachment exceeds preview limit");
    setFiles(f => [...f, { uri, revision: d.revision, unsaved, ...(unsaved ? { selection: local.value } : {}) }]);
    setPicker(false);
  }
  async function submit() {
    if (submitting.current || active.current || !prompt.trim()) return;
    submitting.current = true; setBusy(true);
    try {
      const result = await feature("agent.submit", { intent, prompt, files, operationId: newId() });
      setEvents([]); setApproval(undefined); setTurn(result.turnId); setReceipt(undefined); setGate(undefined); setPrompt("");
      const a = { turn: result.turnId, stream: result.stream, off: () => {} };
      active.current = a;
      a.off = listen(result.stream, ({ data, terminal }) => {
        if (data) {
          ack(result.stream, data);
          try {
            const e = JSON.parse(new TextDecoder().decode(data)) as Event;
            if (e.turnId !== result.turnId) return;
            setEvents(old => [...old.slice(-199), e]);
            if (e.type === "approval") { setWaiverReview(undefined); setWaiverReason(""); setApproval(e as Approval); }
            if (e.type === "result" || e.type === "error") setApproval(undefined);
          } catch { report("Invalid agent event; refresh session."); }
        } else {
          a.off(); if (active.current === a) active.current = null;
          setApproval(undefined); setBusy(false);
          if (terminal !== "complete") report("Agent stream ended; results may be incomplete.");
          void run(refresh);
        }
      });
    } finally { submitting.current = false; if (!active.current) setBusy(false); }
  }
  function closeChild() {
    childRequest.current++;
    const c = childStream.current; childStream.current = null;
    if (c) { c.off(); cancel(c.stream); }
    setChild(undefined); requestAnimationFrame(() => childFocus.current?.focus());
  }
  async function inspectChild(e: Event) {
    const request = ++childRequest.current;
    const old = childStream.current;
    if (old) { old.off(); cancel(old.stream); childStream.current = null; }
    childFocus.current = document.activeElement as HTMLElement;
    const title = show(e.profile) + " · " + show(e.call_id);
    try {
      const r = await feature("agent.childOpen", { turnId: e.turnId, callId: String(e.call_id) });
      if (request !== childRequest.current) { cancel(r.stream); return; }
      const c = { stream: r.stream, off: () => {} };
      childStream.current = c;
      setChild({ title, events: [], lost: false, decisions: {} });
      requestAnimationFrame(() => childPanel.current?.focus());
      c.off = listen(r.stream, ({ data, terminal }) => {
        if (childStream.current !== c) return;
        if (!data) {
          c.off(); childStream.current = null;
          if (terminal !== "complete") setChild(v => v && ({ ...v, lost: true }));
          return;
        }
        ack(r.stream, data);
        try {
          const value = JSON.parse(new TextDecoder().decode(data)) as Event;
          setChild(v => {
            if (!v) return v;
            if (value.type === "gap") return { ...v, lost: true };
            if (value.type === "snapshot") return { ...v, events: [], lost: v.lost || value.lost === true,
              decisions: (value.decisions ?? {}) as Record<string, string> };
            if (value.type === "event") return { ...v, events: [...v.events.slice(-127), value] };
            return v;
          });
        } catch { setChild(v => v && ({ ...v, lost: true })); }
      });
    } catch {
      if (request !== childRequest.current) return;
      const d = await feature("agent.child", { turnId: e.turnId, callId: String(e.call_id) });
      if (request !== childRequest.current) return;
      setChild({ title: title + " · " + d.status + " (summary only)", lost: true, decisions: {},
        events: [{ type: "summary", turnId: e.turnId, inputs: d.inputs, output: d.output, effectsUnknown: d.effectsUnknown }] });
      requestAnimationFrame(() => childPanel.current?.focus());
    }
  }
  async function answer(decision: "approve" | "deny") {
    const a = approval; if (!a) return;
    setApproval(undefined);
    await feature("agent.answer", { turnId: a.turnId, requestId: a.requestId, actionDigest: a.actionDigest, decision });
  }
  async function requestWaiver() {
    const a = approval; if (!a || !waiverReason.trim()) return;
    const result = await feature("agent.waiver", { turnId: a.turnId, requestId: a.requestId, actionDigest: a.actionDigest, reason: waiverReason });
    setWaiverReview(result);
  }
  async function decideWaiver(decision: "grant" | "deny") {
    const a = approval; if (!a || !waiverReview) return;
    const result = await feature("agent.waiverDecide", { turnId: a.turnId, requestId: a.requestId, actionDigest: a.actionDigest,
      reviewId: waiverReview.reviewId, decision });
    setApproval(undefined); setWaiverReview(undefined); setWaiverReason("");
    report("Waiver " + result.decision + " · Receipt " + result.receiptId);
  }
  const children = events.filter(e => e.type === "tool.start" && e.tool === "spawn_subagent");
  const review = approval?.review as { kind?: string; before?: string | null; after?: string | null; patch?: string | null; command?: string | null; text?: string | null; script?: string | null; detail?: string | null; truncated?: boolean } | undefined;
  const usage = [...events].reverse().find(e => e.type === "result")?.usage as Record<string, unknown> | undefined;
  return <div className="agentPanel">
    <h2>Agent</h2><small>Host: {host}</small>
    <label>Session<select value={session || info?.session || ""} disabled={!connected || busy} onChange={e => setSession(e.target.value)}>
      <option value="">Current session</option>{info?.sessions.map(s => <option key={s} value={s}>{s}</option>)}</select></label>
    <button disabled={!connected || busy || !session} onClick={() => void run(async () => {
      await feature("agent.restore", { session }); await refresh(); setEvents([]); setApproval(undefined);
    })}>Restore session</button>
    <label>Saved session ID<input value={sessionId} onChange={e => setSessionId(e.target.value)} maxLength={96} /></label>
    <button disabled={!connected || busy || !/^[\w-]{1,96}$/.test(sessionId)} onClick={() => void run(async () => {
      await feature("agent.restore", { session: sessionId }); await refresh(); setEvents([]);
    })}>Restore by ID</button>
    <p>Model: {info?.model ?? "Unknown"} · Route: {info?.route ? info.route.provider + "/" + info.route.model : "Unknown"}</p>
    <p>Context: {info?.contextTokens ?? "Unknown"} / {info?.contextLimit ?? "Unknown"}</p>
    <p>Limit: {info?.steps ?? "Unknown"} steps · {info?.minutes ?? "Unknown"} minutes</p>
    <details><summary>Role routes</summary>{info?.routes.map(r => <p key={r.role}>
      {r.role}: {r.model ? (r.provider ? r.provider + "/" : "") + r.model : "Unknown or unconfigured"}
      {r.revision && " · " + r.revision}</p>)}</details>
    <button disabled={!connected || busy} onClick={() => void run(async () => {
      const c = await feature("agent.models", {}); setCatalog(c); setRoute("");
    })}>Refresh model list</button>
    {catalog && <><button disabled={busy} onClick={() => void run(async () => {
      await feature("agent.resetRoute", {}); setCatalog(undefined); setRoute(""); await refresh();
    })}>Reset route to host default</button><label>Model route<select value={route} onChange={e => setRoute(e.target.value)}>
      <option value="">Select route</option>{catalog.models.map((m, i) => <option key={i} value={String(i)}>{m.provider} / {m.model}</option>)}
    </select></label><button disabled={busy || route === ""} onClick={() => void run(async () => {
      await feature("agent.route", catalog.models[Number(route)]); await refresh();
    })}>Apply route</button>{catalog.stale && <p>Some model entries may be stale or incomplete. Only current providers can be selected.</p>}</>}
    {!!info?.history.length && <details><summary>Restored history</summary>{info.history.map((h, i) => <p key={i}><b>{h.role}</b> {h.text}</p>)}</details>}
    <label>Intent<select value={intent} disabled={busy} onChange={e => setIntent(e.target.value as typeof intent)}>
      <option value="plan">Plan</option><option value="execute" disabled={!info?.execution}>Execute</option><option value="verify">Verify</option>
    </select></label>
    {intent === "verify" && <VerifyPanel disabled={!connected || busy} report={report} />}
    <small>Changing intent may restart the sidecar and restore the session. Verify inspects evidence; refresh the gate for current status.</small>
    <div className="actions"><button disabled={!connected || busy} onClick={() => setPicker(!picker)}>Attach context</button></div>
    {picker && <div className="card"><label>Find files<input value={query} onChange={e => setQuery(e.target.value)} /></label>
      {choices.map(c => <button key={c.uri} onClick={() => void run(() => attach(c.uri))}>{c.name}</button>)}
      <button onClick={() => setPicker(false)}>Close picker</button></div>}
    {files.map(f => <div className="card" key={f.uri}><strong>{pathOf(f.uri)} · {f.unsaved ? "Unsaved" : "Saved"}</strong>
      <small>Revision {f.revision.slice(0, 12)}</small>
      <button onClick={() => void run(async () => {
        const doc = await feature("fs.document", { uri: f.uri });
        if (doc.revision !== f.revision) throw new Error("Attachment changed");
        setPreview({ type: "context", turnId: "", preview: f.selection ?? doc.text.slice(0, 16000), path: pathOf(f.uri) });
      })}>Preview</button><button disabled={busy} onClick={() => setFiles(v => v.filter(x => x !== f))}>Remove</button></div>)}
    <form onSubmit={e => { e.preventDefault(); void run(submit); }}>
      <label>Message to {host}<textarea value={prompt} maxLength={65536} onChange={e => { setPrompt(e.target.value); if (/(^|\s)@$/.test(e.target.value)) setPicker(true); }} /></label>
      <button disabled={!connected || busy || !prompt.trim()}>Send {intent}</button>
      {busy && <button type="button" onClick={() => void run(async () => {
        if (active.current) { setApproval(undefined); await feature("agent.stop", { turnId: active.current.turn }); }
      })}>Stop</button>}
    </form>
    {approval && <div className="card" role="alert"><h3>Review action</h3>
      <p>{host} · {show(approval.tool)} · {show(approval.target)}</p>
      <small>Workspace {info?.scope.workspaceId} · Generation {info?.scope.generation}</small>
      <small>Turn {approval.turnId} · Request {approval.requestId} · {show(approval.policy)}</small>
      <small>Action {approval.actionDigest}</small>
      {review?.kind === "change" && review.after !== null ? <div className="changeCompare">
        <DiffEditor before={review.before ?? ""} after={review.after ?? ""} inline={false} /></div> :
        <pre>{review?.patch ?? review?.command ?? review?.text ?? show(approval.preview)}</pre>}
      {review?.script && <details><summary>Verifier script</summary><pre>{review.script}</pre></details>}
      {review?.detail && <p>{review.detail}</p>}
      {review?.truncated && <p>Preview truncated</p>}
      <button onClick={() => void run(() => answer("approve"))}>Approve once</button>
      <button onClick={() => void run(() => answer("deny"))}>Deny</button>
      {approval.waiverAvailable === true ? <section aria-label="Scoped waiver">
        {waiverReview ? <><p>Review {waiverReview.reviewId} for this action only.</p>
          <button onClick={() => void run(() => decideWaiver("grant"))}>Grant waiver once</button>
          <button onClick={() => void run(() => decideWaiver("deny"))}>Deny waiver</button></> :
          <><label>Waiver reason<input value={waiverReason} maxLength={1024} onChange={e => setWaiverReason(e.target.value)} /></label>
          <button disabled={!waiverReason.trim()} onClick={() => void run(requestWaiver)}>Request waiver review</button></>}
      </section> : <p>Scoped waiver unavailable</p>}
    </div>}
    <p>Usage: input {show(usage?.inputTokens)} · output {show(usage?.outputTokens)} · USD {show(usage?.costUsd)}</p>
    {!!children.length && <details><summary>Child agents ({children.length})</summary>{children.map((c, i) =>
      <div key={i}><p>Parent {c.turnId} → {show(c.call_id)} · {show(c.profile)} · {show(c.subject)}</p>
        <button onClick={() => void run(() => inspectChild(c))}>Inspect child</button></div>)}</details>}
    {child && <section className="card childInspect" tabIndex={-1} ref={childPanel} aria-label="Child agent details"
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); closeChild(); } }}>
      <h3>{child.title}</h3>{child.lost && <p role="status">History may be incomplete</p>}
      {Object.entries(child.decisions).map(([k, v]) => <p key={k}><b>{k}</b> {v}</p>)}
      <ol className="timeline">{child.events.map((e, i) => <li key={i}>{show(e.kind ?? e.type)} · {show(e.text ?? e.output)}</li>)}</ol>
      <button onClick={closeChild}>Close child details</button>
    </section>}
    <h3>Ordered timeline</h3><ol className="timeline">{events.map((e, i) => <li key={i}>
      <button onClick={() => setExpanded(v => v.includes(String(i)) ? v.filter(x => x !== String(i)) : [...v, String(i)])}>{e.type}</button>
      {expanded.includes(String(i)) && <pre>{JSON.stringify(e, null, 2)}</pre>}
      {e.type === "file.diff" && typeof e.hunkId === "string" && <button onClick={() => void run(async () => {
        const h = await feature("agent.hunk", { turnId: e.turnId, hunkId: e.hunkId as string });
        setPreview({ type: "file.diff", turnId: e.turnId, ...h });
      })}>Review change</button>}
    </li>)}</ol>
    <button disabled={!turn || busy} onClick={() => void run(async () => { setReceipt(await feature("agent.inspectReceipt", { turnId: turn })); setInspect(true); })}>Inspect receipt</button>
    <button disabled={!connected || busy} onClick={() => void run(async () => { setGate(await feature("agent.gate", {})); setInspect(true); })}>Refresh current gate</button>
    {inspect && <div className="overlay"><section className="dialog" role="dialog" aria-modal="true" aria-label="Verification inspector">
      <h2>Verification receipt</h2>
      {receipt && <><p>Turn {receipt.turnId} · Receipt {show(receipt.receiptId)}</p>
        <p>Execution: {receipt.execution}</p><p>Outcome: {receipt.outcome}</p>
        <p>Verifier: {show(receipt.verifier)} · Timestamp: {show(receipt.timestamp)}</p>
        <p>Workspace {receipt.scope.workspaceId} · Generation {receipt.scope.generation}</p>
        <p>Gate at capture: {receipt.gateValid === null ? "Unknown" : receipt.gateValid ? "HMAC-SHA256 match" : "Not current"} · HEAD {show(receipt.head)} · Tree {show(receipt.tree)} · Digest {show(receipt.gateDigest)}</p>
        <p>Flight chain: {receipt.chain}</p>{receipt.sections.map((s, i) => <details key={i}><summary>{s.title}</summary>
          {s.rows.map(([k, v], j) => <p key={j}><b>{k}</b> {v}</p>)}</details>)}</>}
      <h3>Current gate</h3>{gate ? <p>{gate.valid ? "Authenticated match" : "Not current"} · {gate.reason} · HEAD {show(gate.head)} · Tree {show(gate.tree)} · Receipt digest {show(gate.receiptDigest)} · {gate.checkedAt}</p> : <p>Not refreshed</p>}
      <button onClick={() => void run(async () => setGate(await feature("agent.gate", {})))}>Refresh gate</button>
      {receipt && <button onClick={() => void run(async () => setExportText((await feature("agent.export", { turnId: receipt.turnId })).preview))}>Preview redacted export</button>}
      {exportText && <><pre>{exportText}</pre><button onClick={() => void run(async () => {
        const r = await window.nexusDesktop.exportEvidence(receipt!.turnId) as { ok: boolean };
        if (!r.ok) throw new Error("Export cancelled or unavailable"); report("Evidence exported");
      })}>Save bundle</button></>}
      <button onClick={() => { setInspect(false); setExportText(""); }}>Close</button>
    </section></div>}
    {preview && <div className="overlay"><section className="dialog" role="dialog" aria-modal="true" aria-label="Context or change preview">
      <h2>{preview.type === "context" ? "Context preview" : "Applied change preview"}</h2>
      <p>{show(preview.path)} · {preview.truncated ? "Truncated" : ""}</p>
      {preview.type === "file.diff" && <p>Applied revision {show(preview.revision)} · {preview.current ? "Current" : "Stale or unavailable"} · Digest {show(preview.digest)}</p>}
      {preview.type === "file.diff" && diffSides(show(preview.preview)) ?
        <div className="changeCompare"><DiffEditor {...diffSides(show(preview.preview))!} inline={false} /></div> :
        <pre>{show(preview.preview)}</pre>}<button onClick={() => setPreview(undefined)}>Close</button>
    </section></div>}
  </div>;
}
