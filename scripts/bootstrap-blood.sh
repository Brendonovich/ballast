#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
rev=eac01e7bd6eb19fefa2131d675ab18b9888f8d66
repo=${BLOOD_REPO:-$HOME/github.com/anomalyco/blood-private}

if [[ ! -x .toolchain/blood ]]; then
  if [[ -x "$HOME/github.com/brendonovich/blood-rec/.toolchain/blood" ]]; then
    mkdir -p .toolchain
    cp "$HOME/github.com/brendonovich/blood-rec/.toolchain/blood" .toolchain/blood
    cp "$HOME/github.com/brendonovich/blood-rec/.toolchain/revision" .toolchain/revision 2>/dev/null || echo "$rev" > .toolchain/revision
  else
    echo "No .toolchain/blood found. Build or copy the Blood toolchain (see blood-rec scripts/bootstrap.sh) and retry." >&2
    exit 1
  fi
fi

if [[ ! -d std ]]; then
  if [[ -d "$repo/std" && -d "$repo/.git" ]]; then
    mkdir -p std
    git -C "$repo" archive "$rev" std | tar xf -
  elif [[ -d "$HOME/github.com/brendonovich/blood-rec/std" ]]; then
    cp -R "$HOME/github.com/brendonovich/blood-rec/std" ./std
  else
    echo "No std/ snapshot found; set BLOOD_REPO to an anomalyco/blood checkout." >&2
    exit 1
  fi
fi

.toolchain/blood load .