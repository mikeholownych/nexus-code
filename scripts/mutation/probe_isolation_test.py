"""Linux-only checks for the process boundaries used by the release mutation probes."""
import os
import select
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import provider_replay
import release_fixtures
import service_shutdown


class ProbeIsolation(unittest.TestCase):
    def exit_witness(self, fifo):
        os.mkfifo(fifo)
        reader = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
        self.addCleanup(os.close, reader)

        def assert_closed():
            self.assertTrue(select.select([reader], [], [], 1)[0], "descendant kept FIFO open")
            self.assertEqual(os.read(reader, 1), b"", "expected EOF from descendant")

        return "witness = open(" + repr(str(fifo)) + ", 'wb'); ", assert_closed

    def test_inventory_create_timeout_cleans_owned_container(self):
        calls = []

        def docker(args, **kwargs):
            calls.append(args)
            if args[1] == "create":
                raise subprocess.TimeoutExpired(args, 30)
            return subprocess.CompletedProcess(args, 0, "a" * 64 + "\n", "")

        with patch.object(subprocess, "run", docker), self.assertRaises(subprocess.TimeoutExpired):
            release_fixtures.run(Path.cwd(), "../../scripts/mutation/inventory.test.mjs", "unused")
        self.assertEqual(calls[-1], ["docker", "rm", "-f", "a" * 64], "unreaped creation")
        label = calls[0][calls[0].index("--label") + 1]
        self.assertIn("label=" + label, calls[1])

    def test_inventory_timeout_stops_the_owned_group(self):
        with tempfile.TemporaryDirectory() as directory:
            hold, assert_closed = self.exit_witness(Path(directory) / "exit")
            child = (hold + "import time,pathlib; pathlib.Path('ready').touch(); "
                     "time.sleep(2); pathlib.Path('leak').touch()")
            parent = ("import subprocess,sys,time; subprocess.Popen([sys.executable,'-c',"
                      + repr(child) + "]); time.sleep(5)")
            with self.assertRaises(subprocess.TimeoutExpired):
                release_fixtures.inventory([sys.executable, "-c", parent], directory, {"HOME": directory}, 1)
            self.assertTrue((Path(directory) / "ready").exists())
            assert_closed()
            time.sleep(2)
            self.assertFalse((Path(directory) / "leak").exists())

    def test_snapshot_and_network_are_isolated(self):
        real_run = subprocess.run
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "cli").mkdir()
            (root / "core").mkdir()
            for target, probe in [
                ("node", lambda: release_fixtures.run(root, "unused", "unused")),
                ("cargo", lambda: service_shutdown.probe(root)),
            ]:
                with self.subTest(target=target):
                    def inspect(command, **kwargs):
                        if command[0] == "rustup":
                            return real_run(command, **kwargs)
                        script = ("import os,errno,sys;"
                                  "assert os.readlink('/proc/self/ns/net') != sys.argv[1];"
                                  "assert not os.access('.', os.W_OK);"
                                  "assert os.access('/tmp', os.W_OK)")
                        args = command[:command.index(target)] + ["/usr/bin/python3", "-c", script,
                                                                  os.readlink("/proc/self/ns/net")]
                        result = real_run(args, **kwargs)
                        self.assertEqual(result.returncode, 0, "probe isolation failed " + result.stderr)
                        raise StopIteration
                    with patch.object(subprocess, "run", inspect), self.assertRaises(StopIteration):
                        probe()

    def test_timeout_removes_new_session_descendants(self):
        real_run = subprocess.run
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "cli").mkdir()
            (root / "core").mkdir()
            for target, probe in [
                ("node", lambda: release_fixtures.run(root, "unused", "unused")),
                ("cargo", lambda: service_shutdown.probe(root)),
            ]:
                with self.subTest(target=target):
                    ready = root / (target + ".ready")
                    leaked = root / (target + ".leaked")
                    hold, assert_closed = self.exit_witness(root / (target + ".exit"))
                    child = (hold + "import time,pathlib; open('/dev/null','wb').close(); "
                             "assert open('/dev/urandom','rb').read(1); pathlib.Path(" + repr(str(ready)) + ").touch(); "
                             "time.sleep(2); pathlib.Path(" + repr(str(leaked)) + ").touch()")
                    parent = ("import subprocess,sys,time; subprocess.Popen([sys.executable,'-c',"
                              + repr(child) + "],start_new_session=True); time.sleep(5)")

                    def stall(command, **kwargs):
                        if command[0] == "rustup":
                            return real_run(command, **kwargs)
                        kwargs["timeout"] = 1
                        # Add one witness mount to distinguish a dead descendant
                        # from a live child whose filesystem has disappeared.
                        args = command[:command.index("--")] + ["--bind", directory, directory, "--"]
                        return real_run(args + ["/usr/bin/python3", "-c", parent], **kwargs)

                    with patch.object(subprocess, "run", stall), self.assertRaises(subprocess.TimeoutExpired):
                        probe()
                    self.assertTrue(ready.exists(), "descendant did not start")
                    assert_closed()
                    time.sleep(2)
                    self.assertFalse(leaked.exists(), "descendant survived timeout")

    def test_replay_uses_private_namespaces_and_read_only_source(self):
        real_run = subprocess.run
        root = Path.cwd()

        def inspect(command, **kwargs):
            script = """
              const fs = require("node:fs");
              for (const ns of ["pid", "net"]) {
                if (fs.readlinkSync("/proc/self/ns/" + ns) === process.argv[ns === "pid" ? 1 : 2])
                  throw Error("host namespace " + ns);
              }
              if (!fs.statfsSync(".").blocks || process.env.HOME !== "/tmp/home") throw Error("invalid root");
              if (!fs.readFileSync("/proc/self/mountinfo", "utf8").split("\\n").some(line =>
                line.split(" ")[4] === "/workspace" && line.split(" ")[5].split(",").includes("ro")))
                throw Error("writable snapshot");
            """
            args = command[:command.index("--import")] + ["-e", script]
            actual = real_run(args + [os.readlink("/proc/self/ns/" + ns) for ns in ("pid", "net")], **kwargs)
            self.assertEqual(actual.returncode, 0, actual.stderr)
            raise StopIteration

        with patch.object(subprocess, "run", inspect), self.assertRaises(StopIteration):
            provider_replay.probe(root)


if __name__ == "__main__":
    unittest.main()
