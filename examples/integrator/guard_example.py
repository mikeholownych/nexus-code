#!/usr/bin/env python3
"""A minimal Nexus integrator. It can refuse a call; it can never approve one.

Nexus starts this program and talks to it in newline-delimited JSON on stdin and stdout.
Everything printed to stdout must be protocol data. Write diagnostics to stderr.
"""
import hashlib
import json
import sys

NAME = sys.argv[1] if len(sys.argv) > 1 else "example-guard"
VERSION = "0.1.0"
BLOCKED = ("rm -rf", "git push --force")


def send(message):
    print(json.dumps(message), flush=True)


def decide(request):
    """Return ("none" | "deny" | "escalate", reason). "none" means this program has no objection."""
    command = str(request["tool_input"].get("command", ""))
    if request["tool_name"] == "run_command" and any(text in command for text in BLOCKED):
        return "deny", "policy: destructive command"
    return "none", ""


for line in sys.stdin:
    message = json.loads(line)
    if message["type"] == "hello":
        if message["schema_version"] != 1:
            sys.exit(1)  # a version this program does not speak: Nexus treats it as unavailable
        send({"type": "hello", "schema_version": 1, "name": NAME, "version": VERSION, "accepts": ["decide", "event"]})
    elif message["type"] == "decide":
        decision, reason = decide(message)
        # Keep your own record of the decision outside Nexus; hand Nexus only its id and hash.
        record = json.dumps({"call_id": message["call_id"], "decision": decision}, sort_keys=True)
        send({"type": "annotation", "call_id": message["call_id"], "id": "example:" + message["call_id"][:24],
              "sha256": hashlib.sha256(record.encode()).hexdigest()})
        send({"type": "decision", "call_id": message["call_id"], "decision": decision, "reason": reason})
    # "event" messages carry no answer. Read them, never reply.
