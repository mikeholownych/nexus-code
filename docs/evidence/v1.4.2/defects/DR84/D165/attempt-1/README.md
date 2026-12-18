# D165 · Active plan window

Linux with an isolated home and dedicated tmux socket. Base `b8f23fc226b88daa809210d5b376d30233a3cacb`, source `cf75e3c2b28e31bcee03b7d15a5bae3a035a13ab`. Before building each revision, run `export CARGO_TARGET_DIR="$(mktemp -d)"` and retain that variable for launch. Built both with `cargo build --locked --manifest-path core/Cargo.toml --bin nexus-tui` (exit 0). Run the snapshot procedure below interactively, resize with tmux resize-window and inspect visible rows using capture-pane. No provider involved.

Use eight milestones, Step1 through Step8. With Step1 active, the base displayed it at 58×14 but showed Steps 4–8 at 96×24 and 120×40, and 4–6 at 80×24. The patch retained Step1 in all four layouts. Repeat with Step4, Step8 and no active milestone. All 16 combinations showed the active item or, when idle, the tail in expanded layouts and No active milestone in compact mode.

Inline TestBackend controls in `core/src/bin/nexus_tui.rs` exercise the same renderer. Independent review and installed acceptance pending.

## Snapshot procedure

From the repository root, use the absolute CARGO_TARGET_DIR from the build. Change active to 4, 8 or 0 for the other plan cases. For D167 edit the generated detail before launching.

```sh
export HOME="$(mktemp -d)"
python3 - <<'SNAP' > "$HOME/snapshot.json"
import json
active = 1
def finding(title, detail):
    return dict(kind="finding", title=title, summary="result", detail=detail)
print(json.dumps(dict(model="fixture", workspace="repo", task_id="test",
    objective="review", context="sample", status="IDLE",
    plan=[dict(name=f"Step{i}", status="in_progress" if i == active else "pending")
          for i in range(1, 9)],
    activity=[finding("Short", "FirstRow\nSecondRow"),
              finding("Long", "wrap " * 230 + "EndMarker")])))
SNAP
"$CARGO_TARGET_DIR/debug/nexus-tui" "$HOME/snapshot.json"
```
