"""Exercise the actual matrix with a PTY peer whose slave closes before exit."""
import json
from pathlib import Path
import subprocess
import signal
import sys
import tempfile
import unittest

DRIVER = Path(__file__).resolve().parents[1] / "tui_installed_matrix.py"
PEER = """#!/usr/bin/env python3
import os, signal, time
os.write(1, b'\\x1b[?1049hNexus\\x1b[?1049l')
if os.environ['TERM'] == 'dumb':
    os.kill(os.getpid(), signal.SIGTERM)
if os.environ['TERM'] == 'linux':
    os._exit(43)
os.closerange(0, 3)
time.sleep(.1)  # keep the slave closed while the process is still alive
os._exit(0)
"""


class Shutdown(unittest.TestCase):
    def test_shutdown(self):
        with tempfile.TemporaryDirectory() as root:
            peer = Path(root) / "lib/core/nexus-tui"
            peer.parent.mkdir(parents=True)
            peer.write_text(PEER)
            peer.chmod(0o700)
            run = subprocess.run([sys.executable, str(DRIVER), root], capture_output=True,
                                 text=True, timeout=60)
            self.assertEqual(run.stderr, "")
            rows = json.loads(run.stdout)
            self.assertEqual(set(rows), {"linux", "dumb", "nocolor", "indexed", "rgb"})
            for profile, cases in rows.items():
                self.assertEqual(len(cases), 6)
                for case in cases:
                    self.assertTrue(case["alt_enter"] and case["alt_exit"])
                    if profile in ("linux", "dumb"):
                        self.assertFalse(case["exited"], "abnormal termination accepted")
                        self.assertEqual(case["exit_code"], 43 if profile == "linux" else -signal.SIGTERM)
                    else:
                        self.assertTrue(case["exited"], "PTY closure cut short the exit deadline")
                        self.assertEqual(case["exit_code"], 0)
            self.assertEqual(run.returncode, 1, "failed matrix returned success")


if __name__ == "__main__":
    unittest.main()
