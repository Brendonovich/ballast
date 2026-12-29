#!/bin/bash
# Install the Blood 0.0.19 toolchain that Artery builds services/oauth with.
set -euo pipefail
cd "$(dirname "$0")/.."
dest=.toolchain/blood-0.0.19
if [[ -x "$dest/blood" ]]; then
  exit 0
fi
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) host=macos-arm64 ;;
  Linux-x86_64) host=linux-x86_64 ;;
  Linux-aarch64) host=linux-arm64 ;;
  *) echo "No Blood 0.0.19 archive for $(uname -sm)" >&2; exit 1 ;;
esac
mkdir -p "$dest"
curl -fsSL "https://github.com/anomalyco/blood/releases/download/v0.0.19/blood-0.0.19-${host}.tar.gz" | tar xz -C "$dest"
"$dest/blood" --version
