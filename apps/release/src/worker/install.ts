import { baseHeaders } from "../core/http"
import { requireRegistered, type Store } from "../core/releases"

/** Installer names served beside the aliases: /<app>/<artifact>/<channel>/install.sh (POSIX) and .ps1 (Windows). */
export const INSTALL_SCRIPTS = ["install.sh", "install.ps1"] as const
export type InstallScript = (typeof INSTALL_SCRIPTS)[number]

export function isInstallScript(value: string): value is InstallScript {
  return (INSTALL_SCRIPTS as readonly string[]).includes(value)
}

/**
 * GET /<app>/<artifact>/<channel>/install.sh|install.ps1: a bootstrap that
 * downloads the channel's current archive for this machine, checks it against
 * the release service's SHA-256 and runs the archive's own installer. It never
 * changes which build is current, so it is cached like the aliases.
 */
export async function install(request: Request, store: Store, origin: string, app: string, artifact: string, channel: string, script: InstallScript) {
  requireRegistered(store.registry, { app, artifact, channel })
  const release = `${origin}/release`
  const body = script === "install.sh" ? posix(release, app, artifact, channel) : windows(release, app, artifact, channel)
  const headers = baseHeaders()
  headers.set("content-type", "text/plain; charset=utf-8")
  headers.set("cache-control", "public, max-age=300")
  return new Response(request.method === "HEAD" ? null : body, { headers })
}

const posix = (release: string, app: string, artifact: string, channel: string) => String.raw`#!/bin/sh
# Installs the Ballast CLI from its release service.
#
#   curl -fsSL ${release}/${app}/${artifact}/${channel}/install.sh | sh
#
# Downloads the channel's current archive for this machine, verifies its SHA-256
# against the release service and runs the archive's installer, which honours
# BALLAST_PREFIX (default ~/.local). Needs Node >= 22.18, curl and tar.
set -eu

release='${release}'
app='${app}'
artifact='${artifact}'
channel='${channel}'

say() { printf '%s\n' "$*" >&2; }
die() { say "install: $*"; exit 1; }

for command in node curl tar; do
  command -v "$command" > /dev/null 2>&1 || die "needs $command"
done
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)' \
  || die "needs Node >= 22.18 (found $(node --version))"

case "$(uname -s)" in
  Darwin) os=macos ;;
  Linux) os=linux ;;
  *) die "unsupported operating system $(uname -s)" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) cpu=x64 ;;
  arm64 | aarch64) cpu=arm64 ;;
  *) die "unsupported architecture $(uname -m)" ;;
esac
target="$os-$cpu"

info_url="$release/$app/$artifact/$channel/$target/info"
info=$(curl -fsSL "$info_url") || die "no $channel build for $target ($info_url)"
field() { printf '%s' "$info" | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => process.stdout.write(String(JSON.parse(s)[process.argv[1]] ?? "")))' "$1"; }
version=$(field version)
sha256=$(field sha256)
url=$(field url)
[ -n "$version" ] && [ -n "$sha256" ] && [ -n "$url" ] || die "the release service returned an incomplete build"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
archive="$work/ballast-cli-$version-$target.tar.gz"
say "downloading ballast $version ($target)"
curl -fsSL "$url" -o "$archive" || die "could not download $url"
actual=$(node -e 'const { createHash } = require("crypto"); const { readFileSync } = require("fs"); process.stdout.write(createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"))' "$archive")
[ "$actual" = "$sha256" ] || die "download SHA-256 $actual does not match the release's $sha256"
mkdir -p "$work/archive"
tar -xzf "$archive" -C "$work/archive" --strip-components=1 || die "could not extract the archive"
"$work/archive/install.sh"
`

const windows = (release: string, app: string, artifact: string, channel: string) => String.raw`# Installs the Ballast CLI on Windows from its release service.
#
#   irm ${release}/${app}/${artifact}/${channel}/install.ps1 | iex
#
# Downloads the channel's current archive, verifies its SHA-256 against the
# release service and runs the archive's installer, which honours BALLAST_PREFIX
# (default %LOCALAPPDATA%/ballast-cli). Needs Node >= 22.18 and tar.
$ErrorActionPreference = "Stop"

$release = '${release}'
$app = '${app}'
$artifact = '${artifact}'
$channel = '${channel}'

function Fail([string]$message) {
  Write-Error "install: $message"
  exit 1
}

foreach ($command in @("node", "tar")) {
  if (-not (Get-Command $command -ErrorAction SilentlyContinue)) { Fail "needs $command" }
}
$nodeVersion = [version]((& node --version).Trim() -replace "^v", "")
if ($nodeVersion -lt [version]"22.18.0") { Fail "needs Node >= 22.18 (found $(& node --version))" }

$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$cpu = switch ($arch) {
  "AMD64" { "x64" }
  "ARM64" { "arm64" }
  default { Fail "unsupported architecture $arch" }
}
$target = "windows-$cpu"
$infoUrl = "$release/$app/$artifact/$channel/$target/info"
try {
  $info = Invoke-RestMethod -Uri $infoUrl -UseBasicParsing
} catch {
  Fail "no $channel build for $target ($infoUrl)"
}

$work = Join-Path ([IO.Path]::GetTempPath()) ("ballast-install-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $work | Out-Null
try {
  $archive = Join-Path $work "ballast-cli-$($info.version)-$($target).zip"
  Write-Host "downloading ballast $($info.version) ($target)"
  Invoke-WebRequest -Uri $info.url -OutFile $archive -UseBasicParsing
  $actual = (Get-FileHash -Algorithm SHA256 -Path $archive).Hash.ToLowerInvariant()
  if ($actual -ne $info.sha256) { Fail "download SHA-256 $actual does not match the release's $($info.sha256)" }
  $extracted = Join-Path $work "archive"
  New-Item -ItemType Directory -Force -Path $extracted | Out-Null
  & tar -xf $archive -C $extracted --strip-components=1
  if ($LASTEXITCODE -ne 0) { Fail "could not extract the archive" }
  & (Join-Path $extracted "install.cmd")
  if ($LASTEXITCODE -ne 0) { Fail "the archive's installer failed" }
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
`
