#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
rev=eac01e7bd6eb19fefa2131d675ab18b9888f8d66
repo=${BLOOD_REPO:-$HOME/github.com/anomalyco/blood-private}

blood_bin=.toolchain/blood
if [[ -x .toolchain/bin/blood.exe ]]; then blood_bin=.toolchain/bin/blood.exe
elif [[ -x .toolchain/blood.exe ]]; then blood_bin=.toolchain/blood.exe
fi

if [[ ! -x "$blood_bin" ]]; then
  if [[ -x "$HOME/github.com/brendonovich/blood-rec/.toolchain/blood" ]]; then
    mkdir -p .toolchain
    cp "$HOME/github.com/brendonovich/blood-rec/.toolchain/blood" .toolchain/blood
    cp "$HOME/github.com/brendonovich/blood-rec/.toolchain/revision" .toolchain/revision 2>/dev/null || echo "$rev" > .toolchain/revision
  else
    node scripts/bootstrap-blood.mjs --no-load
    blood_bin=.toolchain/blood
    if [[ -x .toolchain/bin/blood.exe ]]; then blood_bin=.toolchain/bin/blood.exe
    elif [[ -x .toolchain/blood.exe ]]; then blood_bin=.toolchain/blood.exe
    fi
  fi
fi

if [[ ! -d std ]]; then
  if [[ -d "$repo/std" && -d "$repo/.git" ]]; then
    mkdir -p std
    git -C "$repo" archive "$rev" std | tar xf -
  elif [[ -d "$HOME/github.com/brendonovich/blood-rec/std" ]]; then
    cp -R "$HOME/github.com/brendonovich/blood-rec/std" ./std
  else
    node scripts/bootstrap-blood.mjs --no-load
  fi
fi

"$blood_bin" load .