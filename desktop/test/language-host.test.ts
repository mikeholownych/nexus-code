import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { Workspace } from "../src/host/workspace.js";
import { Files } from "../src/host/files.js";
import { Tools } from "../src/host/agents.js";
import { StreamRegistry } from "../src/contracts/streams.js";
import { workspaceUri } from "../src/contracts/uri.js";

test("language navigation, rename preview and debug inspection stay on the host", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-language-"));
  const workspace = await Workspace.open(dir, true);
  const files = new Files(workspace), streams = new StreamRegistry(() => {});
  const command = { exe: process.execPath, args: [path.resolve("test/fixtures/tool-adapter.mjs")] };
  const tools = new Tools(workspace, files, streams, { typescript: command, rust: command, jsDebug: command, rustDebug: command });
  try {
    for (const language of ["typescript", "rust"] as const) {
      const name = language === "rust" ? "main.rs" : "main.ts";
      await fs.writeFile(path.join(dir, name), "x");
      const uri = workspaceUri(workspace.scope.workspaceId, [name]);
      const server = await tools.language(language);
      await tools.languageCall(server.stream, "textDocument/didOpen", { uri, version: 1 });
      const position = { line: 0, character: 0 };
      const definition = await tools.languageCall(server.stream, "textDocument/definition", { uri, position });
      assert.equal((definition.result as { uri: string }).uri, uri);
      const rename = await tools.languageCall(server.stream, "textDocument/rename", { uri, position, newName: "y" });
      assert.ok((rename.result as { changes: Record<string, unknown> }).changes[uri]);
      assert.equal(await fs.readFile(path.join(dir, name), "utf8"), "x");
      const debug = await tools.debug(language, uri, 1);
      const stack = await tools.debugCall(debug.stream, "stackTrace", { threadId: 1 });
      assert.equal((stack.result as { stackFrames: { id: number }[] }).stackFrames[0].id, 7);
      const scopes = await tools.debugCall(debug.stream, "scopes", { frameId: 7 });
      const ref = (scopes.result as { scopes: { variablesReference: number }[] }).scopes[0].variablesReference;
      const vars = await tools.debugCall(debug.stream, "variables", { variablesReference: ref });
      assert.equal((vars.result as { variables: { value: string }[] }).variables[0].value, "42");
      await tools.debugCall(debug.stream, "disconnect", {});
    }
  } finally { tools.close(); streams.close(); await fs.rm(dir, { recursive: true, force: true }); }
});
