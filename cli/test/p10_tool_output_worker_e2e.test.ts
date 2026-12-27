import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import "./helpers/leak_guard.js";
import { makeAgent, makeWorld } from "./helpers/tool_characterization.js";
import { startGateway } from "./helpers/fixtures.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CORE_BINARY = path.join(REPO_ROOT, "core", "target", "release", "harness-core");
const MODEL_RESULT_LIMIT = 32 * 1024;

test("V132-07: real Rust worker outputs stay bounded through sequential and parallel CLI dispatch", async (t) => {
  assert.ok(fs.existsSync(CORE_BINARY), `build the Rust worker before this test: ${CORE_BINARY}`);

  const tools = [
    { name: "git_diff", args: { staged: false } },
    { name: "list_dir", args: { path: ".", max_depth: 1 } },
    { name: "file_tree", args: { path: ".", max_depth: 1 } },
  ];

  const inspect = async (plan: Array<Array<{ name: string; args: Record<string, unknown> }>>) => {
    const world = makeWorld();
    t.after(() => world.close());
    fs.writeFileSync(path.join(world.repo, "a.txt"), `${"a deliberately large diff line\n".repeat(5_000)}`);
    // Short lines fill a read up to the last few bytes, so formatting added after the core measured it shows.
    fs.writeFileSync(path.join(world.repo, "short-lines.txt"), "x\n".repeat(5_000));
    for (let i = 0; i < 1_000; i++) {
      fs.writeFileSync(path.join(world.repo, `entry-${String(i).padStart(4, "0")}.txt`), "x\n");
    }

    const gateway = await startGateway((requestNumber) => requestNumber <= plan.length
      ? { kind: "tools", calls: plan[requestNumber - 1] }
      : { kind: "text", content: "Inspection complete." });
    t.after(() => gateway.close());
    const agent = makeAgent(world, {
      mode: "auto",
      fullAccess: true,
      config: {
        endpoint: gateway.url,
        maxSteps: 5,
        coreBinaryPath: CORE_BINARY,
        sandbox: "none",
      },
    });

    const turn = await agent.runTurn("Inspect the diff and directory structure.");
    assert.equal(turn.execution, "COMPLETED", JSON.stringify(turn));
    const outputs = new Map(agent.getMessages()
      .filter((message: any) => message.role === "tool")
      .map((message: any) => [message.name, String(message.content)]));
    return outputs;
  };

  const sequential = await inspect(tools.map((tool) => [tool]));
  const parallel = await inspect([tools]);
  const resultJson = (output: string) => output.slice(output.indexOf("\n{") >= 0 ? output.indexOf("\n{") + 1 : 0);
  const parsedResults = new Map<string, any>();

  for (const name of ["git_diff", "list_dir", "file_tree"]) {
    const sequentialOutput = sequential.get(name);
    const parallelOutput = parallel.get(name);
    assert.ok(sequentialOutput, `sequential ${name} output is present`);
    assert.ok(parallelOutput, `parallel ${name} output is present`);
    const sequentialBytes = Buffer.byteLength(sequentialOutput);
    const parallelBytes = Buffer.byteLength(parallelOutput);
    assert.ok(sequentialBytes <= MODEL_RESULT_LIMIT, `${name} sequential model-visible output is ${sequentialBytes} bytes`);
    assert.ok(parallelBytes <= MODEL_RESULT_LIMIT, `${name} parallel model-visible output is ${parallelBytes} bytes`);
    assert.equal(resultJson(sequentialOutput), resultJson(parallelOutput), `${name} result data is identical on both dispatch paths`);
    const parsed = JSON.parse(resultJson(sequentialOutput));
    const parallelParsed = JSON.parse(resultJson(parallelOutput));
    parsedResults.set(name, parsed);
    assert.equal(parsed.truncated, true, `${name} reports truncation`);
    assert.equal(parallelParsed.truncated, true, `${name} reports truncation on the parallel path`);
  }
  assert.ok(parsedResults.get("git_diff").omitted_bytes > 0);
  assert.ok(parsedResults.get("list_dir").omitted_entries > 0);
  assert.ok(parsedResults.get("file_tree").omitted_entries > 0);

  // On its own: together with the three results above it would not fit in the model's window.
  const readOutput = (await inspect([[{ name: "read_file", args: { path: "short-lines.txt" } }]])).get("read_file");
  assert.ok(readOutput, "read_file output is present");
  const readBytes = Buffer.byteLength(readOutput);
  assert.ok(readBytes <= MODEL_RESULT_LIMIT, `read_file model-visible output is ${readBytes} bytes`);
  const read = JSON.parse(resultJson(readOutput));
  assert.equal(read.next_start_line, read.end_line + 1);
});
