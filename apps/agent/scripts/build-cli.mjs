#!/usr/bin/env node
// Packages the ballast CLI and its service for this platform as a release tarball:
//
//   <out>/ballast-cli-<version>-<target>.tar.gz
//     ballast-cli-<version>-<target>/bin/ballast   launcher (resolves symlinks)
//     .../main.mjs, plan-worker.mjs, web/, node_modules/, version.json
//     .../install.sh                                copies it under ~/.local and links bin/ballast
//
// It builds apps/web and apps/agent/dist-service first (skip with
// BALLAST_SERVICE_SKIP_WEB_BUILD=1 / BALLAST_SERVICE_SKIP_BUILD=1). BALLAST_VERSION
// stamps the release version; without it the service's own version is used.
//
// Run with `pnpm --filter @ballast/agent build:cli` or
// `node apps/agent/scripts/build-cli.mjs --out <dir>`.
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

const version = await readVersion();
const name = `ballast-cli-${version}-${target}`;
const work = path.join(out, "stage");
const stage = path.join(work, name);
const archive = path.join(out, name + ".tar.gz");

await rm(work, { recursive: true, force: true });
await mkdir(path.join(stage, "bin"), { recursive: true });
await cp(serviceDir, stage, { recursive: true, dereference: true });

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

await mkdir(out, { recursive: true });
await rm(archive, { force: true });
await run("tar", ["-czf", archive, name], work);

const { size } = await stat(archive);
console.log(`[build-cli] ${target} ${version} -> ${archive} (${(size / 1024 / 1024).toFixed(1)} MiB)`);
