import { useEffect, useRef } from "react";
import * as monaco from "monaco-editor/editor/editor.api.js";
import "monaco-editor/languages/definitions/typescript/register.js";
import "monaco-editor/languages/definitions/javascript/register.js";
import "monaco-editor/languages/definitions/rust/register.js";
import { diffLines } from "diff";

(self as unknown as { MonacoEnvironment: { getWorker(): Worker } }).MonacoEnvironment = { getWorker: () => new Worker("./editor-worker.js") };
monaco.editor.defineTheme("nexus", { base: "vs-dark", inherit: true, rules: [], colors: {
  "editor.background": "#0D0F12", "editor.foreground": "#E6E8EC", "editorCursor.foreground": "#5E9EFF",
  "editor.selectionBackground": "#294771", "editorLineNumber.foreground": "#A0A8B4",
} });
export function restoreNewlines(original: string, edited: string): string {
  const normalize = (s: string) => s.replace(/\r\n|\r/g, "\n");
  if (normalize(original) === normalize(edited)) return original;
  const lines = original.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  const preferred = original.includes("\r\n") ? "\r\n" : original.includes("\r") ? "\r" : "\n";
  let index = 0, out = "";
  for (const part of diffLines(normalize(original), normalize(edited))) {
    const count = (part.value.match(/\n/g) ?? []).length + (part.value.endsWith("\n") ? 0 : 1);
    if (part.removed) { index += count; continue; }
    if (part.added) { out += part.value.replace(/\n/g, preferred); continue; }
    out += lines.slice(index, index + count).join(""); index += count;
  }
  return out;
}
export function languageFor(uri: string) {
  return /\.rs(?:$|:)/i.test(uri) ? "rust" : /\.[cm]?tsx?(?:$|:)/i.test(uri) ? "typescript" : /\.[cm]?jsx?(?:$|:)/i.test(uri) ? "javascript" : "plaintext";
}
export function disposeEditorModel(uri: string) {
  monaco.editor.getModel(monaco.Uri.parse("inmemory://nexus/" + encodeURIComponent(uri)))?.dispose();
}
export function Editor({ uri, value, onChange, onCursor }: {
  uri: string; value: string; onChange(value: string): void; onCursor?(line: number, column: number): void;
}) {
  const element = useRef<HTMLDivElement>(null), callbacks = useRef({ onChange, onCursor });
  callbacks.current = { onChange, onCursor };
  useEffect(() => {
    const modelUri = monaco.Uri.parse("inmemory://nexus/" + encodeURIComponent(uri));
    const model = monaco.editor.getModel(modelUri) ?? monaco.editor.createModel(value, languageFor(uri), modelUri);
    const editor = monaco.editor.create(element.current!, { model, theme: "nexus", automaticLayout: true,
      minimap: { enabled: false }, fontSize: 13, lineHeight: 20, accessibilitySupport: "auto", ariaLabel: "Source editor" });
    const change = model.onDidChangeContent(() => callbacks.current.onChange(model.getValue()));
    const cursor = editor.onDidChangeCursorPosition(e => callbacks.current.onCursor?.(e.position.lineNumber, e.position.column));
    return () => { change.dispose(); cursor.dispose(); editor.dispose(); };
    // A model retains edits while switching tabs and splits.
  }, [uri]);
  return <div className="editor" ref={element} />;
}
export function DiffEditor({ before, after, inline }: { before: string; after: string; inline: boolean }) {
  const element = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const a = monaco.editor.createModel(before, "plaintext"), b = monaco.editor.createModel(after, "plaintext");
    const editor = monaco.editor.createDiffEditor(element.current!, { theme: "nexus", automaticLayout: true, renderSideBySide: !inline, readOnly: true });
    editor.setModel({ original: a, modified: b });
    return () => { editor.dispose(); a.dispose(); b.dispose(); };
  }, [before, after, inline]);
  return <div className="editor" ref={element} />;
}
