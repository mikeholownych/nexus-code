import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { ack, feature, listen } from "./api.js";

export function TerminalPane({ stream, visible }: { stream: string; visible: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const term = new Terminal({ fontSize: 13, scrollback: 3000, theme: { background: "#0d0f12" }, screenReaderMode: true });
    const fit = new FitAddon(); term.loadAddon(fit); term.open(ref.current!);
    const resize = () => {
      if (!ref.current?.offsetWidth || !ref.current.offsetHeight) return;
      fit.fit();
      void feature("pty.resize", { stream, rows: term.rows, cols: term.cols }).catch(() => {});
    };
    const observer = new ResizeObserver(resize); observer.observe(ref.current!); resize();
    const input = term.onData(data => { void feature("pty.input", { stream, data }).catch(() => {}); });
    const off = listen(stream, ({ data, terminal }) => {
      if (data) term.write(data, () => ack(stream, data));
      else term.write("\r\n[" + (terminal ?? "closed") + "]\r\n");
    });
    return () => { off(); observer.disconnect(); input.dispose(); term.dispose(); };
  }, [stream]);
  return <div className="terminalPane" ref={ref} hidden={!visible} />;
}
