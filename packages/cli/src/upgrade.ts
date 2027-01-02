import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { findPackageRoot } from "./dependencies.ts";
import { normalizeVersion } from "./migrations.ts";
import { ensureProjectSetup } from "./project-setup.ts";
import { cliVersion, moduleDirectory } from "./version.ts";

export const STABLE_MANIFEST_URL =
  "https://github.com/Brendonovich/ballast/releases/latest/download/manifest.json";
export const DEV_MANIFEST_URL =
  "https://github.com/Brendonovich/ballast/releases/download/dev/manifest.json";

export interface ReleaseTarget {
  readonly archive: string;
  readonly sha256: string;
  readonly url: string;
}

export interface ReleaseManifest {
  readonly schema: 1;
  readonly version: string;
  readonly tag: string;
  readonly channel: string;
  readonly publishedAt: string;
  readonly migrationGuide: string;
  readonly releaseUrl: string;
  readonly targets: Readonly<Record<string, ReleaseTarget>>;
}

export interface ParsedVersion {
  readonly core: ReadonlyArray<number>;
  readonly prerelease: ReadonlyArray<number | string>;
}

const VERSION_PATTERN = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Parse a semver-ish version such as `0.4.0-dev.1` (leading `v` allowed). */
export const parseVersion = (raw: string): ParsedVersion => {
  const match = VERSION_PATTERN.exec(raw.trim());
  if (match === null) throw new Error(`Invalid version: ${raw}`);
  const coreText = match[1];
  if (coreText === undefined) throw new Error(`Invalid version: ${raw}`);
  const prereleaseText = match[2];
  const prerelease =
    prereleaseText === undefined
      ? []
      : prereleaseText.split(".").map((part) => {
          if (part.length === 0) throw new Error(`Invalid version: ${raw}`);
          return /^\d+$/.test(part) ? Number(part) : part;
        });
  return {
    core: coreText.split(".").map((part) => Number(part)),
    prerelease,
  };
};

/** Compare two versions: negative when left is older, 0 when equal, positive when newer. */
export const compareVersions = (left: string, right: string): -1 | 0 | 1 => {
  const a = parseVersion(left);
  const b = parseVersion(right);
  const coreLength = Math.max(a.core.length, b.core.length);
  for (let i = 0; i < coreLength; i += 1) {
    const x = a.core[i] ?? 0;
    const y = b.core[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const prereleaseLength = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < prereleaseLength; i += 1) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined && y === undefined) break;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = typeof x === "number";
    const yNumeric = typeof y === "number";
    if (xNumeric && yNumeric) return x < y ? -1 : 1;
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
};

export interface ManifestUrlOptions {
  readonly version?: string | undefined;
  readonly channel?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Resolve the release manifest URL for a channel or specific version.
 * `BALLAST_MANIFEST_URL` overrides the URL for both channel and `--version`
 * lookups (useful for tests and mirrors); the manifest's own version is still
 * checked against `--version`.
 */
export const manifestUrlFor = ({
  version,
  channel,
  env = process.env,
}: ManifestUrlOptions = {}): string => {
  if (version !== undefined && channel !== undefined) {
    throw new Error("Cannot combine --version with --channel");
  }
  if (channel !== undefined && channel !== "stable" && channel !== "dev") {
    throw new Error(`Unknown channel "${channel}"; expected "stable" or "dev"`);
  }
  const normalizedVersion = version === undefined ? undefined : normalizeVersion(version);
  if (normalizedVersion !== undefined) {
    if (normalizedVersion.length === 0) throw new Error("Missing value for --version");
    parseVersion(normalizedVersion);
  }
  const override = env.BALLAST_MANIFEST_URL;
  if (override !== undefined && override.length > 0) return override;
  if (normalizedVersion !== undefined) {
    return `https://github.com/Brendonovich/ballast/releases/download/v${normalizedVersion}/manifest.json`;
  }
  return (channel ?? "stable") === "dev" ? DEV_MANIFEST_URL : STABLE_MANIFEST_URL;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireString = (
  record: Record<string, unknown>,
  key: string,
  source: string,
): string => {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid release manifest from ${source}: expected non-empty string "${key}"`);
  }
  return value;
};

const parseTarget = (value: unknown, key: string, source: string): ReleaseTarget => {
  if (!isRecord(value)) {
    throw new Error(`Invalid release manifest from ${source}: target "${key}" must be an object`);
  }
  const archive = requireString(value, "archive", source);
  const sha256 = requireString(value, "sha256", source);
  const url = requireString(value, "url", source);
  if (!/^[0-9a-fA-F]{64}$/.test(sha256)) {
    throw new Error(
      `Invalid release manifest from ${source}: target "${key}" has an invalid sha256`,
    );
  }
  return { archive, sha256: sha256.toLowerCase(), url };
};

/** Validate and normalize a release manifest object. */
export const parseManifest = (value: unknown, source = "manifest"): ReleaseManifest => {
  if (!isRecord(value)) {
    throw new Error(`Invalid release manifest from ${source}: expected a JSON object`);
  }
  if (value["schema"] !== 1) {
    throw new Error(
      `Unsupported release manifest from ${source}: schema ${String(value["schema"])} (expected 1)`,
    );
  }
  const version = requireString(value, "version", source);
  try {
    parseVersion(version);
  } catch {
    throw new Error(`Invalid release manifest from ${source}: invalid version "${version}"`);
  }
  const tag = requireString(value, "tag", source);
  const channel = requireString(value, "channel", source);
  const publishedAt = requireString(value, "publishedAt", source);
  const migrationGuide = requireString(value, "migrationGuide", source);
  const releaseUrl = requireString(value, "releaseUrl", source);
  const rawTargets = value["targets"];
  if (!isRecord(rawTargets)) {
    throw new Error(`Invalid release manifest from ${source}: expected "targets" object`);
  }
  const keys = Object.keys(rawTargets);
  if (keys.length === 0) {
    throw new Error(`Invalid release manifest from ${source}: "targets" is empty`);
  }
  const targets: Record<string, ReleaseTarget> = {};
  for (const key of keys) {
    targets[key] = parseTarget(rawTargets[key], key, source);
  }
  return {
    schema: 1,
    version,
    tag,
    channel,
    publishedAt,
    migrationGuide,
    releaseUrl,
    targets,
  };
};

export const fetchManifest = async (
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ReleaseManifest> => {
  let response: Response;
  try {
    response = await fetchImpl(url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not fetch release manifest from ${url}: ${message}`);
  }
  if (!response.ok) {
    throw new Error(
      `Could not fetch release manifest from ${url}: HTTP ${response.status} ${response.statusText}`.trim(),
    );
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read release manifest from ${url}: ${message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Invalid release manifest from ${url}: not valid JSON`);
  }
  return parseManifest(parsed, url);
};

/** Map a Node platform/arch pair to a release manifest target key. */
export const targetForPlatform = (
  platform: NodeJS.Platform | string = process.platform,
  arch: string = process.arch,
): string => {
  const osName =
    platform === "darwin"
      ? "macos"
      : platform === "win32"
        ? "windows"
        : platform === "linux"
          ? "linux"
          : undefined;
  if (osName === undefined) {
    throw new Error(`Unsupported platform "${platform}" for Ballast CLI releases`);
  }
  if (arch !== "x64" && arch !== "arm64") {
    throw new Error(`Unsupported architecture "${arch}" for Ballast CLI releases`);
  }
  return `${osName}-${arch}`;
};

export const selectTarget = (
  manifest: ReleaseManifest,
  platform: NodeJS.Platform | string = process.platform,
  arch: string = process.arch,
): { readonly name: string; readonly target: ReleaseTarget } => {
  const name = targetForPlatform(platform, arch);
  const target = manifest.targets[name];
  if (target === undefined) {
    const available = Object.keys(manifest.targets).sort().join(", ");
    throw new Error(
      `Release ${manifest.version} has no target for ${name}; available targets: ${available}`,
    );
  }
  return { name, target };
};

/**
 * Detect the install prefix from the bundle directory of the running CLI.
 * Unix layout is `<prefix>/share/ballast-cli/<version>`; Windows layout is
 * `<prefix>/<version>` where `<prefix>` has `bin/ballast.cmd` or `current`.
 */
export const detectInstallPrefix = (
  bundleDir: string,
  platform: NodeJS.Platform | string = process.platform,
): string | undefined => {
  if (platform === "win32") {
    const normalized = path.win32.normalize(bundleDir).replace(/[\\/]+$/, "");
    const parent = path.win32.dirname(normalized);
    if (parent === normalized || parent === path.win32.dirname(parent)) return undefined;
    if (
      existsSync(path.win32.join(parent, "bin", "ballast.cmd")) ||
      existsSync(path.win32.join(parent, "current"))
    ) {
      return parent;
    }
    return undefined;
  }
  const normalized = path.posix.normalize(bundleDir.replaceAll("\\", "/")).replace(/\/+$/, "");
  const marker = "/share/ballast-cli/";
  const index = normalized.lastIndexOf(marker);
  if (index < 0) return undefined;
  const prefix = normalized.slice(0, index);
  if (prefix.length === 0) return undefined;
  const suffix = normalized.slice(index + marker.length);
  if (suffix.length === 0 || suffix.includes("/")) return undefined;
  return prefix;
};

export const sha256File = (filePath: string): string =>
  createHash("sha256").update(readFileSync(filePath)).digest("hex");

export const verifyFileSha256 = (filePath: string, expected: string): void => {
  const normalized = expected.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`Invalid expected sha256 checksum: ${expected}`);
  }
  const actual = sha256File(filePath);
  if (actual !== normalized) {
    throw new Error(
      `Checksum mismatch for ${path.basename(filePath)}: expected ${normalized}, got ${actual}`,
    );
  }
};

const downloadArchive = async (
  url: string,
  destination: string,
  fetchImpl: typeof fetch,
): Promise<void> => {
  let response: Response;
  try {
    response = await fetchImpl(url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not download ${url}: ${message}`);
  }
  if (!response.ok) {
    throw new Error(
      `Could not download ${url}: HTTP ${response.status} ${response.statusText}`.trim(),
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read download from ${url}: ${message}`);
  }
  writeFileSync(destination, bytes);
};

/** Extract a release archive with system `tar` and return its single top-level directory. */
export const extractArchive = (archivePath: string, destination: string): string => {
  const lower = archivePath.toLowerCase();
  const isZip = lower.endsWith(".zip");
  if (!isZip && !lower.endsWith(".tar.gz") && !lower.endsWith(".tgz")) {
    throw new Error(`Unsupported archive format: ${path.basename(archivePath)}`);
  }
  mkdirSync(destination, { recursive: true });
  const args = [isZip ? "-xf" : "-xzf", archivePath, "-C", destination];
  const result = spawnSync("tar", args, { encoding: "utf8" });
  if (result.error !== undefined) {
    throw new Error(`Could not run tar to extract ${path.basename(archivePath)}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const details = [result.stdout, result.stderr]
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .join("\n");
    throw new Error(
      `Could not extract ${path.basename(archivePath)} (tar exited with code ${result.status})${details.length > 0 ? `:\n${details}` : ""}`,
    );
  }
  const directories = readdirSync(destination, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  if (directories.length !== 1) {
    throw new Error(
      `Expected exactly one top-level directory in ${path.basename(archivePath)}, found ${directories.length}`,
    );
  }
  const directory = directories[0];
  if (directory === undefined) {
    throw new Error(`Expected one top-level directory in ${path.basename(archivePath)}`);
  }
  return path.join(destination, directory.name);
};

export interface InstallerResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunInstallerOptions {
  readonly platform?: NodeJS.Platform | string;
  readonly env?: NodeJS.ProcessEnv;
  readonly prefix?: string | undefined;
}

/** Run a bundle's installer, surfacing its output when it fails. */
export const runInstaller = (
  bundleDir: string,
  options: RunInstallerOptions = {},
): InstallerResult => {
  const platform = options.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  const prefix = options.prefix ?? detectInstallPrefix(bundleDir, platform);
  if (prefix !== undefined) env.BALLAST_PREFIX = prefix;
  const windows = platform === "win32";
  const command = windows ? "powershell" : "sh";
  const args = windows
    ? [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(bundleDir, "install.ps1"),
      ]
    : [path.join(bundleDir, "install.sh")];
  const result = spawnSync(command, args, { cwd: bundleDir, env, encoding: "utf8" });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (result.error !== undefined) {
    throw new Error(`Could not run ${command} ${args.join(" ")}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const details = [stdout.trim(), stderr.trim()]
      .filter((part) => part.length > 0)
      .join("\n");
    throw new Error(
      `Installer failed (${command} ${args.join(" ")} exited with code ${result.status})${details.length > 0 ? `:\n${details}` : ""}`,
    );
  }
  return { stdout, stderr };
};

export interface UpgradeOptions {
  readonly check?: boolean;
  readonly version?: string | undefined;
  readonly channel?: string | undefined;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly currentVersion?: string;
  readonly platform?: NodeJS.Platform | string;
  readonly arch?: string;
  readonly bundleDir?: string;
  readonly fetchImpl?: typeof fetch;
}

const releaseLines = (
  current: string,
  manifest: ReleaseManifest,
  channel: string,
  check: boolean,
): ReadonlyArray<string> => {
  const lines = [
    `Current version: ${current}`,
    `Available version: ${manifest.version} (${manifest.channel || channel})`,
  ];
  const comparison = compareVersions(manifest.version, current);
  if (comparison > 0) {
    lines.push(`Update available: ${current} -> ${manifest.version}`);
    if (check) {
      lines.push(
        `Run \`ballast upgrade\` to install it, then \`ballast migrate\` to read ${manifest.migrationGuide}.`,
      );
    }
  } else if (comparison === 0) {
    lines.push("Ballast CLI is up to date.");
  } else {
    lines.push(`Current version ${current} is newer than ${manifest.version}.`);
  }
  return lines;
};

/**
 * Execute `ballast upgrade` (or `--check`). Returns lines to print to stdout;
 * throws an Error for invalid flags, invalid manifests, or failed installs.
 */
export const upgrade = async (options: UpgradeOptions = {}): Promise<ReadonlyArray<string>> => {
  const env = options.env ?? process.env;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const current = options.currentVersion ?? cliVersion;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const check = options.check ?? false;
  const channel = options.channel;
  const url = manifestUrlFor({ version: options.version, channel, env });
  const manifest = await fetchManifest(url, options.fetchImpl ?? fetch);
  if (options.version !== undefined) {
    const requested = normalizeVersion(options.version);
    if (normalizeVersion(manifest.version) !== requested) {
      throw new Error(
        `Manifest from ${url} is for version ${manifest.version}, not requested ${requested}`,
      );
    }
  }
  if (check) {
    return releaseLines(current, manifest, channel ?? "stable", true);
  }
  if (compareVersions(current, manifest.version) === 0) {
    return [`already on version ${manifest.version}.`];
  }
  const selected = selectTarget(manifest, platform, arch);
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "ballast-upgrade-"));
  try {
    const archivePath = path.join(tempDir, path.basename(selected.target.archive));
    await downloadArchive(selected.target.url, archivePath, options.fetchImpl ?? fetch);
    verifyFileSha256(archivePath, selected.target.sha256);
    const extractionDir = path.join(tempDir, "extract");
    const bundleDir = extractArchive(archivePath, extractionDir);
    const runningBundleDir = options.bundleDir ?? moduleDirectory();
    const prefix = detectInstallPrefix(runningBundleDir, platform);
    const installer = runInstaller(bundleDir, { platform, env, prefix });
    const lines: Array<string> = [];
    if (installer.stdout.trim().length > 0) lines.push(installer.stdout.trim());
    lines.push(`upgraded ${current} -> ${manifest.version}`);
    const projectRoot = findPackageRoot(path.join(cwd, "package.json"));
    if (projectRoot !== undefined) {
      ensureProjectSetup(projectRoot, manifest.version);
      lines.push(`refreshed project files in ${projectRoot}`);
    }
    lines.push(`Read the migration guide (${manifest.migrationGuide}) with \`ballast migrate\`.`);
    return lines;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
};