#!/usr/bin/env python3
"""Apply community settings using an explicitly authenticated GitHub CLI.

Default is a local plan. Does not modify protections, releases, or collaborators.
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys
from urllib.parse import quote

REPO = "mikeholownych/nexus-code"
ROOT = Path(__file__).resolve().parents[1]
DESCRIPTION = "Local coding agent with a terminal UI, Rust workspace tools, and local or cloud inference."
TOPICS = ["coding-agent", "terminal", "rust", "typescript", "local-ai", "developer-tools"]


def api(method, endpoint, body=None):
    command = ["gh", "api", "--hostname", "github.com", "--method", method, endpoint]
    payload = None
    if body is not None:
        command += ["--input", "-"]
        payload = json.dumps(body)
    result = subprocess.run(command, input=payload, text=True, capture_output=True)
    if result.returncode:
        # Do not dump arbitrary API response content or authentication diagnostics.
        raise RuntimeError(f"{method} {endpoint} failed (exit {result.returncode}); inspect permissions in GitHub")
    return json.loads(result.stdout) if result.stdout.strip() else None


def object_payload(value):
    """Return an object-shaped API payload, so null or malformed JSON fails verification cleanly."""
    return value if isinstance(value, dict) else {}


def fetch_existing_labels(prefix):
    """Return existing label names, lowercased and mapped to their API objects, or None if any page is malformed."""
    existing = {}
    page = 1
    while True:
        batch = api("GET", prefix + f"/labels?per_page=100&page={page}")
        if not isinstance(batch, list) or any(
            not isinstance(item, dict) or not isinstance(item.get("name"), str) or not item["name"]
            for item in batch
        ):
            return None
        existing.update({item["name"].lower(): item for item in batch})
        if len(batch) < 100:
            break
        page += 1
    return existing


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Apply settings with the authenticated admin account")
    args = parser.parse_args()
    labels = json.loads((ROOT / ".github/labels.json").read_text())
    plan = {"repository": REPO, "description": DESCRIPTION, "topics": TOPICS,
            "enable": ["issues", "discussions", "private vulnerability reporting", "Dependabot alerts", "Dependabot security updates", "secret scanning", "secret push protection"],
            "labels": labels, "preserve": ["rulesets", "collaborators", "visibility", "release state", "existing unrelated labels"]}
    print(json.dumps(plan, indent=2))
    if not args.apply:
        return 0
    prefix = f"repos/{REPO}"
    before = object_payload(api("GET", prefix))
    if not object_payload(before.get("permissions")).get("admin"):
        raise RuntimeError("An authenticated repository administrator is required")
    existing_topics = before.get("topics")
    if not isinstance(existing_topics, list) or not all(isinstance(topic, str) for topic in existing_topics):
        print("UNRESOLVED: Repository topics could not be read; no settings were changed.", file=sys.stderr)
        return 1

    failures = []
    existing = fetch_existing_labels(prefix)
    if existing is None:
        print("UNRESOLVED: GitHub labels could not be read; no settings were changed.", file=sys.stderr)
        return 1

    api("PATCH", prefix, {"description": DESCRIPTION, "has_issues": True, "has_discussions": True})
    api("PUT", prefix + "/topics", {"names": sorted(set(existing_topics) | set(TOPICS))})
    operations = [("PUT", "/private-vulnerability-reporting", None),
                  ("PUT", "/vulnerability-alerts", None),
                  ("PUT", "/automated-security-fixes", None),
                  ("PATCH", "", {"security_and_analysis": {"secret_scanning": {"status": "enabled"},
                                      "secret_scanning_push_protection": {"status": "enabled"}}})]
    for method, suffix, body in operations:
        try:
            api(method, prefix + suffix, body)
            print(f"Applied {method} {suffix or '/repository'}")
        except RuntimeError as error:
            failures.append(str(error))
    for label in labels:
        old = existing.get(label["name"].lower())
        if old:
            api("PATCH", prefix + "/labels/" + quote(old["name"], safe=""),
                {"new_name": label["name"], "color": label["color"], "description": label["description"]})
        else:
            api("POST", prefix + "/labels", label)
    after = object_payload(api("GET", prefix))
    expected = {"description": DESCRIPTION, "has_issues": True, "has_discussions": True}
    for name, value in expected.items():
        if after.get(name) != value:
            failures.append(f"Repository {name} did not verify")
    actual_topics = after.get("topics")
    if not isinstance(actual_topics, list) or not all(isinstance(topic, str) for topic in actual_topics) or not set(TOPICS).issubset(actual_topics):
        failures.append("Repository topics did not verify")
    security = object_payload(after.get("security_and_analysis"))
    for name in ("secret_scanning", "secret_scanning_push_protection"):
        if object_payload(security.get(name)).get("status") != "enabled":
            failures.append(f"{name} did not verify enabled")
    try:
        private = object_payload(api("GET", prefix + "/private-vulnerability-reporting"))
        if not private.get("enabled"):
            failures.append("Private vulnerability reporting did not verify enabled")
    except RuntimeError as error:
        failures.append(str(error))
    # A successful GET is the API's enabled signal for vulnerability alerts.
    try:
        api("GET", prefix + "/vulnerability-alerts")
    except RuntimeError as error:
        failures.append(str(error))
    try:
        fixes = object_payload(api("GET", prefix + "/automated-security-fixes"))
        if not fixes.get("enabled") or fixes.get("paused") is not False:
            failures.append("Dependabot security updates did not verify enabled and unpaused")
    except RuntimeError as error:
        failures.append(str(error))
    # Read back individual labels; successful mutations alone do not establish effective state.
    for label in labels:
        try:
            actual = object_payload(api("GET", prefix + "/labels/" + quote(label["name"], safe="")))
            if any(actual.get(key) != value for key, value in label.items()):
                failures.append(f"Label {label['name']} did not verify")
        except RuntimeError as error:
            failures.append(str(error))
    if not failures:
        print("Configured metadata, labels and security settings verified. Effective scanning coverage still needs review.")
    for failure in failures:
        print("UNRESOLVED: " + failure, file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, AssertionError) as error:
        print(str(error) or "Settings verification failed", file=sys.stderr)
        sys.exit(1)
