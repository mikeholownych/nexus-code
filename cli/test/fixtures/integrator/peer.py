"""Scripted peer. All output on stdout is protocol data."""
import json
import sys
import time

mode, log, name = sys.argv[1:]
for line in sys.stdin:
    item = json.loads(line)
    with open(log, "a", encoding="utf8") as stream:
        print(json.dumps(item), file=stream)
    if item["type"] == "hello":
        print(json.dumps(dict(type="hello", schema_version=2 if mode == "mismatch" else 1,
                              name=name, version="0.1", accepts=["decide", "event"])), flush=True)
        continue
    if item["type"] == "event":
        continue
    if mode == "crash":
        sys.exit(1)
    if mode == "timeout":
        time.sleep(15)
    if mode in ("garbage", "overflow"):
        print("?" * (1048577 if mode == "overflow" else 1), flush=True)
        continue
    decision = ("deny" if item["rewrite"] else "none") if mode == "rewrite" else mode
    print(json.dumps(dict(type="decision", call_id="wrong" if mode == "wrong" else item["call_id"],
                          decision="none" if mode == "wrong" else decision, reason="peer says stop")), flush=True)
