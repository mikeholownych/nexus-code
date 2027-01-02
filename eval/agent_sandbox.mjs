// Runs one evaluation candidate behind a namespace-local TCP endpoint and a host-side Unix-socket proxy.
// The candidate sees only the run-scoped local token; the upstream gateway credential stays in run.mjs.
import http from "node:http";
import net from "node:net";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

// This branch runs inside the resource contract, before any candidate process.
// No worker receives the proxy, the candidate HOME or the evaluator environment.
if (process.argv[2] === "--siblings") {
  await supervise(JSON.parse(process.argv[3]));
} else {
  await serve();
}

async function supervise({ agent, worker, workspace, dist, proxyDirectory }) {
  const { pathToFileURL } = await import("node:url");
  const { createSeccompFilterFd } = await import(pathToFileURL(dist + "/seccomp.js").href);
  const arch = { x64: "x86_64", arm64: "aarch64" }[process.arch];
  if (!arch) throw new Error("unsupported evaluator worker architecture");
  const children = [];
  const done = [];
  const pipes = [];
  let git;
  let helpers;
  try {
    // Pin the directory itself. Never resolve a workspace-supplied gitfile or symlink on the host.
    const gitDir = workspace + "/.git";
    git = fs.openSync(gitDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    process.env.PATH = "/usr/bin:/bin";
    const { gitSettingsLock } = await import(pathToFileURL(dist + "/core/git_settings_lock.js").href);
    const lock = gitSettingsLock(workspace, { wholeGitDirectory: true });
    // Includes can resolve differently under /workspace. The evaluator stages
    // self-contained repositories, so decline any indirect configuration.
    if (
      lock.refusal ||
      !lock.readOnly.includes(gitDir) ||
      lock.readOnly.some(
        (file) =>
          file !== gitDir &&
          (!file.startsWith(gitDir + "/") ||
            (/\/config(?:\.worktree)?$/.test(file) && /\[\s*include/i.test(fs.readFileSync(file, "utf8")))),
      )
    ) {
      throw new Error("cannot pin evaluator Git settings");
    }
    const gitMount = ["--ro-bind-fd", "4", "/workspace/.git"];
    const startWorker = (mounts, files) => {
      const filter = createSeccompFilterFd(arch);
      try {
        const child = spawn(
          "/usr/bin/bwrap",
          [...worker, ...mounts, "--", "/worker", "--workspace", "/workspace", ...(files ? ["--files-only"] : []), "rpc"],
          { env: {}, stdio: ["pipe", "pipe", "inherit", filter.fd, git] },
        );
        children.push(child);
        done.push(new Promise((resolve) => child.once("close", resolve)));
        return child;
      } finally {
        filter.close();
      }
    };
    for (const files of [false, true]) {
      const child = startWorker(gitMount, files);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("worker readiness timeout")), 5000);
        const fail = () => {
          clearTimeout(timer);
          reject(new Error("worker unavailable"));
        };
        child.once("error", fail);
        child.once("exit", fail);
        child.stdin.once("error", fail);
        let line = "";
        function readHello(bytes) {
          line += bytes.toString("utf8");
          if (line.length > 4096) return fail();
          if (!line.includes("\n")) return;
          child.stdout.off("data", readHello);
          clearTimeout(timer);
          child.stdout.pause();
          try {
            const reply = JSON.parse(line);
            if (reply.id !== 0 || reply.result?.files_only !== files) throw new Error("wrong worker role");
            resolve();
          } catch (error) {
            reject(error);
          }
        }
        child.stdout.on("data", readHello);
        child.stdin.write('{"id":0,"method":"hello","params":{}}\n');
      });
      pipes.push(child.stdin, child.stdout);
    }
    // Each connection gets its own files-only worker for one read-only helper. The caller chooses nothing: the workspace
    // is read-only and its .nexus directory is hidden whatever it sends. Only the candidate's sandbox mounts this socket.
    const helperSocket = proxyDirectory + "/helper.sock";
    fs.rmSync(helperSocket, { force: true }); // left by a killed attempt that used the same directory
    helpers = net.createServer((socket) => {
      socket.on("error", () => {}); // "close" follows and ends the worker
      try {
        // The mask needs a mount point, or a directory the agent creates later would show through it.
        const state = workspace + "/.nexus";
        if (!fs.lstatSync(state, { throwIfNoEntry: false })) fs.mkdirSync(state, { mode: 0o700 });
        if (!fs.lstatSync(state).isDirectory()) throw new Error(".nexus is not a directory");
        const child = startWorker(
          ["--remount-ro", "/workspace", ...gitMount, "--tmpfs", "/workspace/.nexus"],
          true,
        );
        child.once("error", () => socket.destroy());
        child.once("close", () => socket.destroy());
        child.stdin.on("error", () => {}); // the worker exited; "close" follows
        socket.once("close", () => child.kill("SIGKILL"));
        socket.pipe(child.stdin);
        child.stdout.pipe(socket);
      } catch (error) {
        process.stderr.write(`helper worker refused: ${error.message}\n`);
        socket.destroy();
      }
    });
    helpers.maxConnections = 16; // the largest number of helpers one parent can be allowed
    await new Promise((resolve, reject) => {
      helpers.once("error", reject);
      helpers.listen(helperSocket, resolve);
    });
    const candidate = spawn("/usr/bin/bwrap", agent, { env: {}, stdio: ["inherit", "inherit", "inherit", ...pipes] });
    for (const stream of pipes) stream.destroy();
    process.exitCode = await new Promise((resolve, reject) => {
      candidate.once("error", reject);
      candidate.once("exit", (code) => resolve(code ?? 1));
    });
  } finally {
    helpers?.close();
    if (git !== undefined) fs.closeSync(git);
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await Promise.all(done);
  }
}

async function serve() {
  // The launch payload is the first stdin line. With payload.protocol the rest of stdin is the agent's stdin (the T3
  // sidecar protocol); otherwise the agent gets no stdin.
  const payload = JSON.parse(await readPayloadLine());
  const port = 40127; // private to this network namespace; no host listener uses this port
  const server = http.createServer((req, res) => {
    const upstream = http.request(
      {
        socketPath: "/run/eval-proxy/proxy.sock",
        agent: new http.Agent({ keepAlive: false }),
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: "eval-proxy", connection: "close" },
      },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
        response.once("end", () => upstream.destroy());
      },
    );
    upstream.on("error", (error) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "proxy_unavailable", message: "evaluation proxy unavailable" } }));
    });
    req.pipe(upstream);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  const endpoint = `http://127.0.0.1:${port}/v1`;
  const env = { ...payload.env };
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") env[key] = value.replaceAll("{{EVAL_ENDPOINT}}", endpoint);
  }
  const argv = payload.argv.map((value) => value.replaceAll("{{EVAL_ENDPOINT}}", endpoint));
  const workerFds = process.argv[2] === "--worker-fds" ? [3, 4, 5, 6] : [];
  if (workerFds.length) env.NEXUS_EVALUATOR_PIPES = "1";
  const agent = spawn(payload.command, argv, {
    cwd: "/workspace",
    env,
    stdio: [payload.protocol ? "pipe" : "ignore", "inherit", "inherit", ...workerFds],
  });
  for (const fd of workerFds) fs.closeSync(fd);
  if (payload.protocol) {
    agent.stdin.on("error", () => {});
    process.stdin.pipe(agent.stdin);
    process.stdin.resume();
  }
  let stopping = false;
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    try {
      process.kill(-agent.pid, signal);
    } catch {
      agent.kill(signal);
    }
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  agent.on("error", (error) => {
    process.stderr.write(`candidate spawn failed: ${error.message}\n`);
    closeBridge(127);
  });
  agent.on("close", (code, signal) => {
    closeBridge(code ?? (signal ? 128 : 1));
  });

  /** Reads stdin up to the first newline (or its end); anything after the newline is put back for the agent. */
  function readPayloadLine() {
    return new Promise((resolve, reject) => {
      let body = "";
      const decoder = new StringDecoder("utf8");
      const onData = (chunk) => {
        body += decoder.write(chunk);
        if (body.length > 1_000_000) {
          cleanup();
          reject(new Error("sandbox launch payload too large"));
          return;
        }
        const newline = body.indexOf("\n");
        if (newline < 0) return;
        cleanup();
        process.stdin.pause();
        const rest = body.slice(newline + 1);
        if (rest) process.stdin.unshift(Buffer.from(rest, "utf8"));
        resolve(body.slice(0, newline));
      };
      const onEnd = () => {
        cleanup();
        resolve(body);
      };
      const cleanup = () => {
        process.stdin.off("data", onData);
        process.stdin.off("end", onEnd);
        process.stdin.off("error", reject);
      };
      process.stdin.on("data", onData);
      process.stdin.on("end", onEnd);
      process.stdin.on("error", reject);
    });
  }

  function closeBridge(exitCode) {
    process.exitCode = exitCode;
    server.closeAllConnections?.();
    server.close();
  }
}
