// Deterministic LSP/DAP peer for host bridge integration tests.
let input = Buffer.alloc(0), opened = "";
function send(value) {
  const body = Buffer.from(JSON.stringify(value));
  process.stdout.write(Buffer.concat([Buffer.from("Content-Length: " + body.length + "\r\n\r\n"), body]));
}
process.stdin.on("data", chunk => {
  input = Buffer.concat([input, chunk]);
  while (true) {
    const end = input.indexOf("\r\n\r\n");
    if (end < 0) return;
    const size = Number(/Content-Length: (\d+)/i.exec(input.subarray(0, end).toString())?.[1]);
    if (input.length < end + 4 + size) return;
    const msg = JSON.parse(input.subarray(end + 4, end + 4 + size).toString());
    input = input.subarray(end + 4 + size);
    if (msg.type === "request") {
      const body = msg.command === "stackTrace" ? { stackFrames: [{ id: 7 }] } :
        msg.command === "scopes" ? { scopes: [{ variablesReference: 9 }] } :
        msg.command === "variables" ? { variables: [{ name: "value", value: "42" }] } : {};
      send({ seq: 1, type: "response", request_seq: msg.seq, success: true, command: msg.command, body });
      if (msg.command === "launch") send({ seq: 2, type: "event", event: "initialized" });
      if (msg.command === "configurationDone") send({ seq: 2, type: "event", event: "stopped", body: { threadId: 1 } });
    } else if (msg.method === "textDocument/didOpen") opened = msg.params.textDocument.uri;
    else if ("id" in msg) {
      let result = {};
      if (msg.method === "textDocument/definition") result = { uri: opened, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };
      if (msg.method === "textDocument/hover") result = { contents: "fixture" };
      if (msg.method === "textDocument/rename") result = { changes: { [opened]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: msg.params.newName }] } };
      send({ jsonrpc: "2.0", id: msg.id, result });
    }
  }
});
