#!/usr/bin/env bash
set -euo pipefail

# Configure Chromium's sandbox helper only on disposable Linux CI runners.
[[ "${GITHUB_ACTIONS:-}" == true && "$(uname -s)" == Linux ]] || exit 1
reference="$(cd "$(dirname "$0")/.." && pwd)/node_modules/electron/dist/chrome-sandbox"
helper="${1:?sandbox helper path required}"
[[ -f "$helper" && ! -L "$helper" && -f "$reference" ]]
cmp -s "$reference" "$helper" || { echo "Electron sandbox helper differs from verified distribution" >&2; exit 1; }
sudo chown root:root "$helper"
sudo chmod 4755 "$helper"
