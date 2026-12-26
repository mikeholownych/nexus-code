"""Exercise the built Ratatui binary through a real PTY using a scripted protocol peer."""
import fcntl
import json
import os
import pty
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time

binary, node = sys.argv[1:3]
with tempfile.TemporaryDirectory() as root:
    bindir = os.path.join(root, "bin")
    os.mkdir(bindir)
    installed = os.path.join(bindir, "nexus-tui")
    shutil.copy2(binary, installed)
    peer = os.path.join(root, "peer.cjs")
    snapshot = dict(session="session-fixture", goal="goal-fixture", generation=1, sequence=1,
                    phase="CHECK", status="ACTIVE", stop=None, turns=2, turn_limit=5,
                    checks_passed=1, checks_total=2, checks="PENDING", review="NOT_STARTED",
                    turns_remaining=3, tokens_used=1200, tokens_reserved=0, tokens_remaining=3800,
                    token_limit=5000, deadline_ms=None, gate="pending")
    hello = dict(v=1, type="hello", protocol=1, protocol_min=1, protocol_max=1,
                 pid=1, commands=[], capabilities=["goal.progress"], experimental=[])
    state = dict(v=1, type="session.state", workspace=root, workspace_name="fixture",
                 model="fixture", mode="auto", git=None, busy=False, session="session-fixture")
    negotiated_state = dict(state, goal=snapshot)
    with open(peer, "w", encoding="utf8") as file:
        file.write("const readline = require('node:readline');\n")
        file.write("const send = x => process.stdout.write(JSON.stringify(x)+'\\n');\n")
        file.write("send(" + json.dumps(hello) + ");\n")
        file.write("send(" + json.dumps(state) + ");\n")
        file.write("readline.createInterface({input:process.stdin}).on('line', line => {"
                   "let m; try {m=JSON.parse(line)} catch {return};"
                   "if(m.type==='initialize'){send({v:1,type:'initialized',id:m.id,protocol:1,capabilities:['goal.progress'],experimental:[]});send("
                   + json.dumps(negotiated_state) + ")}"
                   "if(m.type==='shutdown')process.exit(0);});\n")
    for width in [85, 119, 120, 140]:
        pid, fd = pty.fork()
        if pid == 0:
            os.environ.update(TERM="xterm-256color", NO_COLOR="1")
            os.execv(installed, [installed, "--live", "--sidecar", peer, "--node", node])
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 32, width, 0, 0))
        output = bytearray()
        end = time.monotonic() + 10
        toggled = False
        try:
            while time.monotonic() < end:
                ready, _, _ = select.select([fd], [], [], 0.2)
                if ready:
                    try:
                        output.extend(os.read(fd, 65536))
                    except OSError:
                        break
                if toggled and all(label in output for label in (b"Goal", b"Checks", b"Review", b"Tokens")):
                    break
                if not toggled and time.monotonic() > end - 7:
                    if any(label in output for label in (b"Checks", b"Tokens")):
                        raise AssertionError(f"goal drawer opened automatically at {width}")
                    os.write(fd, b"\x02")
                    toggled = True
            if not all(label in output for label in (b"Goal", b"Checks", b"Review", b"Tokens")):
                raise AssertionError(f"goal not rendered at {width} columns; output bytes={len(output)}")
            if not toggled:
                raise AssertionError(f"goal drawer was not explicitly opened at {width}")
        finally:
            try:
                os.write(fd, b"\x03\x03")
            except OSError:
                pass
            for _ in range(30):
                done, _ = os.waitpid(pid, os.WNOHANG)
                if done:
                    break
                time.sleep(0.1)
            else:
                os.kill(pid, signal.SIGTERM)
                os.waitpid(pid, 0)
            os.close(fd)
        print(f"GOAL3 PTY {width} columns passed")
