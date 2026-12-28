#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! -x .toolchain/blood ]]; then
  echo "Missing .toolchain/blood; copy or build the Blood toolchain first (see README)." >&2
  exit 1
fi
.toolchain/blood test blood
.toolchain/blood build ballast.main -o .build/ballast --dev
node test/blood-integration.mjs
if command -v python3 >/dev/null 2>&1; then
  python3 test/blood-tui.py
else
  echo "skipping TUI pty test (python3 not found)"
fi