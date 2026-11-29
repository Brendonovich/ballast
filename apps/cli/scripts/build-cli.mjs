#!/usr/bin/env node
// Packages the ballast CLI and its service for this platform as a release archive:
//
//   <out>/ballast-cli-<version>-<target>.tar.gz   Linux and macOS
//   <out>/ballast-cli-<version>-<target>.zip      Windows
//     ballast-cli-<version>-<target>/bin/ballast   launcher (resolves symlinks; POSIX, and Git Bash on Windows)
//     .../bin/ballast.cmd                          launcher for cmd.exe and PowerShell (Windows)
//     .../main.mjs, plan-worker.mjs, web/, node_modules/, version.json
//     .../install.sh                               copies it under ~/.local and links bin/ballast (Linux and macOS)
//     .../install.ps1, install.cmd                 copies it under %LOCALAPPDATA%\ballast-cli and adds bin to PATH (Windows)
//
// It builds apps/web and apps/cli/dist-service first (skip with
// BALLAST_SERVICE_SKIP_WEB_BUILD=1 / BALLAST_SERVICE_SKIP_BUILD=1). BALLAST_VERSION
// stamps the release version; without it the service's own version is used.
//
// Run with `pnpm --filter @ballast/cli build:cli` or
// `node apps/cli/scripts/build-cli.mjs --out <dir>`.
import { spawn } from "node:child_process";
import { chmod, cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const agentRoot = path.resolve(here, "..");
const repoRoot = path.resolve(agentRoot, "..", "..");
const serviceDir = path.join(agentRoot, "dist-service");

const argument = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};

const run = (command, args, cwd, env = process.env) =>
  new Promise((resolve, reject) => {
    // pnpm is pnpm.cmd on Windows, which only a shell runs.
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
      env,
      shell: process.platform === "win32",
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(command + " " + args.join(" ") + " exited with " + code));
    });
  });

/** The release target name, matching .github/release/plan.sh and the updater's platform names. */
export const targetName = (platform = process.platform, arch = process.arch) => {
  const os = platform === "darwin" ? "macos" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : platform;
  const cpu = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : arch;
  return os + "-" + cpu;
};

const target = targetName();
if (!/^[a-z0-9]+(?:-[a-z0-9_]+){0,3}$/.test(target)) {
  throw new Error("unsupported release target " + target);
}

const out = path.resolve(argument("--out") ?? path.join(agentRoot, "dist", "cli-release"));

if (process.env.BALLAST_SERVICE_SKIP_BUILD !== "1") {
  if (process.env.BALLAST_SERVICE_SKIP_WEB_BUILD !== "1") {
    await run("pnpm", ["--filter", "@ballast/web", "build"], repoRoot);
  }
  await run(process.execPath, [path.join(agentRoot, "scripts", "build-service.mjs")], repoRoot, {
    ...process.env,
    ...(process.env.BALLAST_VERSION ? { BALLAST_SERVICE_VERSION: process.env.BALLAST_VERSION } : {}),
  });
}

const readVersion = async () => {
  if (process.env.BALLAST_VERSION) return process.env.BALLAST_VERSION;
  try {
    const parsed = JSON.parse(await readFile(path.join(serviceDir, "version.json"), "utf8"));
    if (typeof parsed?.version === "string" && parsed.version.length > 0) return parsed.version;
  } catch {
    // fall through to package.json
  }
  return JSON.parse(await readFile(path.join(agentRoot, "package.json"), "utf8")).version;
};

const windows = process.platform === "win32";
const version = await readVersion();
const name = `ballast-cli-${version}-${target}`;
const work = path.join(out, "stage");
const stage = path.join(work, name);
const archive = path.join(out, name + (windows ? ".zip" : ".tar.gz"));

await rm(work, { recursive: true, force: true });
await mkdir(path.join(stage, "bin"), { recursive: true });
await cp(serviceDir, stage, { recursive: true, dereference: true });

// Stamp the release channel and service so `ballast upgrade` knows where to
// check. Local builds leave them out and refuse to update themselves.
const channel = process.env.BALLAST_CHANNEL || undefined;
const releaseOrigin = process.env.BALLAST_RELEASE_ORIGIN?.replace(/\/+$/, "") || undefined;
if (channel !== undefined) {
  if (channel !== "stable" && channel !== "dev") {
    throw new Error("BALLAST_CHANNEL must be stable or dev, not " + channel);
  }
  if (releaseOrigin === undefined || releaseOrigin === "") {
    throw new Error("BALLAST_CHANNEL needs BALLAST_RELEASE_ORIGIN, the release service URL");
  }
  await writeFile(
    path.join(stage, "release.json"),
    JSON.stringify({ app: "ballast", artifact: "cli", channel, origin: releaseOrigin }, null, 2) + "\n",
    "utf8",
  );
}

// The launcher follows symlinks before locating main.mjs, so `ln -s` from a PATH
// directory (as bin/install.sh does) keeps working.
await writeFile(
  path.join(stage, "bin", "ballast"),
  [
    "#!/bin/sh",
    "# Ballast CLI launcher: resolves symlinks and runs the bundled service entry.",
    "self=$0",
    'while [ -L "$self" ]; do',
    '  target=$(readlink "$self")',
    '  case $target in',
    "    /*) self=$target ;;",
    '    *) self=$(dirname -- "$self")/$target ;;',
    "  esac",
    "done",
    'root=$(CDPATH= cd -- "$(dirname -- "$self")/.." && pwd)',
    'exec node --no-warnings=ExperimentalWarning "$root/main.mjs" "$@"',
    "",
  ].join("\n"),
  "utf8",
);
await chmod(path.join(stage, "bin", "ballast"), 0o755);

if (windows) {
  // %~dp0 ends with a backslash, so this is <stage>\main.mjs. CRLF: cmd.exe reads .cmd lines itself.
  await writeFile(
    path.join(stage, "bin", "ballast.cmd"),
    [
      "@echo off",
      "rem Ballast CLI launcher: runs the bundled service entry next to this file's parent.",
      'node --no-warnings=ExperimentalWarning "%~dp0..\\main.mjs" %*',
      "",
    ].join("\r\n"),
    "utf8",
  );

  // Install under <prefix>\<version> and write <prefix>\bin\ballast.cmd, defaulting to
  // %LOCALAPPDATA%\ballast-cli. robocopy, not Copy-Item: the stage is deeper than MAX_PATH.
  await writeFile(
    path.join(stage, "install.ps1"),
    [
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
      "Get-ChildItem -Path $Prefix -Directory -Filter \"*.old-*\" -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue",
      "if (Test-Path $destination) {",
      "  # A running service keeps its native addons locked; move that build aside instead of failing.",
      "  try { Remove-Item -Recurse -Force $destination }",
      '  catch { Rename-Item -Path $destination -NewName ("{0}.old-{1}" -f $version, (Get-Random)) }',
      "}",
      "New-Item -ItemType Directory -Force -Path $destination | Out-Null",
      "& robocopy $root $destination /E /NFL /NDL /NJH /NJS /NP | Out-Null",
      'if ($LASTEXITCODE -ge 8) { throw "install: could not copy to $destination (robocopy exit $LASTEXITCODE)" }',
      '$bin = Join-Path $Prefix "bin"',
      "New-Item -ItemType Directory -Force -Path $bin | Out-Null",
      '$launcher = Join-Path $bin "ballast.cmd"',
      "$script = @(",
      '  "@echo off",',
      '  "rem Installed by Ballast CLI $version. Re-run install.cmd to update.",',
      '  "node --no-warnings=ExperimentalWarning `"%~dp0..\\$version\\main.mjs`" %*"',
      ")",
      '[IO.File]::WriteAllText($launcher, ($script -join "`r`n") + "`r`n", [Text.Encoding]::ASCII)',
      '$userPath = [Environment]::GetEnvironmentVariable("Path", "User")',
      '$entries = @($userPath -split ";" | Where-Object { $_ -ne "" })',
      "if ($entries -notcontains $bin) {",
      '  [Environment]::SetEnvironmentVariable("Path", (($entries + $bin) -join ";"), "User")',
      '  Write-Host "added $bin to the user PATH; open a new terminal to use it"',
      "}",
      'Write-Host "installed $launcher ($version)"',
      "",
    ].join("\r\n"),
    "utf8",
  );
  await writeFile(
    path.join(stage, "install.cmd"),
    [
      "@echo off",
      "rem Install this Ballast CLI build. Pass -Prefix <dir> to install elsewhere.",
      'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*',
      "",
    ].join("\r\n"),
    "utf8",
  );
} else {
  // Install under <prefix>/share/ballast-cli/<version> and link <prefix>/bin/ballast.
  await writeFile(
    path.join(stage, "install.sh"),
    [
      "#!/bin/sh",
      "# Install this CLI build. Defaults to ~/.local; set BALLAST_PREFIX to change it.",
      "set -eu",
      'root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      'prefix=${BALLAST_PREFIX:-"$HOME/.local"}',
      'version=$(node -p "require(\'$root/version.json\').version")',
      '[ -n "$version" ] || { echo "install: no version in $root/version.json" >&2; exit 1; }',
      'destination="$prefix/share/ballast-cli/$version"',
      'mkdir -p "$prefix/share/ballast-cli"',
      'rm -rf "$destination"',
      'mkdir -p "$destination"',
      'cp -R "$root/." "$destination"',
      'ln -sfn "$destination" "$prefix/share/ballast-cli/current"',
      'mkdir -p "$prefix/bin"',
      'ln -sf "$prefix/share/ballast-cli/current/bin/ballast" "$prefix/bin/ballast"',
      'echo "installed $prefix/bin/ballast ($version)"',
      'case ":$PATH:" in *":$prefix/bin:"*) ;; *) echo "add $prefix/bin to PATH" ;; esac',
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(path.join(stage, "install.sh"), 0o755);
}

await mkdir(out, { recursive: true });
await rm(archive, { force: true });
if (windows) {
  // Use Windows' bsdtar, not Git Bash's GNU tar (which cannot write zip).
  // Unlike Expand-Archive, bsdtar handles paths past MAX_PATH.
  const systemTar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  await run(systemTar, ["--format", "zip", "-cf", archive, name], work);
} else {
  await run("tar", ["-czf", archive, name], work);
}

const { size } = await stat(archive);
console.log(`[build-cli] ${target} ${version} -> ${archive} (${(size / 1024 / 1024).toFixed(1)} MiB)`);
