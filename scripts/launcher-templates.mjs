// Pure launcher/installer text generators shared by build-cli.mjs and tests.

const joinCrlf = (lines) => lines.join("\r\n") + "\r\n";
const joinLf = (lines) => lines.join("\n");

// Batch has no path-to-file-URL function, so build one with delayed-expansion
// substitutions. Percent must be encoded first so later replacements are not
// double-encoded. The result is e.g. file:///C:/Program%20Files/ballast/sdk-hook.mjs.
const windowsHookUrlLines = [
  'set "BALLAST_HOOK_PATH=%BALLAST_HOME%\\sdk-hook.mjs"',
  "setlocal EnableDelayedExpansion",
  'set "BALLAST_HOOK_URL=file:///!BALLAST_HOOK_PATH:\\=/!"',
  'set "BALLAST_HOOK_URL=!BALLAST_HOOK_URL:%%=%%25!"',
  'set "BALLAST_HOOK_URL=!BALLAST_HOOK_URL: =%%20!"',
  'set "BALLAST_HOOK_URL=!BALLAST_HOOK_URL:#=%%23!"',
  'set "BALLAST_HOOK_URL=!BALLAST_HOOK_URL:?=%%3F!"',
  'endlocal & set "BALLAST_HOOK_URL=%BALLAST_HOOK_URL%"',
];

export const windowsLauncher = ({ native }) => {
  const lines = [
    "@echo off",
    ...(native
      ? [
          "rem Ballast launcher: uses the native Blood runner for its commands and",
          "rem the bundled Node CLI for check and other CLI commands.",
        ]
      : [
          "rem Ballast CLI launcher: runs the bundled CLI next to this file's parent.",
        ]),
    "setlocal",
    'set "BALLAST_HOME=%~dp0.."',
    'for %%I in ("%~dp0..") do set "BALLAST_HOME=%%~fI"',
    'set "BALLAST_TOOLS_DIR=%BALLAST_HOME%\\tools"',
    'set "BALLAST_SDK_DIR=%BALLAST_HOME%\\sdk"',
  ];

  if (native) {
    lines.push(
      'if /I "%~1"=="inspect" goto native',
      'if /I "%~1"=="plan" goto native',
      'if /I "%~1"=="preflight" goto native',
      'if /I "%~1"=="schema" goto native',
      'if /I "%~1"=="run" goto native',
      'if /I "%~1"=="start" goto native',
      "goto node",
      ":native",
      'if not exist "%BALLAST_HOME%\\libexec\\ballast.exe" goto node',
      '"%BALLAST_HOME%\\libexec\\ballast.exe" %*',
      "exit /b %ERRORLEVEL%",
      ":node",
    );
  }

  lines.push(
    'set "BALLAST_NODE=node"',
    'if exist "%BALLAST_HOME%\\runtime\\node.exe" set "BALLAST_NODE=%BALLAST_HOME%\\runtime\\node.exe"',
    ...windowsHookUrlLines,
    '"%BALLAST_NODE%" --no-warnings=ExperimentalWarning --import "%BALLAST_HOOK_URL%" "%BALLAST_HOME%\\main.mjs" %*',
    "exit /b %ERRORLEVEL%",
  );

  return joinCrlf(lines);
};

export const unixLauncher = ({ native }) => {
  if (native) {
    return joinLf([
      "#!/bin/sh",
      "# Ballast launcher: resolves symlinks; uses the native Blood runner for",
      "# its commands and the bundled Node CLI for check and other CLI commands.",
      "self=$0",
      'while [ -L "$self" ]; do',
      '  target=$(readlink "$self")',
      "  case $target in",
      "    /*) self=$target ;;",
      '    *) self=$(dirname -- "$self")/$target ;;',
      "  esac",
      "done",
      'root=$(CDPATH= cd -- "$(dirname -- "$self")/.." && pwd)',
      'export BALLAST_TOOLS_DIR="$root/tools"',
      'export BALLAST_SDK_DIR="$root/sdk"',
      'case "${1:-}" in',
      "  inspect|plan|preflight|schema|run|start)",
      '    if [ -x "$root/libexec/ballast" ]; then',
      '      exec "$root/libexec/ballast" "$@"',
      "    fi",
      "    ;;",
      "esac",
      'if [ -x "$root/runtime/node" ]; then node="$root/runtime/node"; else node=node; fi',
      'exec "$node" --no-warnings=ExperimentalWarning --import "$root/sdk-hook.mjs" "$root/main.mjs" "$@"',
      "",
    ]);
  }
  return joinLf([
    "#!/bin/sh",
    "# Ballast CLI launcher: resolves symlinks and runs the bundled CLI.",
    "self=$0",
    'while [ -L "$self" ]; do',
    '  target=$(readlink "$self")',
    "  case $target in",
    "    /*) self=$target ;;",
    '    *) self=$(dirname -- "$self")/$target ;;',
    "  esac",
    "done",
    'root=$(CDPATH= cd -- "$(dirname -- "$self")/.." && pwd)',
    'if [ -x "$root/runtime/node" ]; then node="$root/runtime/node"; else node=node; fi',
    'export BALLAST_TOOLS_DIR="$root/tools"',
    'export BALLAST_SDK_DIR="$root/sdk"',
    'exec "$node" --no-warnings=ExperimentalWarning --import "$root/sdk-hook.mjs" "$root/main.mjs" "$@"',
    "",
  ]);
};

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
    '$version = (Get-Content -Raw (Join-Path $root "version.json") | ConvertFrom-Json).version',
    'if (-not $version) { throw "install: no version in $root\\version.json" }',
    "$destination = Join-Path $Prefix $version",
    "if (Test-Path -LiteralPath $destination) { Remove-Item -LiteralPath $destination -Recurse -Force }",
    "New-Item -ItemType Directory -Force -Path $destination | Out-Null",
    "& robocopy $root $destination /E /NFL /NDL /NJH /NJS /NP | Out-Null",
    'if ($LASTEXITCODE -ge 8) { throw "install: could not copy to $destination (robocopy exit $LASTEXITCODE)" }',
    '$bin = Join-Path $Prefix "bin"',
    "New-Item -ItemType Directory -Force -Path $bin | Out-Null",
    '$current = Join-Path $Prefix "current"',
    '[IO.File]::WriteAllText($current, $version + "`r`n", [Text.Encoding]::ASCII)',
    '$launcher = Join-Path $bin "ballast.cmd"',
    "$script = @(",
    ...psArrayItems(windowsInstallShimLines),
    ")",
    '[IO.File]::WriteAllText($launcher, ($script -join "`r`n") + "`r`n", [Text.Encoding]::ASCII)',
    '$rootFull = [IO.Path]::GetFullPath($root)',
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
