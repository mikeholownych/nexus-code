#!/usr/bin/env bash
set -euo pipefail

ROOT=${1:?usage: stage-package-license.sh SOURCE_ROOT PACKAGE_ROOT}
PKG=${2:?usage: stage-package-license.sh SOURCE_ROOT PACKAGE_ROOT}
mkdir -p "$PKG"
cp "$ROOT/LICENSE" "$PKG/LICENSE"
cp "$ROOT/core/LICENSE-APACHE" "$PKG/LICENSE-APACHE"
