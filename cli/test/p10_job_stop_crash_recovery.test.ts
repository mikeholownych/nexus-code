import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { submitRequest } from "../src/core/job_runner.js";
import { makeRepo } from "./helpers/fixtures.js";
import { runnerWorld, startedJobId, until } from "./helpers/runner_fixture.js";
import { trackResource } from "./helpers/leak_guard.js";

async function startBlockedGateway(): Promise<{ url: string; requests: unknown[]; close(): Promise<void> }> {
  const requests: unknown[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "m" }] }));
      return;
    }
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (req.url?.endsWith("/chat/completions")) {
        try { requests.push(JSON.parse(raw)); } catch { requests.push(raw); }
        // Keep the request unresolved until the worker's cancellation signal aborts its HTTP call.
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as import("node:net").AddressInfo;
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  trackResource("gateway", `blocked gateway on port ${address.port} not closed`, () => server.listening, () => close());
  return { url: `http://127.0.0.1:${address.port}/v1`, requests, close };
}

test("a runner crash after persisting STOPPING completes cancellation without replaying the job", { timeout: 180_000, skip: process.platform === "linux" ? false : "process identity recovery requires Linux" }, async () => {
  const world = runnerWorld();
  const repo = makeRepo({ "README.md": "cancel recovery target\n" });
  const stopReached = path.join(world.root, "stop-signal-reached");
  const stopHook = path.join(world.root, "hold-stop-signal.mjs");
  fs.writeFileSync(stopHook, `
    import fs from "node:fs";
    const realKill = process.kill.bind(process);
    const isRunner = process.argv.includes("runner") && process.argv.includes("serve");
    process.kill = ((pid, signal) => {
      if (isRunner && signal === "SIGTERM" && process.env.TEST_STOP_JOBS_DIR && process.env.TEST_STOP_REACHED) {
        try {
          for (const id of fs.readdirSync(process.env.TEST_STOP_JOBS_DIR)) {
            const file = process.env.TEST_STOP_JOBS_DIR + "/" + id + "/job.json";
            const job = JSON.parse(fs.readFileSync(file, "utf8"));
            const current = job.attempts?.at(-1);
            if (job.state === "STOPPING" && current?.pid === pid) {
              fs.writeFileSync(process.env.TEST_STOP_REACHED, String(pid));
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
            }
          }
        } catch {}
      }
      return realKill(pid, signal);
    });
  `);

  const gateway = await startBlockedGateway();
  let runner: Awaited<ReturnType<typeof world.startRunner>> | undefined;
  try {
    runner = await world.startRunner([], {
      NODE_OPTIONS: `--import=${stopHook}`,
      TEST_STOP_JOBS_DIR: world.paths.jobs,
      TEST_STOP_REACHED: stopReached,
    });
    const started = await world.run(["job", "start", "--prompt", "Inspect the repository and report its state.", "-w", repo, "-e", gateway.url, "-m", "m"]);
    assert.equal(started.code, 0, started.stderr);
    const id = startedJobId(started.stdout);
    await until(() => gateway.requests.length === 1, 60_000, () => `the job's provider request to begin; requests=${gateway.requests.length}`);
    submitRequest(world.paths, { kind: "stop", jobId: id });
    await until(() => fs.existsSync(stopReached), 20_000, () => `the runner to persist STOPPING before signaling its worker; state=${world.job(id)?.state}`);
    assert.equal(world.job(id)?.state, "STOPPING", "the cancellation intent is durably visible before the injected crash");

    runner.proc.kill("SIGKILL");
    assert.deepEqual(await runner.exited, { code: null, signal: "SIGKILL" });
    assert.equal(world.job(id)?.state, "STOPPING", "the crash leaves the cancellation intent pending");

    runner = await world.startRunner();
    const ended = await world.waitJob(id, ["CANCELLED", "COMPLETE", "BLOCKED", "FAILED", "TIMED_OUT"], 90_000);
    assert.equal(ended.state, "CANCELLED", JSON.stringify(ended));
    assert.equal(ended.attempts.length, 1, "recovery adopts and stops the existing worker rather than starting another attempt");
    assert.equal(ended.attempts[0].end?.reason, "stopped");
    assert.equal(gateway.requests.length, 1, "the uncertain in-flight provider request is not replayed");
  } finally {
    await world.cleanup();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});


test("a persisted log-limit stop remains a log-limit failure after restart", async () => {
  const { bench } = await import("./helpers/runner_fixture.js");
  const { makeRepo } = await import("./helpers/fixtures.js");
  const { writeJob, transition } = await import("../src/core/runner_store.js");
  const repo = makeRepo(), b = bench(repo);
  try {
    const first = b.runner(); first.start();
    const id = b.submit(); first.tick();
    const job = b.job(id);
    const now = new Date();
    writeJob(b.paths, { ...transition(job, "STOPPING", now), stop: { reason: "log_limit", at: now.toISOString() } });
    first.abandon();
    const worker = b.workers[0]!;
    const closed = new Promise(resolve => worker.child.once("close", resolve));
    worker.child.kill("SIGKILL"); await closed;
    const second = b.runner(); second.start(); second.tick();
    assert.equal(b.job(id).state, "FAILED");
    const { readReceipt } = await import("../src/core/job_runner.js");
    assert.equal(readReceipt(b.paths, id)!.reason, "LOG_LIMIT");
    assert.equal(b.workers.length, 1);
  } finally { await b.cleanup(); fs.rmSync(repo, { recursive: true, force: true }); }
});
