import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as Effect from "effect/Effect";

export const RELEASE_APP = "ballast";
export const RELEASE_ARTIFACT = "cli";
export const RELEASE_CHANNELS = ["stable", "dev"] as const;
export type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];
export type ReleaseOrigin = string;

const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;
const SHA256 = /^[0-9a-f]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isChannel = (value: unknown): value is ReleaseChannel =>
  typeof value === "string" && RELEASE_CHANNELS.some((channel) => channel === value);

const stripOrigin = (value: string): string => value.replace(/\/+$/, "");

const parseOrigin = (value: string): ReleaseOrigin => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid release service URL "${value}"`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`The release service URL must be http(s), not "${value}"`);
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new Error(`The release service URL must not contain credentials, a query or a fragment: "${value}"`);
  }
  return stripOrigin(value);
};

/** The release target name published by scripts/build-cli.mjs. */
export const releaseTarget = (platform: NodeJS.Platform, arch: string): string | undefined => {
  if (platform === "darwin" && arch === "arm64") return "macos-arm64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "win32" && arch === "x64") return "windows-x64";
  return undefined;
};

export interface BuildRelease {
  readonly channel: ReleaseChannel;
  readonly origin: ReleaseOrigin;
}

/** The channel and release service stamped by scripts/build-cli.mjs as release.json. */
export const readBuildRelease = async (directory: string): Promise<BuildRelease | undefined> => {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(directory, "release.json"), "utf8"));
    if (!isRecord(parsed) || parsed["app"] !== RELEASE_APP || parsed["artifact"] !== RELEASE_ARTIFACT) {
      return undefined;
    }
    const channel = parsed["channel"];
    const origin = parsed["origin"];
    if (!isChannel(channel) || typeof origin !== "string") return undefined;
    return { channel, origin: parseOrigin(origin) };
  } catch {
    return undefined;
  }
};

interface ReleaseTarget {
  readonly url: string;
  readonly size: number;
  readonly sha256: string;
}

export interface ReleaseManifest {
  readonly version: string;
  readonly target: ReleaseTarget;
}

const decodeManifest = (
  value: unknown,
  channel: ReleaseChannel,
  targetName: string,
  origin: ReleaseOrigin,
): ReleaseManifest => {
  if (!isRecord(value) || value["schema"] !== 1) throw new Error("The release manifest has an unsupported schema");
  if (value["app"] !== RELEASE_APP || value["artifact"] !== RELEASE_ARTIFACT) {
    throw new Error("The release manifest is for a different app or artifact");
  }
  if (value["channel"] !== channel) throw new Error(`The release manifest is for channel "${String(value["channel"])}"`);
  const release = value["release"];
  if (!isRecord(release)) throw new Error("The release manifest has no release");
  const version = release["version"];
  if (typeof version !== "string" || !VERSION.test(version)) {
    throw new Error("The release manifest has an invalid version");
  }
  const targets = release["targets"];
  if (!isRecord(targets)) throw new Error("The release manifest has no targets");
  const raw = targets[targetName];
  if (!isRecord(raw)) {
    throw new Error(`This release has no ${targetName} build; upgrade from source or another platform`);
  }
  const url = raw["url"];
  const size = raw["size"];
  const sha256 = raw["sha256"];
  if (typeof url !== "string" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
    throw new Error("The release manifest has an invalid target");
  }
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) {
    throw new Error("The release manifest has an invalid target checksum");
  }
  const resolved = new URL(url, stripOrigin(origin) + "/");
  const base = new URL(stripOrigin(origin) + "/");
  if (resolved.origin !== base.origin) throw new Error("The release target points at another host");
  if (resolved.protocol !== "https:" && resolved.protocol !== "http:") {
    throw new Error("The release target is not an http(s) URL");
  }
  return { version, target: { url: resolved.href, size, sha256 } };
};

export const fetchRelease = async (
  origin: ReleaseOrigin,
  channel: ReleaseChannel,
  targetName: string,
  currentVersion: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ReleaseManifest> => {
  const url = `${stripOrigin(origin)}/${RELEASE_APP}/${RELEASE_ARTIFACT}/${channel}.json`;
  const response = await fetchImpl(url, {
    headers: { "User-Agent": `${RELEASE_APP}/${channel}/${currentVersion}` },
  });
  if (!response.ok) throw new Error(`Could not check for Ballast updates: HTTP ${response.status}`);
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error("Could not read the Ballast release manifest");
  }
  return decodeManifest(value, channel, targetName, origin);
};

const exists = async (file: string): Promise<boolean> => {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
};

const downloadTarget = async (
  target: ReleaseTarget,
  directory: string,
  userAgent: string,
  fetchImpl: typeof fetch,
): Promise<string> => {
  const filename = decodeURIComponent(new URL(target.url).pathname.split("/").at(-1) ?? "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/.test(filename)) {
    throw new Error("The release target has an unexpected file name");
  }
  const file = path.join(directory, filename);

  const response = await fetchImpl(target.url, { headers: { "User-Agent": userAgent } });
  if (!response.ok || response.body === null) {
    throw new Error(`Could not download Ballast: HTTP ${response.status}`);
  }

  const hash = createHash("sha256");
  let received = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > target.size) {
        callback(new Error("The download is larger than the release says"));
        return;
      }
      hash.update(chunk);
      if (process.stderr.isTTY && (received === target.size || Math.floor((received / target.size) * 10) > Math.floor(((received - chunk.length) / target.size) * 10))) {
        process.stderr.write(`\rDownloading Ballast ${Math.floor((received / target.size) * 100)}%`);
      }
      callback(null, chunk);
    },
  });
  const partial = file + ".partial";
  const body: ReadableStream<Uint8Array> = response.body;
  await pipeline(Readable.fromWeb(body), meter, createWriteStream(partial, { mode: 0o600 }));
  if (process.stderr.isTTY) process.stderr.write("\n");
  if (received !== target.size) {
    throw new Error(`The download is ${received} bytes, expected ${target.size}`);
  }
  const digest = hash.digest("hex");
  if (digest !== target.sha256) {
    throw new Error(`The download has SHA-256 ${digest}, expected ${target.sha256}`);
  }
  await rename(partial, file);
  return file;
};

const run = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly env?: NodeJS.ProcessEnv } = {},
): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited with ${signal ?? code}`));
    });
  });

const installArchive = async (archive: string, prefix: string): Promise<void> => {
  const stage = await mkdtemp(path.join(tmpdir(), "ballast-install-"));
  try {
    if (process.platform === "win32") {
      // The Windows archive is a zip; Windows' tar (bsdtar) reads it and keeps the
      // paths past MAX_PATH that the stage contains.
      await run("tar", ["-xf", archive, "-C", stage, "--strip-components=1"]);
      const installer = path.join(stage, "install.ps1");
      if (!(await exists(installer))) throw new Error("The release archive has no install.ps1");
      await run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer], {
        env: { ...process.env, BALLAST_PREFIX: prefix },
      });
      return;
    }
    await run("tar", ["-xzf", archive, "-C", stage, "--strip-components=1"]);
    const installer = path.join(stage, "install.sh");
    if (!(await exists(installer))) throw new Error("The release archive has no install.sh");
    await run("sh", [installer], {
      env: { ...process.env, BALLAST_PREFIX: prefix },
    });
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
};

/** The install prefix of this copy, from BALLAST_PREFIX or the release layout. */
export const installedPrefix = async (
  entry: string | undefined = process.argv[1],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> => {
  const configured = env["BALLAST_PREFIX"];
  if (configured !== undefined && configured !== "") return path.resolve(configured);
  if (entry === undefined) return undefined;
  let resolved: string;
  try {
    resolved = await realpath(entry);
  } catch {
    return undefined;
  }
  const directory = path.dirname(resolved);
  if (process.platform === "win32") {
    // install.ps1 lays a build out as <prefix>\<version> and writes
    // <prefix>\bin\ballast.cmd, so the version directory's parent is the prefix.
    const prefix = path.dirname(directory);
    const launcher = path.join(prefix, "bin", "ballast.cmd");
    if ((await exists(path.join(directory, "install.ps1"))) && (await exists(launcher))) return prefix;
    return undefined;
  }
  const cli = path.dirname(directory);
  const share = path.dirname(cli);
  if (path.basename(cli) !== "ballast-cli" || path.basename(share) !== "share") return undefined;
  return path.dirname(share);
};

export interface UpgradeOptions {
  /** The running version, from version.json when this is an installed build. */
  readonly currentVersion: string;
  /** Directory containing this build's release.json and version.json. */
  readonly moduleDirectory: string;
  readonly channel?: string | undefined;
  readonly origin?: string | undefined;
  readonly force?: boolean | undefined;
  readonly entry?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fetch?: typeof fetch | undefined;
}

export interface UpgradeResult {
  readonly from: string;
  readonly to: string;
  readonly channel: ReleaseChannel;
  readonly origin: ReleaseOrigin;
  readonly changed: boolean;
}

const resolveChannel = (
  requested: string | undefined,
  env: NodeJS.ProcessEnv,
  stamp: BuildRelease | undefined,
  currentVersion: string,
): ReleaseChannel => {
  const candidate = requested ?? env["BALLAST_CHANNEL"] ?? stamp?.channel;
  if (candidate !== undefined) {
    if (!isChannel(candidate)) {
      throw new Error(`Invalid channel "${candidate}"; expected ${RELEASE_CHANNELS.join(" or ")}`);
    }
    return candidate;
  }
  return currentVersion.includes("-dev") ? "dev" : "stable";
};

export const upgradeRelease = (options: UpgradeOptions): Effect.Effect<UpgradeResult, Error> =>
  Effect.tryPromise({
    try: async () => {
      const env = options.env ?? process.env;
      const stamp = await readBuildRelease(options.moduleDirectory);
      const channel = resolveChannel(options.channel, env, stamp, options.currentVersion);
      const targetName = releaseTarget(process.platform, process.arch);
      if (targetName === undefined) {
        throw new Error(`Ballast upgrades are not available for ${process.platform}-${process.arch}`);
      }
      const prefix = await installedPrefix(options.entry, env);
      if (prefix === undefined) {
        throw new Error(
          "ballast upgrade replaces a release install. Install Ballast from a release archive first, or set BALLAST_PREFIX to the prefix to install into.",
        );
      }
      const releaseUrl =
        options.origin ??
        env["BALLAST_RELEASE_URL"] ??
        env["BALLAST_RELEASE_ORIGIN"] ??
        stamp?.origin;
      if (releaseUrl === undefined) {
        throw new Error(
          "This build has no release service stamped. Pass --release <url>, or rebuild it with BALLAST_CHANNEL and BALLAST_RELEASE_ORIGIN.",
        );
      }
      const origin = parseOrigin(releaseUrl);

      const release = await fetchRelease(origin, channel, targetName, options.currentVersion, options.fetch ?? fetch);
      if (release.version === options.currentVersion && options.force !== true) {
        return {
          from: options.currentVersion,
          to: release.version,
          channel,
          origin,
          changed: false,
        };
      }

      const directory = await mkdtemp(path.join(tmpdir(), "ballast-upgrade-"));
      try {
        const archive = await downloadTarget(
          release.target,
          directory,
          `${RELEASE_APP}/${channel}/${options.currentVersion}`,
          options.fetch ?? fetch,
        );
        await installArchive(archive, prefix);
      } finally {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }

      return {
        from: options.currentVersion,
        to: release.version,
        channel,
        origin,
        changed: true,
      };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
