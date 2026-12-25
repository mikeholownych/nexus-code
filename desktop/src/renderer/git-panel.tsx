import { useEffect, useRef, useState } from "react";
import type { Output } from "../contracts/protocol.js";
import { feature } from "./api.js";
import { DiffEditor } from "./editor.js";

type Inspection = Output<"git.inspect">;
type Patch = Output<"git.patch">;
import { hunks } from "../contracts/patch.js";
export function GitPanel({ report, open, switchWorktree, root }: { report(s: string): void; open(uriPath: string): void; switchWorktree(path: string): Promise<void>; root: string }) {
  const [info, setInfo] = useState<Inspection>();
  const [patch, setPatch] = useState<Patch>();
  const [name, setName] = useState("");
  const [staged, setStaged] = useState(false);
  const [selection, setSelection] = useState<Record<number, number[]>>({});
  const [inline, setInline] = useState(false);
  const [message, setMessage] = useState("");
  const [fileReview, setFileReview] = useState<Output<"fs.document">>();
  const reviewGeneration = useRef(0);
  const [loadingPatch, setLoadingPatch] = useState(false);
  const run = async (fn: () => Promise<void>) => { try { await fn(); } catch (e) { report(String(e)); } };
  const refresh = async () => {
    const generation = ++reviewGeneration.current;
    setPatch(undefined); setSelection({});
    const next = await feature("git.inspect", {});
    if (reviewGeneration.current === generation) setInfo(next);
  };
  useEffect(() => {
    reviewGeneration.current++;
    setInfo(undefined); setPatch(undefined); setName(""); setFileReview(undefined); setSelection({});
    void refresh().catch(e => report(String(e)));
    return () => { reviewGeneration.current++; };
  }, [root]);
  const review = async (file: string, index: boolean) => {
    const generation = ++reviewGeneration.current;
    setPatch(undefined); setSelection({}); setLoadingPatch(true);
    try {
      const next = await feature("git.patch", { path: file, staged: index });
      if (reviewGeneration.current === generation) { setName(file); setStaged(index); setPatch(next); }
    } finally { if (reviewGeneration.current === generation) setLoadingPatch(false); }
  };
  const parsed = hunks(patch?.patch ?? "");
  const current = parsed.hunks.flatMap(h => h.lines);
  const before = current.filter(s => s.startsWith(" ") || s.startsWith("-")).map(s => s.slice(1)).join("\n");
  const after = current.filter(s => s.startsWith(" ") || s.startsWith("+")).map(s => s.slice(1)).join("\n");
  return <div>
    <h2>Git</h2><button onClick={() => void run(refresh)}>Refresh repository</button>
    {info && <>
      <p>HEAD {info.head.slice(0, 12)} {info.partial && "· Partial results"}</p>
      <label>Linked worktrees<select defaultValue="" onChange={e => { if (e.target.value) void switchWorktree(e.target.value); }}>
        <option value="">Select worktree</option>{info.worktrees.map(w => <option key={w}>{w}</option>)}
      </select></label>
      <ul>{info.changes.map(c => <li key={c.path}><strong>{c.status}</strong> <button onClick={() => open(c.path)}>{c.path}</button>
        {c.status[1] === "M" || c.status[1] === "D" ? <button onClick={() => void run(() => review(c.path, false))}>Working diff</button> : null}
        {c.status[0] !== " " && c.status[0] !== "?" && <button onClick={() => void run(() => review(c.path, true))}>Staged diff</button>}
        {(c.status === "??" || /^(UU|AA|AU|UA|DU|UD|DD)$/.test(c.status)) &&
          <button onClick={() => void run(async () => {
            setFileReview(await feature("fs.document", { uri: root + c.path.split("/").map(encodeURIComponent).join("/") }));
          })}>{c.status === "??" ? "Preview add" : "Review resolution"}</button>}
      </li>)}</ul>
      <form onSubmit={e => { e.preventDefault(); void run(async () => {
        if (!confirm("Commit the currently staged changes?")) return;
        await feature("git.commit", { message, head: info.head, index: info.index }); setMessage(""); await refresh(); report("Commit created");
      }); }}><label>Commit message<input required value={message} onChange={e => setMessage(e.target.value)} /></label><button>Commit staged changes</button></form>
      <details><summary>History</summary><ul>{info.history.map(c => <li key={c.hash}>{c.hash.slice(0, 8)} {c.subject}</li>)}</ul></details>
    </>}
    {fileReview && <div className="review" role="dialog" aria-label="Review file for staging">
      <h3>Stage file: {fileReview.uri.split("/").slice(3).map(decodeURIComponent).join("/")}</h3>
      <pre>{fileReview.text}</pre>
      <button disabled={!info} onClick={() => void run(async () => {
        if (!info || !confirm("Stage the displayed file?")) return;
        await feature("git.stageFile", { uri: fileReview.uri, revision: fileReview.revision, head: info.head, index: info.index });
        setFileReview(undefined); await refresh(); report("File staged");
      })}>Stage file</button>
      <button onClick={() => { open(fileReview.uri.split("/").slice(3).map(decodeURIComponent).join("/")); setFileReview(undefined); }}>Edit file</button>
      <button onClick={() => setFileReview(undefined)}>Close</button>
    </div>}
    {loadingPatch && <p role="status">Loading reviewed diff…</p>}
    {patch && <div className="review">
      <button onClick={() => setPatch(undefined)}>Close review</button><h3>{name} · {staged ? "HEAD → index" : "Index → working tree"}</h3>
      {patch.partial && <p role="alert">Diff truncated; staging disabled.</p>}
      <button onClick={() => setInline(!inline)}>{inline ? "Side by side" : "Inline"}</button>
      <DiffEditor before={before} after={after} inline={inline} />
      {parsed.hunks.map((h, n) => <fieldset key={n}><legend>{h.header}</legend>
        {h.lines.map((line, i) => <label className="patchLine" key={i}>
          {/^[+-]/.test(line) && <input type="checkbox" checked={(selection[n] ?? []).includes(i)} onChange={e => setSelection(s => ({
            ...s, [n]: e.target.checked ? [...(s[n] ?? []), i] : (s[n] ?? []).filter(x => x !== i)
          }))} />}<code>{line}</code></label>)}
        <button disabled={patch.partial || !(selection[n]?.length)} onClick={() => void run(async () => {
          await feature("git.stage", { path: name, hunk: n, lines: selection[n], head: patch.head, index: patch.index, patchDigest: patch.patchDigest, reverse: staged });
          await refresh(); report(staged ? "Selection unstaged" : "Selection staged");
        })}>{staged ? "Unstage selection" : "Stage selection"}</button>
      </fieldset>)}
    </div>}
  </div>;
}
