import os
import pathlib
import sys
import tempfile

from tui_diff_driver import DiffSession, has


def replay(mode):
    with tempfile.TemporaryDirectory() as workspace:
        root = pathlib.Path(workspace)
        count = root / "count"
        session = DiffSession(
            [sys.argv[1], "--live", "--sidecar", sys.argv[2], "--node", sys.argv[3], "--", "-w", workspace],
            dict(os.environ, TERM="xterm-256color", FIX=workspace, FAIL="yes" if mode == "fail" else "no"),
            160, 40, [],
        )

        def replacement(rows):
            if count.read_text() != "2":
                return False
            if mode == "fail":
                return has(rows, "exit code 9") and has(rows, "restart the agent")
            return has(rows, "model2") and has(rows, "enter send")

        retried = False
        try:
            session.wait_screen(lambda rows: has(rows, "prior-id") and has(rows, "1234 in"), 8, "old usage")
            if mode == "focus":
                session.send("\x02")
            (root / "crash").touch()
            session.wait_screen(lambda rows: has(rows, "restart the agent"), 8, "crash")
            session.send("r")
            try:
                session.wait_screen(replacement, 8, "replacement")
            except TimeoutError:
                if count.read_text() != "1":
                    raise
                # The old focus bug swallows r. Recover for cleanup but fail the control.
                retried = True
                session.send("\x1b")
                session.send("r")
                session.wait_screen(replacement, 8, "replacement after cleanup retry")

            rows = session.color.lines()
            evidence = [line.strip() for line in rows if "Receipt" in line or "Evidence" in line or "1234 in" in line]
            print(mode, "attempt", count.read_text(), evidence)
            if retried or has(rows, "1234 in") or any("prior-id" in line.partition("Evidence")[2] for line in evidence):
                raise AssertionError("restart required a retry or retained stale evidence")
            if mode != "fail":
                session.send("new\r")
                session.wait_screen(lambda rows: has(rows, "88 in") and has(rows, "fresh-id"), 5, "fresh usage")
        finally:
            session.send("\x03\x03")
            status = session.wait_exit(5)
            print(status)
        if status != 0:
            raise AssertionError("viewer failed to exit cleanly")


for scenario in ["idle", "fail", "focus"]:
    replay(scenario)
