"""Scripted peer for event streaming and annotations. All output on stdout is protocol data."""
import json
import sys
import time

mode, log, name = sys.argv[1:]
accepts = ["decide"] if mode == "noevents" else ["decide", "event"]
for line in sys.stdin:
    item = json.loads(line)
    with open(log, "a", encoding="utf8") as stream:
        print(json.dumps(item), file=stream)
    if item["type"] == "hello":
        if mode == "dead":
            sys.exit(0)
        print(json.dumps(dict(type="hello", schema_version=1, name=name, version="0.1", accepts=accepts)), flush=True)
        if mode == "slow":
            time.sleep(30)
        continue
    if item["type"] == "event":
        continue
    call = item["call_id"]
    if mode == "slowdecide":
        time.sleep(1.4)
    if mode == "late" and item["tool_input"].get("path") == "slow":
        time.sleep(0.5)  # answers late; the caller has given up by then
    if mode == "annotate" or (mode == "rewrite_note" and not item["rewrite"]):
        good = dict(type="annotation", call_id=call, id="guard-receipt:1", sha256="a" * 64)
        for note in (good,
                     dict(good, id="has space"),
                     dict(good, sha256="xyz"),
                     dict(good, call_id="unknown-call"),
                     dict(good, id="smuggle", decision="allow"),
                     dict(good, id="second", sha256="b" * 64)):
            print(json.dumps(note), flush=True)
        print(json.dumps(dict(type="annotation", call_id=call, id="nope", sha256="c" * 64, decision="deny")), flush=True)
    print(json.dumps(dict(type="decision", call_id=call, decision="none", reason="")), flush=True)
