// Runs one evaluation candidate behind a namespace-local TCP endpoint and a host-side Unix-socket proxy.
// The candidate sees only the run-scoped local token; the upstream gateway credential stays in run.mjs.
import http from "node:http";
import net from "node:net";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { StringDecoder } from "node:string_decoder";

// This branch runs inside the resource contract, before any candidate process.
// No worker receives the proxy, the candidate HOME or the evaluator environment.
if (process.argv[2] === "--siblings") {
  await supervise(JSON.parse(process.argv[3]));
} else {
  await serve();
}

/** The exit code of a runner that passed this signal on to its agent. */
function signalExitCode(signal) {
  return 128 + constants.signals[signal];
}

async function supervise({ agent, worker, workspace, dist, proxyDirectory, runAs }) {
  const { pathToFileURL } = await import("node:url");
  const { createSeccompFilterFd } = await import(pathToFileURL(dist + "/seccomp.js").href);
  const arch = { x64: "x86_64", arm64: "aarch64" }[process.arch];
  if (!arch) throw new Error("unsupported evaluator worker architecture");
  const children = [];
  const done = [];
  const servers = [];
  let git;
  let interruption;
  // With an evaluator account this process stays the operator's and only Bubblewrap crosses over, through the one sudo
  // rule that eval/host/provision.sh installs. Bubblewrap then also reports the sandbox's process id, on the last
  // descriptor, because the operator cannot signal that account's processes.
  const { asUser } = runAs ? await import("./validate.mjs") : {};
  const startSandbox = (argv, stdio) => {
    if (!runAs) return spawn("/usr/bin/bwrap", argv, { env: {}, stdio });
    const spec = asUser(runAs, "/usr/bin/bwrap", ["--info-fd", String(stdio.length), ...argv], { descriptors: stdio.length + 1 });
    const child = spawn(spec.cmd, spec.argv, { env: {}, stdio: [...stdio, "pipe"] });
    child.sandboxPid = new Promise((resolve) => {
      let info = "";
      child.stdio[stdio.length]
        .on("data", (bytes) => {
          info += bytes;
          const pid = /"child-pid":\s*(\d+)/.exec(info)?.[1];
          if (pid) resolve(pid);
        })
        .once("close", () => resolve()); // Bubblewrap ended without starting the sandbox
    });
    return child;
  };
  // Runs a shell line as the evaluator account on the host, with the sandbox's process id as $0.
  const signalSandbox = (script, pid, ...args) => {
    const spec = asUser(runAs, "/usr/bin/bwrap", ["--ro-bind", "/", "/", "--", "/bin/sh", "-c", script, pid, ...args]);
    const sender = spawn(spec.cmd, spec.argv, { env: {}, stdio: ["ignore", "ignore", "inherit"] });
    return new Promise((resolve) => {
      sender.once("close", (code) => resolve(code === 0));
      sender.once("error", () => resolve(false));
    });
  };
  const killSandbox = async (child) => {
    const pid = await child.sandboxPid;
    if (!pid) return;
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, attempt * 200));
      if (child.exitCode !== null || child.signalCode) return;
      // The first process in the sandbox's namespace: everything inside ends with it.
      if (await signalSandbox('kill -KILL "$0"', pid)) return;
    }
    // Waiting for this sandbox could take forever. Ending with an error fails the run instead.
    if (child.exitCode === null && !child.signalCode) throw new Error("could not stop a sandbox of the evaluator account");
  };
  const stopSandbox = (child) => {
    if (child.exitCode !== null || child.signalCode) return;
    if (!runAs) return void child.kill("SIGKILL");
    child.stopped ??= killSandbox(child);
    child.stopped.catch(() => {}); // reported when the supervisor waits for it below
    done.push(child.stopped); // this process must not end, or stop waiting, before the signal is sent
  };
  // Passes the signal on to the agent, gives it time to finish and then ends its sandbox. That sandbox's first process
  // ignores the signal, so it goes to the processes below it: the agent's runner, which signals the agent.
  const interruptSandbox = async (child, signal) => {
    const pid = await child.sandboxPid;
    const script = 'read -r pids < "/proc/$0/task/$0/children"; kill -s $1 $pids';
    if (pid && (await signalSandbox(script, pid, signal.slice(3)))) {
      const deadline = Date.now() + 3000; // the resource contract allows five seconds for all of this
      while (child.exitCode === null && !child.signalCode && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      // An agent that ended by itself just before the signal was not interrupted: its runner then exits with the agent's code.
      const ended = child.exitCode ?? child.signalCode;
      if (ended === null || ended === signalExitCode(signal)) interruption = signal;
    }
    if (!interruption) process.stderr.write(`${signal} did not reach the agent\n`);
    stopSandbox(child);
    await child.stopped;
  };
  // The agent's sandbox mounts this directory read-only. A socket left by a killed attempt that used it is replaced.
  const listen = async (name, options, connected) => {
    const socketPath = proxyDirectory + "/" + name;
    fs.rmSync(socketPath, { force: true });
    const server = net.createServer(options, connected);
    servers.push(server);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    if (runAs) fs.chmodSync(socketPath, 0o660); // whatever the umask, the group bits let the evaluator account's ACL connect
    return server;
  };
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
        const child = startSandbox(
          [...worker, ...mounts, "--", "/worker", "--workspace", "/workspace", ...(files ? ["--files-only"] : []), "rpc"],
          ["pipe", "pipe", "inherit", filter.fd, git],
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
      child.stdin.on("error", () => {}); // the worker exited; its output ends too
      // The agent's runner connects before it starts the agent, and the socket then closes for good. Inherited pipes would
      // not do: sudo keeps a copy of each until the agent's sandbox ends, so closing one would not stop a command.
      const channel = await listen(files ? "files.sock" : "commands.sock", { allowHalfOpen: true }, (socket) => {
        channel.close();
        socket.on("error", () => {}); // "close" follows
        socket.once("close", () => child.stdin.end());
        socket.pipe(child.stdin);
        child.stdout.pipe(socket);
      });
      channel.maxConnections = 1;
    }
    // Each connection gets its own files-only worker for one read-only helper. The caller chooses nothing: the workspace
    // is read-only and its .nexus directory is hidden whatever it sends. Only the candidate's sandbox mounts this socket.
    const helpers = await listen("helper.sock", {}, (socket) => {
      socket.on("error", () => {}); // "close" follows and ends the worker
      try {
        // The mask needs a mount point, or a directory the agent creates later would show through it.
        const state = workspace + "/.nexus";
        if (!fs.lstatSync(state, { throwIfNoEntry: false })) fs.mkdirSync(state, { mode: runAs ? 0o770 : 0o700 }); // the group bits cap the evaluator account's ACL
        if (!fs.lstatSync(state).isDirectory()) throw new Error(".nexus is not a directory");
        const child = startWorker(
          ["--remount-ro", "/workspace", ...gitMount, "--tmpfs", "/workspace/.nexus"],
          true,
        );
        child.once("error", () => socket.destroy());
        child.once("close", () => socket.destroy());
        child.stdin.on("error", () => {}); // the worker exited; "close" follows
        socket.once("close", () => stopSandbox(child));
        socket.pipe(child.stdin);
        child.stdout.pipe(socket);
      } catch (error) {
        process.stderr.write(`helper worker refused: ${error.message}\n`);
        socket.destroy();
      }
    });
    helpers.maxConnections = 16; // the largest number of helpers one parent can be allowed
    const candidate = startSandbox(agent, ["inherit", "inherit", "inherit"]);
    process.exitCode = await new Promise((resolve, reject) => {
      if (runAs) {
        // A signal to this process group reaches the sandboxes of the operator's own account, but not these.
        for (const signal of ["SIGTERM", "SIGINT"]) {
          process.on(signal, () => {
            candidate.interrupted ??= interruptSandbox(candidate, signal);
            candidate.interrupted.catch(reject); // it may never exit
            done.push(candidate.interrupted);
          });
        }
      }
      candidate.once("error", reject);
      candidate.once("exit", (code) => resolve(code ?? 1));
    });
  } finally {
    for (const server of servers) server.close();
    if (git !== undefined) fs.closeSync(git);
    for (const child of children) stopSandbox(child);
    await Promise.all(done);
  }
  if (interruption) {
    process.removeAllListeners(interruption);
    process.kill(process.pid, interruption); // the resource contract records how this process ended, and T4 scores it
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
  // The agent gets each worker's connection twice, as descriptors 3 and 4 for commands and 5 and 6 for files: it writes
  // requests to the first of a pair and reads replies from the second.
  const workers = process.argv[2] === "--worker-fds" ? await Promise.all(["commands.sock", "files.sock"].map(connectWorker)) : [];
  if (workers.length) env.NEXUS_EVALUATOR_PIPES = "1";
  const agent = spawn(payload.command, argv, {
    cwd: "/workspace",
    env,
    stdio: [payload.protocol ? "pipe" : "ignore", "inherit", "inherit", ...workers.flatMap((socket) => [socket, socket])],
  });
  for (const socket of workers) socket.destroy();
  if (payload.protocol) {
    agent.stdin.on("error", () => {});
    process.stdin.pipe(agent.stdin);
    process.stdin.resume();
  }
  let stopping;
  const stop = (signal) => {
    if (stopping || agent.exitCode !== null || agent.signalCode !== null) return; // it ended by itself: nothing to pass on
    stopping = signal;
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
    closeBridge(stopping ? signalExitCode(stopping) : code ?? (signal ? 128 : 1));
  });

  function connectWorker(name) {
    return new Promise((resolve, reject) => {
      const socket = net.connect("/run/eval-proxy/" + name, () => resolve(socket.pause()));
      socket.once("error", reject);
    });
  }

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
