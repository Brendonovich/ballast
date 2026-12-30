// Pure installer text generators shared by build-cli.mjs and tests.

const joinCrlf = (lines) => lines.join("\r\n") + "\r\n";
const joinLf = (lines) => lines.join("\n");

// Stable version-independent wrapper installed at <prefix>/bin/ballast.cmd.
// It reads <prefix>/current at runtime instead of pinning a version directory.
export const windowsInstallShimLines = [
  "@echo off",
  "rem Installed by Ballast CLI. Re-run install.cmd to update; this wrapper follows the current version.",
  "setlocal",
  'set "BALLAST_INSTALL_ROOT=%~dp0.."',
  'for %%I in ("%~dp0..") do set "BALLAST_INSTALL_ROOT=%%~fI"',
  'set "BALLAST_VERSION="',
  'for /f "usebackq delims=" %%V in ("%BALLAST_INSTALL_ROOT%\\current") do if not defined BALLAST_VERSION set "BALLAST_VERSION=%%V"',
  "if not defined BALLAST_VERSION goto missing",
  'call "%BALLAST_INSTALL_ROOT%\\%BALLAST_VERSION%\\bin\\ballast.cmd" %*',
  "exit /b %ERRORLEVEL%",
  ":missing",
  'echo ballast: missing current version pointer at "%BALLAST_INSTALL_ROOT%\\current"; re-run install.cmd 1>&2',
  "exit /b 1",
];

export const windowsInstallShim = () => joinCrlf(windowsInstallShimLines);

const psSingleQuoted = (value) => "'" + value.replaceAll("'", "''") + "'";

const psArrayItems = (values) =>
  values.map((value, index) => "  " + psSingleQuoted(value) + (index === values.length - 1 ? "" : ","));

export const windowsInstallPs1 = () =>
  joinCrlf([
    "# Installs this Ballast CLI build. Defaults to %LOCALAPPDATA%\\ballast-cli; set BALLAST_PREFIX to change it.",
    "param(",
    '  [string]$Prefix = $(if ($env:BALLAST_PREFIX) { $env:BALLAST_PREFIX } else { Join-Path $env:LOCALAPPDATA "ballast-cli" })',
    ")",
    '$ErrorActionPreference = "Stop"',
    "$Prefix = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Prefix)",
    "$root = Split-Path -Parent $MyInvocation.MyCommand.Path",
    "$rootFull = [IO.Path]::GetFullPath($root)",
    '$version = (Get-Content -Raw (Join-Path $root "version.json") | ConvertFrom-Json).version',
    'if (-not $version) { throw "install: no version in $root\\version.json" }',
    "$destination = Join-Path $Prefix $version",
    "if (-not $rootFull.Equals([IO.Path]::GetFullPath($destination), [StringComparison]::OrdinalIgnoreCase)) {",
    "  if (Test-Path -LiteralPath $destination) { Remove-Item -LiteralPath $destination -Recurse -Force }",
    "  New-Item -ItemType Directory -Force -Path $destination | Out-Null",
    "  & robocopy $root $destination /E /NFL /NDL /NJH /NJS /NP | Out-Null",
    '  if ($LASTEXITCODE -ge 8) { throw "install: could not copy to $destination (robocopy exit $LASTEXITCODE)" }',
    "}",
    '$bin = Join-Path $Prefix "bin"',
    "New-Item -ItemType Directory -Force -Path $bin | Out-Null",
    '$current = Join-Path $Prefix "current"',
    '[IO.File]::WriteAllText($current, $version + "`r`n", [Text.Encoding]::ASCII)',
    '$launcher = Join-Path $bin "ballast.cmd"',
    "$script = @(",
    ...psArrayItems(windowsInstallShimLines),
    ")",
    '[IO.File]::WriteAllText($launcher, ($script -join "`r`n") + "`r`n", [Text.Encoding]::ASCII)',
    "Get-ChildItem -LiteralPath $Prefix -Directory | Where-Object {",
    '  $_.Name -ne $version -and $_.Name -ne "bin" -and (Test-Path -LiteralPath (Join-Path $_.FullName "version.json")) -and $_.FullName -ne $rootFull -and -not $rootFull.StartsWith($_.FullName + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)',
    "} | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }",
    '$userPath = [Environment]::GetEnvironmentVariable("Path", "User")',
    '$entries = @($userPath -split ";" | Where-Object { $_ -ne "" })',
    'if ($entries -notcontains $bin) { [Environment]::SetEnvironmentVariable("Path", (($entries + $bin) -join ";"), "User"); Write-Host "added $bin to the user PATH; open a new terminal to use it" }',
    'Write-Host "installed $launcher ($version)"',
    "",
  ]);

export const windowsInstallCmd = () =>
  joinCrlf([
    "@echo off",
    "rem Install this Ballast CLI build. Pass -Prefix <dir> to install elsewhere.",
    'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*',
    "",
  ]);

export const unixInstallSh = () =>
  joinLf([
    "#!/bin/sh",
    "# Install this CLI build. Defaults to ~/.local; set BALLAST_PREFIX to change it.",
    "set -eu",
    'root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'prefix=${BALLAST_PREFIX:-"$HOME/.local"}',
    `version=$(sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' "$root/version.json")`,
    '[ -n "$version" ] || { echo "install: no version in $root/version.json" >&2; exit 1; }',
    'destination="$prefix/share/ballast-cli/$version"',
    'mkdir -p "$prefix/share/ballast-cli"',
    'rm -rf "$destination"',
    'mkdir -p "$destination"',
    'cp -R "$root/." "$destination"',
    'ln -sfn "$destination" "$prefix/share/ballast-cli/current"',
    'mkdir -p "$prefix/bin"',
    'ln -sf "$prefix/share/ballast-cli/current/bin/ballast" "$prefix/bin/ballast"',
    "# Remove stale version directories now that current points at the new install.",
    'for candidate in "$prefix/share/ballast-cli"/*; do',
    '  [ -d "$candidate" ] || continue',
    "  name=${candidate##*/}",
    '  [ "$name" = "current" ] && continue',
    '  [ "$name" = "$version" ] && continue',
    '  [ -f "$candidate/version.json" ] || continue',
    '  case "$root" in "$candidate"|"$candidate"/*) continue ;; esac',
    '  rm -rf "$candidate"',
    "done",
    'echo "installed $prefix/bin/ballast ($version)"',
    'case ":$PATH:" in *":$prefix/bin:"*) ;; *) echo "add $prefix/bin to PATH" ;; esac',
    "",
  ]);