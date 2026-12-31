"""Linux-only checks for the process boundaries used by the release mutation probes."""
import os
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
    def test_inventory_timeout_stops_the_owned_group(self):
        with tempfile.TemporaryDirectory() as directory:
            child = ("import time,pathlib; pathlib.Path('ready').touch(); "
                     "time.sleep(2); pathlib.Path('leak').touch()")
            parent = ("import subprocess,sys,time; subprocess.Popen([sys.executable,'-c',"
                      + repr(child) + "]); time.sleep(5)")
            with self.assertRaises(subprocess.TimeoutExpired):
                release_fixtures.inventory([sys.executable, "-c", parent], directory, {"HOME": directory}, 1)
            self.assertTrue((Path(directory) / "ready").exists())
            time.sleep(2)
            self.assertFalse((Path(directory) / "leak").exists())

    def test_timeout_removes_new_session_descendants(self):
        real_run = subprocess.run
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "cli").mkdir()
            for target, probe in [
                ("node", lambda: release_fixtures.run(root, "unused", "unused")),
                ("cargo", lambda: service_shutdown.probe(root)),
            ]:
                with self.subTest(target=target):
                    ready = root / (target + ".ready")
                    leaked = root / (target + ".leaked")
                    child = ("import time,pathlib; open('/dev/null','wb').close(); "
                             "assert open('/dev/urandom','rb').read(1); pathlib.Path(" + repr(str(ready)) + ").touch(); "
                             "time.sleep(2); pathlib.Path(" + repr(str(leaked)) + ").touch()")
                    parent = ("import subprocess,sys,time; subprocess.Popen([sys.executable,'-c',"
                              + repr(child) + "],start_new_session=True); time.sleep(5)")

                    def stall(command, **kwargs):
                        kwargs["timeout"] = 1
                        return real_run(command[:command.index(target)] + [sys.executable, "-c", parent], **kwargs)

                    with patch.object(subprocess, "run", stall), self.assertRaises(subprocess.TimeoutExpired):
                        probe()
                    self.assertTrue(ready.exists(), "descendant did not start")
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
