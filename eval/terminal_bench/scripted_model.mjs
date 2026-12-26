// A stand-in model for testing the benchmark without paying for one. It runs the command a self-test task names (line
// `SCRIPTED-COMMAND: ...`) through whichever shell tool the agent offers, then stops. It is not a benchmark result.
import http from "node:http";

const SHELL_TOOLS = /(^|_|\b)(run_command|shell|bash|execute_command|terminal)$/;
const USAGE = { prompt_tokens: 1_000, completion_tokens: 20, total_tokens: 1_020 };

const textOf = (message) => typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join("\n");

export function scriptedReply({ messages, tools = [] }) {
  const command = messages.filter((m) => m.role === "user").map((m) => /^\s*SCRIPTED-COMMAND: (.+)$/m.exec(textOf(m))?.[1]).find(Boolean);
  const shell = tools.map((t) => t.function?.name).find((name) => SHELL_TOOLS.test(name ?? ""));
  if (!command || !shell || messages.some((m) => m.role === "tool")) return { content: "Done." };
  return { tool_calls: [{ index: 0, id: "call_scripted", type: "function", function: { name: shell, arguments: JSON.stringify({ command: command.trim() }) } }] };
}

export async function startScriptedModel() {
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    const reply = scriptedReply(request);
    const finish = reply.tool_calls ? "tool_calls" : "stop";
    const base = { id: "scripted", model: request.model, provider: "scripted" };
    if (!request.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: null, ...reply }, finish_reason: finish }], usage: USAGE }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event) => res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...event })}\n\n`);
    send({ choices: [{ index: 0, delta: { role: "assistant", ...reply }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
    send({ choices: [], usage: USAGE });
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}
