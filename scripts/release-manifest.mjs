// Pure release-manifest helpers and CLI used by the CLI release workflow.
// Invoked directly only when this file is the process entrypoint.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TARGET_ORDER = [
  "macos-arm64",
  "macos-x64",
  "linux-x64",
  "linux-arm64",
  "windows-x64",
];

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const resolveMigrationGuide = (root, version) => {
  const bare = version.startsWith("v") ? version.slice(1) : version;
  const match = /^(\d+)\.(\d+)\.\d+(?:-[0-9A-Za-z.-]+)?$/.exec(bare);
  if (!match) {
    throw new Error(`Invalid version for migration guide resolution: ${version}`);
  }
  const minor = `${match[1]}.${match[2]}`;
  const expected = [`MIGRATION-${bare}.md`, `MIGRATION-${minor}.md`];
  for (const name of expected) {
    if (existsSync(path.join(root, name))) return name;
  }
  throw new Error(
    `No migration guide found for ${version}. Expected one of: ${expected
      .map((name) => path.join(root, name))
      .join(", ")}`,
  );
};

const readChecksum = (archivePath, archiveName) => {
  const checksumPath = archivePath + ".sha256";
  if (!existsSync(checksumPath)) {
    throw new Error(`Missing checksum file for ${archiveName}: ${checksumPath}`);
  }
  const raw = readFileSync(checksumPath, "utf8");
  const lines = raw.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length !== 1) {
    throw new Error(`Invalid checksum file for ${archiveName}: expected one line`);
  }
  const line = lines[0].trim();
  const match = /^([0-9a-fA-F]{64})[ \t]+\*?(\S+)$/.exec(line);
  if (!match) {
    throw new Error(`Invalid checksum file for ${archiveName}: ${JSON.stringify(line)}`);
  }
  const digest = match[1].toLowerCase();
  const listed = match[2];
  if (listed !== archiveName) {
    throw new Error(
      `Checksum file for ${archiveName} names ${listed} instead of ${archiveName}`,
    );
  }
  return digest;
};

export const buildReleaseManifest = ({
  version,
  tag,
  channel,
  repo,
  distDir,
  publishedAt,
  migrationGuide,
}) => {
  for (const [name, value] of Object.entries({
    version,
    tag,
    channel,
    repo,
    distDir,
    migrationGuide,
  })) {
    if (typeof value !== "string" || value === "") {
      throw new Error(`buildReleaseManifest requires a non-empty ${name}`);
    }
  }
  if (!existsSync(distDir)) {
    throw new Error(`Distribution directory not found: ${distDir}`);
  }

  const archivePattern = new RegExp(
    `^ballast-cli-${escapeRegExp(version)}-(.+?)(\\.tar\\.gz|\\.zip)$`,
  );
  const found = new Map();
  for (const entry of readdirSync(distDir)) {
    const match = archivePattern.exec(entry);
    if (!match) continue;
    const target = match[1];
    if (!TARGET_ORDER.includes(target)) {
      throw new Error(
        `Unsupported release target "${target}" in ${entry}; expected one of: ${TARGET_ORDER.join(", ")}`,
      );
    }
    if (found.has(target)) {
      throw new Error(`Multiple release archives found for target ${target}`);
    }
    found.set(target, entry);
  }
  if (found.size === 0) {
    throw new Error(
      `No ballast-cli-${version}-<target> archives found in ${distDir}`,
    );
  }

  const targets = {};
  for (const target of TARGET_ORDER) {
    const archive = found.get(target);
    if (!archive) continue;
    const archivePath = path.join(distDir, archive);
    const sha256 = readChecksum(archivePath, archive);
    targets[target] = {
      archive,
      sha256,
      url: `https://github.com/${repo}/releases/download/${tag}/${archive}`,
    };
  }

  return {
    schema: 1,
    version,
    tag,
    channel,
    publishedAt: publishedAt ?? new Date().toISOString(),
    migrationGuide,
    releaseUrl: `https://github.com/${repo}/releases/tag/${tag}`,
    targets,
  };
};

const usage =
  "Usage: node scripts/release-manifest.mjs --version <v> --tag <tag> --channel <stable|dev> --repo <owner/repo> --dist <dir> --out <file> [--published-at <iso>] [--root <dir>] | --print-guide --version <v> [--root <dir>]";

const parseArgs = (argv) => {
  const options = { printGuide: false };
  const flags = new Map([
    ["--version", "version"],
    ["--tag", "tag"],
    ["--channel", "channel"],
    ["--repo", "repo"],
    ["--dist", "dist"],
    ["--out", "out"],
    ["--published-at", "publishedAt"],
    ["--root", "root"],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--print-guide") {
      options.printGuide = true;
      continue;
    }
    let flag = arg;
    let value;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq !== -1) {
      flag = arg.slice(0, eq);
      value = arg.slice(eq + 1);
    }
    const key = flags.get(flag);
    if (!key) {
      throw new Error(`Unknown argument: ${arg}\n${usage}`);
    }
    if (value === undefined) {
      i += 1;
      value = argv[i];
      if (value === undefined) {
        throw new Error(`Missing value for ${flag}\n${usage}`);
      }
    }
    options[key] = value;
  }
  return options;
};

const main = (argv) => {
  const options = parseArgs(argv);
  const root = options.root ?? process.cwd();
  if (!options.version) throw new Error(`Missing --version\n${usage}`);
  if (options.printGuide) {
    const guide = resolveMigrationGuide(root, options.version);
    process.stdout.write(guide + "\n");
    return;
  }
  for (const key of ["tag", "channel", "repo", "dist", "out"]) {
    if (!options[key]) {
      throw new Error(`Missing --${key}\n${usage}`);
    }
  }
  const migrationGuide = resolveMigrationGuide(root, options.version);
  const manifest = buildReleaseManifest({
    version: options.version,
    tag: options.tag,
    channel: options.channel,
    repo: options.repo,
    distDir: options.dist,
    publishedAt: options.publishedAt,
    migrationGuide,
  });
  mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
  writeFileSync(options.out, JSON.stringify(manifest, null, 2) + "\n");
  process.stdout.write(`Wrote ${options.out}\n`);
};

const isMain = () => {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isMain()) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `[release-manifest] ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
