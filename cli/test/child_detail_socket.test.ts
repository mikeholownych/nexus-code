import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { SessionSocketServer } from "../src/session_socket.js";
import { readDescriptor } from "../src/core/socket_files.js";

test("DX3 socket sends child details only to the controller", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dx3-"));
  const forwarded: string[] = [];
  const server = new SessionSocketServer({ dir, session: {
    async handleLine(line) { forwarded.push(line); },
    attachSnapshot: () => ({ common: [], controller: [] }),
    socketMayDriveTurns: () => true,
  } });
  const sockets: net.Socket[] = [];
  try {
    const info = await server.listen();
    const token = readDescriptor(info.descriptor).token;
    async function attach(role: "control" | "observe") {
      const socket = net.connect(info.socket);
      sockets.push(socket);
      await once(socket, "connect");
      const lines: string[] = [];
      const reader = createInterface({ input: socket });
      reader.on("line", line => lines.push(line));
      socket.write(JSON.stringify({ v: 1, type: "attach", id: "a", role, token }) + "\n");
      async function waitFor(predicate: () => boolean) {
        const deadline = Date.now() + 3000;
        while (!predicate()) {
          if (Date.now() > deadline) throw new Error("Socket response timed out");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      await waitFor(() => lines.length > 0);
      return { socket, lines, waitFor };
    }
    const control = await attach("control");
    const observe = await attach("observe");
    const key = { session: "s", parent: "p", child: "e1" };
    control.socket.write(JSON.stringify({ v: 1, type: "child.subscribe", key }) + "\n");
    await control.waitFor(() => forwarded.length === 1);
    assert.equal(JSON.parse(forwarded[0]).type, "child.subscribe");
    observe.socket.write(JSON.stringify({ v: 1, type: "child.subscribe", key }) + "\n");
    await observe.waitFor(() => observe.lines.some(l => l.includes("NOT_CONTROLLER")));
    assert.equal(forwarded.length, 1);
    server.broadcast('{"v":1,"type":"child.detail","event":{"text":"private"}}\n', true);
    server.broadcast('{"v":1,"type":"notice","text":"marker"}\n');
    await observe.waitFor(() => observe.lines.some(l => l.includes("marker")));
    await control.waitFor(() => control.lines.some(l => l.includes("private")));
    assert.ok(!observe.lines.some(l => l.includes("private")));
  } finally {
    for (const socket of sockets) socket.destroy();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
