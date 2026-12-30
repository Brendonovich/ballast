#!/usr/bin/env node
// Builds a self-contained Ballast CLI bundle for the current platform:
//
//   dist/ballast-cli-<version>-<target>.tar.gz   macOS and Linux
//   dist/ballast-cli-<version>-<target>.zip      Windows
//
// The archive contains the native Blood runner (libexec/ballast), the bundled
// script bridge (bridge/main.mjs), the bundled CLI (main.mjs) for commands not
// yet ported to Blood, the bundled Node runtime, OpenTUI's native library,
// launchers and installers, the SDK packages for user scripts, and the oxlint
// configuration used by `ballast check`.
//
// Usage:
//   node scripts/build-cli.mjs [--version X.Y.Z] [--target TARGET] [--out DIR]
//   node scripts/build-cli.mjs --no-node   (omit the bundled Node runtime)
//   node scripts/build-cli.mjs --no-blood  (omit the native Blood runner)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

const arg = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};
const hasFlag = (name) => process.argv.includes(name);

const targetName = (platform = process.platform, arch = process.arch) => {
  const os = platform === "darwin" ? "macos" : platform === "linux" ? "linux" : platform === "win32" ? "windows" : platform;
  const cpu = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : arch;
  return `${os}-${cpu}`;
};

const target = arg("--target") ?? targetName();
if (!/^(macos-(arm64|x64)|linux-(x64|arm64)|windows-x64)$/.test(target)) {
  throw new Error(`Unsupported target "${target}"`);
}
const hostTarget = targetName();
if (target !== hostTarget) {
  throw new Error(`Cross-building ${target} on ${hostTarget} is not supported; build on a ${target} runner`);
}

const version =
  arg("--version") ??
  process.env.BALLAST_VERSION ??
  readFileSync(path.join(repoRoot, "VERSION"), "utf8").trim();

const out = path.resolve(arg("--out") ?? path.join(repoRoot, "dist"));
const windows = process.platform === "win32";
const name = `ballast-cli-${version}-${target}`;
const work = path.join(out, "stage");
const stage = path.join(work, name);
const archive = path.join(out, name + (windows ? ".zip" : ".tar.gz"));
const bundleNode = !hasFlag("--no-node");
const bundleBlood = !hasFlag("--no-blood");

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
    ...options,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}`);
  }
};

const requireTool = (command) => {
  const result = spawnSync(command, ["--version"], { stdio: "ignore" });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`missing required build tool: ${command}`);
  }
};

const resolveBlood = () => {
  const candidates = [
    process.env.BLOOD_BIN,
    path.join(repoRoot, ".toolchain", "bin", windows ? "blood.exe" : "blood"),
    path.join(repoRoot, ".toolchain", windows ? "blood.exe" : "blood"),
    windows ? "blood.exe" : "blood",
  ].filter((candidate) => candidate !== undefined && candidate.length > 0);
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["-V"], {
      cwd: repoRoot,
      stdio: "ignore",
      shell: process.platform === "win32",
    });
    if (result.error === undefined && result.status === 0) return candidate;
  }
  throw new Error(
    "missing Blood toolchain: expected .toolchain/blood (or set BLOOD_BIN); run scripts/bootstrap-blood.sh or pass --no-blood",
  );
};

const opentuiLibrary = (platform, arch) => {
  if (platform === "darwin" && arch === "arm64") {
    return path.join(repoRoot, "libs", "opentui", "libopentui.dylib");
  }
  if (platform === "darwin" && arch === "x64") {
    return path.join(repoRoot, "libs", "opentui", "darwin-x64", "libopentui.dylib");
  }
  if (platform === "win32" && arch === "x64") {
    return path.join(repoRoot, "libs", "opentui", "win32-x64", "opentui.dll");
  }
  if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
    return path.join(repoRoot, "libs", "opentui", `linux-${arch}`, "libopentui.so");
  }
  throw new Error(`no bundled OpenTUI library for ${platform}-${arch}`);
};

requireTool("bun");
if (!windows) requireTool("tar");

rmSync(work, { recursive: true, force: true });
mkdirSync(path.join(stage, "bin"), { recursive: true });
mkdirSync(path.join(stage, "bridge"), { recursive: true });
mkdirSync(path.join(stage, "sdk", "node_modules", "@ballast"), { recursive: true });
mkdirSync(path.join(stage, "sdk", "node_modules", "@sceneify"), { recursive: true });

// 1. Bundle the CLI into one Node ESM file.
run("bun", [
  "build",
  "packages/cli/src/cli.ts",
  "--target=node",
  "--format=esm",
  "--outfile",
  path.join(stage, "main.mjs"),
]);

const workspacePackages = readdirSync(path.join(repoRoot, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => {
    const dir = path.join("packages", entry.name);
    const manifestPath = path.join(repoRoot, dir, "package.json");
    if (!existsSync(manifestPath)) return undefined;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    return typeof manifest.name === "string" ? { dir, manifest } : undefined;
  })
  .filter((pkg) => pkg !== undefined)
  .sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));

const exportTarget = (value) => {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    if (typeof value.default === "string") return value.default;
    if (typeof value.types === "string") return value.types;
  }
  return undefined;
};
const relativeTarget = (target) => target.replace(/^\.\//, "");
const builtTarget = (sourceRel) =>
  sourceRel.replace(/^src\//, "").replace(/\.[cm]?tsx?$/, ".js");

// 1b. Bundle the Node script bridge spawned by the Blood binary. Effect and
//     the workspace packages stay external so user scripts and the bridge share
//     one module instance from sdk/node_modules via sdk-hook.mjs.
const bridgeExternals = [
  "effect",
  "effect/*",
  ...workspacePackages.map((pkg) => pkg.manifest.name),
  "@sceneify/core",
  "@sceneify/sources",
];
run("bun", [
  "build",
  "bridge/main.ts",
  "--target=node",
  "--format=esm",
  ...bridgeExternals.flatMap((name) => ["--external", name]),
  "--outfile",
  path.join(stage, "bridge", "main.mjs"),
]);

// 2. Build the script-facing SDK packages as ESM and include their TS sources
//    for type resolution. The CLI's resolver hook falls back to these copies
//    when the user project has not installed them. Packages are discovered
//    from the workspace manifests; a package opts into runtime discovery with
//    a `ballast` entry point.
const sdkPackages = workspacePackages.filter((pkg) => pkg.manifest.name !== "@ballast/cli");
for (const pkg of sdkPackages) {
  const pkgName = pkg.manifest.name.startsWith("@ballast/")
    ? pkg.manifest.name.slice("@ballast/".length)
    : pkg.manifest.name;
  const pkgDir = path.join(stage, "sdk", "node_modules", "@ballast", pkgName);
  mkdirSync(pkgDir, { recursive: true });
  const sourceExports = pkg.manifest.exports ?? { ".": pkg.manifest.main ?? "./src/index.ts" };
  const entries = [];
  for (const [subpath, value] of Object.entries(sourceExports)) {
    const target = exportTarget(value);
    if (target === undefined) continue;
    const sourceRel = relativeTarget(target);
    entries.push({ subpath, sourceRel, outRel: builtTarget(sourceRel) });
  }
  const rawBallast = typeof pkg.manifest.ballast === "string" ? pkg.manifest.ballast : undefined;
  let ballastOut;
  if (rawBallast !== undefined) {
    const sourceRel = relativeTarget(rawBallast);
    const existing = entries.find((entry) => entry.sourceRel === sourceRel);
    if (existing !== undefined) {
      ballastOut = existing.outRel;
    } else {
      ballastOut = builtTarget(sourceRel);
      entries.push({ subpath: undefined, sourceRel, outRel: ballastOut });
    }
  }
  for (const entry of entries) {
    run("bun", [
      "build",
      path.join(pkg.dir, entry.sourceRel),
      "--target=node",
      "--format=esm",
      "--packages=external",
      "--outfile",
      path.join(pkgDir, entry.outRel),
    ]);
  }
  cpSync(path.join(repoRoot, pkg.dir, "src"), path.join(pkgDir, "src"), {
    recursive: true,
  });
  const exports = {};
  for (const entry of entries) {
    if (entry.subpath === undefined) continue;
    exports[entry.subpath] = {
      types: `./${entry.sourceRel}`,
      default: `./${entry.outRel}`,
    };
  }
  writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify(
      {
        name: `@ballast/${pkgName}`,
        version,
        type: "module",
        types: "./src/index.ts",
        ...(ballastOut === undefined ? {} : { ballast: `./${ballastOut}` }),
        exports,
      },
      null,
      2,
    ) + "\n",
  );
}

// Node type declarations for user-script typechecking in `ballast check`.
const nodeTypesSource = path.join(repoRoot, "node_modules", "@types", "node");
if (existsSync(nodeTypesSource)) {
  cpSync(realpathSync(nodeTypesSource), path.join(stage, "sdk", "node_modules", "@types", "node"), {
    recursive: true,
    dereference: true,
  });
  const undiciTypesSource = path.join(repoRoot, "node_modules", "undici-types");
  if (existsSync(undiciTypesSource)) {
    cpSync(
      realpathSync(undiciTypesSource),
      path.join(stage, "sdk", "node_modules", "undici-types"),
      { recursive: true, dereference: true },
    );
  }
}

// Runtime dependencies user scripts import directly.
const pnpmDir = path.join(repoRoot, "node_modules", ".pnpm");
const findPnpmPackage = (packageName) => {
  const prefix = packageName.replace("/", "+") + "@";
  const match = readdirSync(pnpmDir).find((entry) => entry.startsWith(prefix));
  if (match === undefined) {
    throw new Error(`could not find ${packageName} in node_modules/.pnpm`);
  }
  return path.join(pnpmDir, match, "node_modules", packageName);
};
const copyPackage = (from, to) => {
  const direct = path.join(repoRoot, "node_modules", from);
  const source = existsSync(direct) ? realpathSync(direct) : findPnpmPackage(from);
  cpSync(source, path.join(stage, "sdk", "node_modules", to), {
    recursive: true,
    dereference: true,
  });
};
copyPackage("effect", "effect");
copyPackage("solid-js", "solid-js");
copyPackage("@solidjs/web", "@solidjs/web");
copyPackage("@sceneify/core", "@sceneify/core");
copyPackage("@sceneify/sources", "@sceneify/sources");
copyPackage("@effect/platform-node", "@effect/platform-node");
copyPackage("@effect/platform-node-shared", "@effect/platform-node-shared");
copyPackage("undici", "undici");
copyPackage("ws", "ws");
writeFileSync(path.join(stage, "sdk", "entry.mjs"), "export {};\n");

writeFileSync(
  path.join(stage, "sdk-hook.mjs"),
  [
    'import { registerHooks } from "node:module";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    'import path from "node:path";',
    'const root = path.dirname(fileURLToPath(import.meta.url));',
    'const sdkEntry = pathToFileURL(path.join(root, "sdk", "entry.mjs")).href;',
    "registerHooks({",
    "  resolve(specifier, context, nextResolve) {",
    "    try {",
    "      return nextResolve(specifier, context);",
    "    } catch (error) {",
    '      if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("file:") || specifier.startsWith("node:") || specifier.startsWith("data:")) throw error;',
    "      try {",
    "        return nextResolve(specifier, { ...context, parentURL: sdkEntry });",
    "      } catch {",
    "        throw error;",
    "      }",
    "    }",
    "  },",
    "});",
    "",
  ].join("\n"),
);

cpSync(
  path.join(repoRoot, "packages", "core", "oxlint.scripts.json"),
  path.join(stage, "oxlint.scripts.json"),
);

const toolsDir = path.join(stage, "tools");
const toolsModules = path.join(toolsDir, "node_modules");
mkdirSync(toolsModules, { recursive: true });

// Embedded pnpm for `ballast install`, matching the repo's packageManager pin.
const rootManifest = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const pnpmVersion = /^pnpm@(.+)$/.exec(rootManifest.packageManager ?? "")?.[1];
if (pnpmVersion === undefined) {
  throw new Error("package.json packageManager must pin pnpm@<version>");
}
const pnpmPlatformPackage = {
  "macos-arm64": "@pnpm/exe.darwin-arm64",
  "macos-x64": "@pnpm/exe.darwin-x64",
  "linux-arm64": "@pnpm/exe.linux-arm64",
  "linux-x64": "@pnpm/exe.linux-x64",
  "windows-x64": "@pnpm/exe.win32-x64",
}[target];
if (pnpmPlatformPackage === undefined) {
  throw new Error(`no embedded pnpm package for ${target}`);
}
const pnpmPackageDir = findPnpmPackage(pnpmPlatformPackage);
const pnpmBinaryName = windows ? "pnpm.exe" : "pnpm";
const pnpmSource = path.join(pnpmPackageDir, pnpmBinaryName);
if (!existsSync(pnpmSource)) {
  throw new Error(
    `missing pnpm ${pnpmVersion} binary for ${target}: expected ${pnpmSource}; run pnpm install`,
  );
}
const pnpmOut = path.join(toolsDir, "pnpm");
mkdirSync(pnpmOut, { recursive: true });
cpSync(pnpmSource, path.join(pnpmOut, pnpmBinaryName));
if (!windows) chmodSync(path.join(pnpmOut, pnpmBinaryName), 0o755);
for (const notice of ["LICENSE", "THIRD-PARTY-NOTICES.md"]) {
  const noticePath = path.join(pnpmPackageDir, notice);
  if (existsSync(noticePath)) cpSync(noticePath, path.join(pnpmOut, notice));
}

// TypeScript native compiler for `ballast check`.
const tsgoPlatform = `${process.platform}-${process.arch}`;
const tsgoPlatformName = `@typescript/native-preview-${tsgoPlatform}`;
const tsgoPackage = findPnpmPackage(tsgoPlatformName);
cpSync(tsgoPackage, path.join(toolsDir, "tsgo"), { recursive: true, dereference: true });

// Rolldown's native binding is loaded at runtime by the bundled artifact
// bundler (bridge/main.mjs and the check-fallback CLI).
const rolldownHost =
  process.platform === "darwin"
    ? `darwin-${process.arch}`
    : process.platform === "linux"
      ? `linux-${process.arch}-gnu`
      : `win32-${process.arch}-msvc`;
const rolldownBindingName = `@rolldown/binding-${rolldownHost}`;
const rolldownBinding = findPnpmPackage(rolldownBindingName);
const rolldownOut = path.join(stage, "node_modules", "@rolldown", `binding-${rolldownHost}`);
mkdirSync(path.dirname(rolldownOut), { recursive: true });
cpSync(rolldownBinding, rolldownOut, { recursive: true, dereference: true });

// Oxlint and its native binding for `ballast check`.
const oxlintDir = path.join(repoRoot, "node_modules", "oxlint");
const oxlintHost =
  process.platform === "darwin"
    ? `darwin-${process.arch}`
    : process.platform === "linux"
      ? `linux-${process.arch}-gnu`
      : `win32-${process.arch}-msvc`;
const oxlintBindingName = `@oxlint/binding-${oxlintHost}`;
const oxlintBinding = findPnpmPackage(oxlintBindingName);
cpSync(realpathSync(oxlintDir), path.join(toolsModules, "oxlint"), {
  recursive: true,
  dereference: true,
});
const bindingOut = path.join(toolsModules, oxlintBindingName);
mkdirSync(path.dirname(bindingOut), { recursive: true });
cpSync(oxlintBinding, bindingOut, { recursive: true, dereference: true });

if (bundleNode) {
  mkdirSync(path.join(stage, "runtime"), { recursive: true });
  const nodeBinary = realpathSync(process.execPath);
  cpSync(nodeBinary, path.join(stage, "runtime", windows ? "node.exe" : "node"));
  if (!windows) chmodSync(path.join(stage, "runtime", "node"), 0o755);
}

if (bundleBlood) {
  const blood = resolveBlood();
  mkdirSync(path.join(stage, "libexec"), { recursive: true });
  const nativeBinary = path.join(stage, "libexec", windows ? "ballast.exe" : "ballast");
  run(blood, ["build", "ballast.main", "-o", nativeBinary]);
  if (!windows) chmodSync(nativeBinary, 0o755);

  const otui = opentuiLibrary(process.platform, process.arch);
  if (!existsSync(otui)) {
    throw new Error(`missing OpenTUI library for ${target}: ${otui}`);
  }
  mkdirSync(path.join(stage, "libs", "opentui"), { recursive: true });
  cpSync(otui, path.join(stage, "libs", "opentui", path.basename(otui)));
  cpSync(path.join(path.dirname(otui), "LICENSE"), path.join(stage, "libs", "opentui", "LICENSE"));
}

writeFileSync(
  path.join(stage, "version.json"),
  JSON.stringify({ version, target }, null, 2) + "\n",
);

// 3. Launchers.
if (bundleBlood) {
  writeFileSync(
    path.join(stage, "bin", "ballast"),
    [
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
    ].join("\n"),
  );
  if (!windows) chmodSync(path.join(stage, "bin", "ballast"), 0o755);

  writeFileSync(
    path.join(stage, "bin", "ballast.cmd"),
    [
      "@echo off",
      "rem Ballast launcher: uses the native Blood runner for its commands and",
      "rem the bundled Node CLI for check and other CLI commands.",
      "setlocal",
      'set "BALLAST_TOOLS_DIR=%~dp0..\\tools"',
      'set "BALLAST_SDK_DIR=%~dp0..\\sdk"',
      'if /I "%~1"=="inspect" goto native',
      'if /I "%~1"=="plan" goto native',
      'if /I "%~1"=="preflight" goto native',
      'if /I "%~1"=="schema" goto native',
      'if /I "%~1"=="run" goto native',
      'if /I "%~1"=="start" goto native',
      "goto node",
      ":native",
      'if not exist "%~dp0..\\libexec\\ballast.exe" goto node',
      '"%~dp0..\\libexec\\ballast.exe" %*',
      "exit /b %ERRORLEVEL%",
      ":node",
      'set "BALLAST_NODE=node"',
      'if exist "%~dp0..\\runtime\\node.exe" set "BALLAST_NODE=%~dp0..\\runtime\\node.exe"',
      '"%BALLAST_NODE%" --no-warnings=ExperimentalWarning --import "%~dp0..\\sdk-hook.mjs" "%~dp0..\\main.mjs" %*',
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n"),
  );
} else {
  writeFileSync(
    path.join(stage, "bin", "ballast"),
    [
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
    ].join("\n"),
  );
  if (!windows) chmodSync(path.join(stage, "bin", "ballast"), 0o755);

  writeFileSync(
    path.join(stage, "bin", "ballast.cmd"),
    [
      "@echo off",
      "rem Ballast CLI launcher: runs the bundled CLI next to this file's parent.",
      'set "BALLAST_TOOLS_DIR=%~dp0..\\tools"',
      'set "BALLAST_SDK_DIR=%~dp0..\\sdk"',
      'if exist "%~dp0..\\runtime\\node.exe" (',
      '  "%~dp0..\\runtime\\node.exe" --no-warnings=ExperimentalWarning --import "%~dp0..\\sdk-hook.mjs" "%~dp0..\\main.mjs" %*',
      ") else (",
      '  node --no-warnings=ExperimentalWarning --import "%~dp0..\\sdk-hook.mjs" "%~dp0..\\main.mjs" %*',
      ")",
      "",
    ].join("\r\n"),
  );
}

// 4. Installers.
if (windows) {
  writeFileSync(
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
      "if (Test-Path $destination) { Remove-Item -Recurse -Force $destination }",
      "New-Item -ItemType Directory -Force -Path $destination | Out-Null",
      "& robocopy $root $destination /E /NFL /NDL /NJH /NJS /NP | Out-Null",
      'if ($LASTEXITCODE -ge 8) { throw "install: could not copy to $destination (robocopy exit $LASTEXITCODE)" }',
      '$bin = Join-Path $Prefix "bin"',
      "New-Item -ItemType Directory -Force -Path $bin | Out-Null",
      '$launcher = Join-Path $bin "ballast.cmd"',
      '$script = @("@echo off", "rem Installed by Ballast CLI $version. Re-run install.cmd to update.", \'call "%~dp0..\\\' + $version + \'\\bin\\ballast.cmd" %*\')',
      '[IO.File]::WriteAllText($launcher, ($script -join "\\r\\n") + "\\r\\n", [Text.Encoding]::ASCII)',
      '$userPath = [Environment]::GetEnvironmentVariable("Path", "User")',
      '$entries = @($userPath -split ";" | Where-Object { $_ -ne "" })',
      'if ($entries -notcontains $bin) { [Environment]::SetEnvironmentVariable("Path", (($entries + $bin) -join ";"), "User"); Write-Host "added $bin to the user PATH; open a new terminal to use it" }',
      'Write-Host "installed $launcher ($version)"',
      "",
    ].join("\r\n"),
  );
  writeFileSync(
    path.join(stage, "install.cmd"),
    [
      "@echo off",
      "rem Install this Ballast CLI build. Pass -Prefix <dir> to install elsewhere.",
      'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*',
      "",
    ].join("\r\n"),
  );
} else {
  writeFileSync(
    path.join(stage, "install.sh"),
    [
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
      'echo "installed $prefix/bin/ballast ($version)"',
      'case ":$PATH:" in *":$prefix/bin:"*) ;; *) echo "add $prefix/bin to PATH" ;; esac',
      "",
    ].join("\n"),
  );
  chmodSync(path.join(stage, "install.sh"), 0o755);
}

// 5. Archive.
mkdirSync(out, { recursive: true });
rmSync(archive, { force: true });
if (windows) {
  run("tar", ["--format", "zip", "-cf", archive, name], { cwd: work });
} else {
  run("tar", ["-czf", archive, name], { cwd: work });
}
rmSync(work, { recursive: true, force: true });

const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
writeFileSync(archive + ".sha256", `${digest}  ${path.basename(archive)}\n`);
const size = statSync(archive).size;
console.log(
  `[build-cli] ${target} ${version} -> ${archive} (${(size / 1024 / 1024).toFixed(1)} MiB)`,
);