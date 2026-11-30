import { isIP } from "node:net";
import { hostname } from "node:os";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Base64Url from "effect/encoding/Base64Url";
import {
  ensureDir,
  fileExists,
  readJson,
  removeFile,
  writeJsonAtomic,
} from "./fs.ts";

export const AGENT_NAME = "ballast-agent" as const;
export const AGENT_VERSION = "0.1.0-dev.20261123" as const;
export const SERVICE_SCHEMA_VERSION = 1 as const;

export type Environment = Readonly<Record<string, string | undefined>>;

/** Read a fixed set of environment variables through Effect's Config service. */
export const readEnvironment = (
  keys: ReadonlyArray<string>,
): Effect.Effect<Environment> =>
  Effect.gen(function* () {
    const entries: Array<readonly [string, string | undefined]> = [];
    for (const key of keys) {
      const value = yield* Config.String(key).pipe(Config.option, Effect.orDie);
      entries.push([key, Option.getOrUndefined(value)] as const);
    }
    return Object.fromEntries(entries);
  });

/**
 * Baked in by apps/cli/scripts/build-service.mjs from BALLAST_CLOUD_URL. CI
 * builds pass the URL of the deployment made from the dev branch; when it is
 * absent (a local build) the fallback below applies.
 */
declare const __BALLAST_CLOUD_URL__: string | undefined;

/**
 * The cloud a machine pairs with when neither --cloud nor BALLAST_CLOUD_URL is
 * set and it has no stored pairing, so packaged builds can link out of the box.
 */
export const defaultCloudUrl =
  typeof __BALLAST_CLOUD_URL__ === "string" && __BALLAST_CLOUD_URL__ !== ""
    ? __BALLAST_CLOUD_URL__
    : "https://ballast-cloud-dev-brendonovich.brendonovich.workers.dev";

export interface ServeOptions {
  readonly port: number;
  /**
   * Interface the HTTP server binds. Loopback unless the operator explicitly
   * exposes the service (BALLAST_SERVICE_HOST / --host); the Host and Origin
   * checks then admit exactly that address.
   */
  readonly host: string;
  readonly dev: boolean;
  readonly supervised: boolean;
  readonly stateDir: string;
  readonly dataDir: string;
  readonly webDir: string | undefined;
  readonly logDir: string | undefined;
  readonly cloudUrl: string | undefined;
  /** Built-in default share server (decision 0014); falls back to the cloud URL. */
  readonly shareServer: string | undefined;
  /**
   * Exact https/http origins (scheme and host, default ports omitted) a
   * reverse proxy in front of the loopback service may use, such as a
   * `tailscale serve` URL. Their hosts are accepted in Host and Origin.
   */
  readonly trustedOrigins: ReadonlyArray<string>;
}

export class ServeConfigError extends Data.TaggedError("ServeConfigError")<{
  readonly message: string;
}> {}

const parseHost = (raw: string, source: string): string => {
  const host = raw.trim();
  const name = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
  if (host.length === 0 || host.length > 253 || (isIP(host) === 0 && !name.test(host))) {
    throw new ServeConfigError({
      message: `${source} needs a host such as 127.0.0.1 or 100.88.38.104, not "${raw}"`,
    });
  }
  return host;
};

const parsePort = (raw: string): number => {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new ServeConfigError({ message: `Invalid port "${raw}"` });
  }
  return port;
};

/** Absolute on any platform, so a path written on another OS is still recognized. */
export const isAbsolutePath = (path: string): boolean =>
  path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

const envValue = (env: Environment, key: string): string | undefined => {
  const value = env[key];
  return value === undefined || value === "" ? undefined : value;
};

export const resolveStateDir = (
  path: Path.Path,
  env: Environment,
): string => {
  const stateDir = envValue(env, "BALLAST_STATE_DIR");
  if (stateDir !== undefined) {
    return path.resolve(stateDir);
  }
  const xdgState = envValue(env, "XDG_STATE_HOME");
  if (xdgState !== undefined) {
    return path.join(xdgState, "ballast");
  }
  if (process.platform === "win32" && env["LOCALAPPDATA"] !== undefined) {
    return path.join(env["LOCALAPPDATA"], "Ballast", "state");
  }
  return path.join(env["HOME"] ?? "", ".local", "state", "ballast");
};

export const resolveDataDir = (
  path: Path.Path,
  env: Environment,
): string => {
  const dataDir = envValue(env, "BALLAST_DATA_DIR");
  if (dataDir !== undefined) {
    return path.resolve(dataDir);
  }
  const xdgData = envValue(env, "XDG_DATA_HOME");
  if (xdgData !== undefined) {
    return path.join(xdgData, "ballast");
  }
  if (process.platform === "win32" && env["LOCALAPPDATA"] !== undefined) {
    return path.join(env["LOCALAPPDATA"], "Ballast");
  }
  return path.join(env["HOME"] ?? "", ".local", "share", "ballast");
};

/**
 * Directories where a service registration may live. An explicit
 * BALLAST_STATE_DIR is authoritative: never fall back to the default data
 * directory, or a command aimed at a probe service could act on the user's
 * real service instead. The data directory remains a legacy fallback only
 * when no state directory was chosen explicitly.
 */
export const resolveServiceDirectories = (
  path: Path.Path,
  env: Environment,
): ReadonlyArray<string> => {
  const stateDir = resolveStateDir(path, env);
  if (envValue(env, "BALLAST_STATE_DIR") !== undefined) return [stateDir];
  const dataDir = resolveDataDir(path, env);
  return dataDir === stateDir ? [stateDir] : [stateDir, dataDir];
};

const defaultWebDirs = (
  path: Path.Path,
  cwd: string,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const moduleDir = yield* path.fromFileUrl(new URL(".", import.meta.url)).pipe(Effect.orDie);
    return [
      path.resolve(moduleDir, "../../../web/dist"),
      path.join(moduleDir, "web"),
      path.join(cwd, "web"),
    ];
  });

export const resolveWebDir = (
  explicit: string | undefined,
  env: Environment,
  cwd: string,
): Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configured = explicit ?? envValue(env, "BALLAST_WEB_DIR");
    if (configured !== undefined) return path.resolve(configured);
    const candidates = yield* defaultWebDirs(path, cwd);
    for (const candidate of candidates) {
      if (yield* fs.exists(candidate).pipe(Effect.orDie)) return candidate;
    }
    return candidates[0];
  });

export interface ServeOptionsInput {
  /** Explicit --port, already parsed as an integer. */
  readonly port?: number | undefined;
  /** Explicit --host interface to bind. */
  readonly host?: string | undefined;
  readonly dev?: boolean | undefined;
  readonly supervised?: boolean | undefined;
  readonly stateDir?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly webDir?: string | undefined;
  readonly logDir?: string | undefined;
  readonly cloudUrl?: string | undefined;
  readonly shareServer?: string | undefined;
  readonly trustedOrigins?: ReadonlyArray<string> | undefined;
}

/** Combine explicit CLI flags with the environment and defaults into serve options. */
export const resolveServeOptions = (
  input: ServeOptionsInput,
): Effect.Effect<
  ServeOptions,
  ServeConfigError,
  SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.realPath(".").pipe(Effect.orDie);
    const env = yield* readEnvironment([
      "BALLAST_STATE_DIR",
      "BALLAST_DATA_DIR",
      "BALLAST_WEB_DIR",
      "BALLAST_LOG_DIR",
      "BALLAST_CLOUD_URL",
      "BALLAST_SHARE_SERVER",
      "BALLAST_SERVICE_PORT",
      "BALLAST_SERVICE_HOST",
      "BALLAST_TRUSTED_ORIGINS",
      "XDG_STATE_HOME",
      "XDG_DATA_HOME",
      "LOCALAPPDATA",
      "HOME",
    ]);

    const stateDir =
      input.stateDir === undefined
        ? resolveStateDir(path, env)
        : path.resolve(input.stateDir);
    // Explicit flag, then environment, then the saved service config; a fresh
    // install with neither stays on a random loopback port.
    const saved = yield* readServiceConfig(stateDir);
    const port =
      input.port === undefined
        ? env["BALLAST_SERVICE_PORT"] === undefined
          ? (saved.port ?? 0)
          : parsePort(env["BALLAST_SERVICE_PORT"])
        : parsePort(String(input.port));
    const host =
      input.host === undefined
        ? env["BALLAST_SERVICE_HOST"] === undefined
          ? (saved.host ?? "127.0.0.1")
          : parseHost(env["BALLAST_SERVICE_HOST"], "BALLAST_SERVICE_HOST")
        : parseHost(input.host, "--host");
    const trustedOrigins = (env["BALLAST_TRUSTED_ORIGINS"] ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value !== "")
      .map((value) => parseTrustedOrigin(value, "BALLAST_TRUSTED_ORIGINS"));
    for (const origin of input.trustedOrigins ?? []) {
      trustedOrigins.push(parseTrustedOrigin(origin, "--trusted-origin"));
    }
    for (const origin of saved.trustedOrigins ?? []) {
      trustedOrigins.push(origin);
    }

    const logDir = input.logDir ?? env["BALLAST_LOG_DIR"];
    const cloudUrl = input.cloudUrl ?? env["BALLAST_CLOUD_URL"];
    const shareServer = input.shareServer ?? env["BALLAST_SHARE_SERVER"];

    return {
      port,
      host,
      dev: input.dev ?? false,
      supervised: input.supervised ?? false,
      stateDir,
      dataDir:
        input.dataDir === undefined
          ? resolveDataDir(path, env)
          : path.resolve(input.dataDir),
      webDir: yield* resolveWebDir(input.webDir, env, cwd),
      logDir: logDir === undefined || logDir === "" ? undefined : path.resolve(logDir),
      cloudUrl: cloudUrl === undefined || cloudUrl === "" ? undefined : cloudUrl,
      shareServer: shareServer === undefined || shareServer === "" ? undefined : shareServer,
      trustedOrigins,
    };
  }).pipe(
    Effect.catchCause((cause) => {
      const error = Cause.squash(cause);
      return Effect.fail(
        error instanceof ServeConfigError
          ? error
          : new ServeConfigError({
              message: error instanceof Error ? error.message : String(error),
            }),
      );
    }),
  );

export interface ServiceRegistration {
  readonly schemaVersion: number;
  readonly apiVersion: 1;
  readonly name: "ballast-agent";
  readonly version: string;
  readonly url: string;
  readonly token: string;
  readonly pid: number;
  readonly defaultProjectId?: string;
  readonly startedAt: number;
  readonly dataDir: string;
  readonly stateDir: string;
  /** Origins beyond the bound interface that this process admits. */
  readonly trustedOrigins?: ReadonlyArray<string>;
}

export interface ServiceLock {
  readonly pid: number;
  readonly startedAt: number;
}

export const serviceJsonPath = (path: Path.Path, stateDir: string): string =>
  path.join(stateDir, "service.json");
export const serviceLockPath = (path: Path.Path, stateDir: string): string =>
  path.join(stateDir, "service.lock");

/**
 * Persisted `ballast service config` settings, in the state directory next to
 * service.json. Only values the operator set are stored; everything else keeps
 * its default. Removed on reset, never on service shutdown.
 */
export interface ServiceConfig {
  readonly schemaVersion: 1;
  readonly host?: string;
  readonly port?: number;
  /** Extra origins admitted in Host and Origin, such as a MagicDNS name. */
  readonly trustedOrigins?: ReadonlyArray<string>;
}

export interface ServiceConfigUpdate {
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  /** Added to the saved list, deduplicated. */
  readonly trustedOrigins?: ReadonlyArray<string> | undefined;
  /** Start from an empty config, then apply host/port/trusted origins. */
  readonly reset?: boolean | undefined;
}

export const serviceConfigPath = (path: Path.Path, stateDir: string): string =>
  path.join(stateDir, "service-config.json");

/** Missing file means "no saved settings"; a malformed one names itself. */
export const readServiceConfig = (
  stateDir: string,
): Effect.Effect<ServiceConfig, ServeConfigError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const file = serviceConfigPath(path, stateDir);
    const value = yield* readJson(file).pipe(
      Effect.mapError((cause) => new ServeConfigError({ message: cause.message })),
    );
    if (value === undefined) return { schemaVersion: 1 };
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return yield* Effect.fail(
        new ServeConfigError({ message: `${file} must contain a JSON object` }),
      );
    }
    const record = value as Record<string, unknown>;
    const host = record["host"];
    const port = record["port"];
    const origins = record["trustedOrigins"];
    if (host !== undefined && typeof host !== "string") {
      return yield* Effect.fail(
        new ServeConfigError({ message: `${file}: "host" must be a string` }),
      );
    }
    if (port !== undefined && typeof port !== "number") {
      return yield* Effect.fail(
        new ServeConfigError({ message: `${file}: "port" must be a number` }),
      );
    }
    if (
      origins !== undefined &&
      (!Array.isArray(origins) || origins.some((value) => typeof value !== "string"))
    ) {
      return yield* Effect.fail(
        new ServeConfigError({
          message: `${file}: "trustedOrigins" must be an array of origins`,
        }),
      );
    }
    const trustedOrigins = Array.isArray(origins)
      ? origins.map((value) => parseTrustedOrigin(value as string, file))
      : undefined;
    return {
      schemaVersion: 1,
      ...(typeof host === "string" ? { host: parseHost(host, file) } : {}),
      ...(typeof port === "number" ? { port: parsePort(String(port)) } : {}),
      ...(trustedOrigins === undefined ? {} : { trustedOrigins }),
    };
  });

/** Merge host/port into the saved config; `reset` drops everything first. */
export const saveServiceConfig = (
  stateDir: string,
  update: ServiceConfigUpdate,
): Effect.Effect<
  ServiceConfig,
  ServeConfigError,
  SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const current = update.reset ? { schemaVersion: 1 as const } : yield* readServiceConfig(stateDir);
    const host = update.host === undefined ? current.host : parseHost(update.host, "--host");
    const port =
      update.port === undefined ? current.port : parsePort(String(update.port));
    const trustedOrigins = [
      ...new Set([
        ...(current.trustedOrigins ?? []),
        ...(update.trustedOrigins ?? []).map((origin) =>
          parseTrustedOrigin(origin, "--trusted-origin"),
        ),
      ]),
    ];
    const next: ServiceConfig = {
      schemaVersion: 1,
      ...(host === undefined ? {} : { host }),
      ...(port === undefined ? {} : { port }),
      ...(trustedOrigins.length === 0 ? {} : { trustedOrigins }),
    };
    yield* writeJsonAtomic(serviceConfigPath(path, stateDir), next, 0o600).pipe(
      Effect.mapError(
        (cause) =>
          new ServeConfigError({
            message: `Could not write the service config: ${cause.message}`,
          }),
      ),
    );
    return next;
  });

export const makeServiceToken = (): Effect.Effect<string, never, SecureRandom.SecureRandom> =>
  Effect.gen(function* () {
    const crypto = yield* SecureRandom.SecureRandom;
    const bytes = yield* crypto.randomBytes(32).pipe(Effect.orDie);
    return Base64Url.encode(bytes);
  });

export const readServiceRegistration = (
  stateDir: string,
): Effect.Effect<
  ServiceRegistration | undefined,
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const value = yield* readJson(serviceJsonPath(path, stateDir)).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (value === undefined) return undefined;
    if (typeof value !== "object" || value === null) return undefined;
    const record = value as Record<string, unknown>;
    if (
      typeof record["url"] !== "string" ||
      typeof record["token"] !== "string" ||
      typeof record["pid"] !== "number" ||
      record["apiVersion"] !== 1 ||
      record["name"] !== "ballast-agent"
    ) {
      return undefined;
    }
    return value as ServiceRegistration;
  });

export const writeServiceRegistration = (
  stateDir: string,
  registration: ServiceRegistration,
): Effect.Effect<
  void,
  never,
  SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    yield* ensureDir(stateDir, 0o700);
    yield* writeJsonAtomic(serviceJsonPath(path, stateDir), registration, 0o600);
  }).pipe(Effect.orDie);

export const readServiceLock = (
  stateDir: string,
): Effect.Effect<ServiceLock | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const value = yield* readJson(serviceLockPath(path, stateDir)).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (typeof value !== "object" || value === null) return undefined;
    const record = value as Record<string, unknown>;
    return typeof record["pid"] === "number"
      ? {
          pid: record["pid"],
          startedAt:
            typeof record["startedAt"] === "number" ? record["startedAt"] : 0,
        }
      : undefined;
  });

/** Remove service.json and service.lock, but only while they still name this process. */
export const clearServiceFiles = (
  stateDir: string,
): Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const registration = yield* readServiceRegistration(stateDir);
    if (registration?.pid === process.pid) yield* removeFile(serviceJsonPath(path, stateDir));
    const lock = yield* readServiceLock(stateDir);
    if (lock?.pid === process.pid) yield* removeFile(serviceLockPath(path, stateDir));
  }).pipe(Effect.ignore);

export const processAlive = (pid: number): boolean => {
  if (pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EPERM";
  }
};

export const probeHealth = async (url: string): Promise<boolean> => {
  try {
    const response = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(750),
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return (
      typeof body === "object" &&
      body !== null &&
      "apiVersion" in body &&
      body.apiVersion === 1
    );
  } catch {
    return false;
  }
};

/** How long a live lock holder may go without registering before its pid is presumed reused. */
const LOCK_STARTUP_GRACE_MS = 5 * 60_000;

/**
 * Acquire the single-service lock with an exclusive create. A lock whose pid
 * is alive belongs to a running or still-starting service (service.json is
 * written only after warm-up), so it is never taken over; only a dead pid, or
 * a live one that never registered within the grace period (pid reuse), is
 * treated as stale.
 */
export const acquireLock = (
  stateDir: string,
): Effect.Effect<
  void,
  ServeConfigError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* ensureDir(stateDir, 0o700).pipe(Effect.orDie);
    const lockPath = serviceLockPath(path, stateDir);
    const create = fs
      .writeFileString(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n", {
        flag: "wx",
        mode: 0o600,
      })
      .pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );

    for (let attempt = 0; attempt < 2; attempt++) {
      if (yield* create) return;
      const existing = yield* readServiceLock(stateDir);
      if (existing !== undefined && existing.pid !== process.pid && processAlive(existing.pid)) {
        const registration = yield* readServiceRegistration(stateDir);
        const registered = registration !== undefined && registration.pid === existing.pid;
        const healthy = registered && (yield* Effect.promise(() => probeHealth(registration.url)));
        const starting = !registered && Date.now() - existing.startedAt < LOCK_STARTUP_GRACE_MS;
        if (healthy || starting) {
          return yield* Effect.fail(
            new ServeConfigError({
              message: `A Ballast service is already ${healthy ? "running" : "starting"} (pid ${existing.pid}).`,
            }),
          );
        }
      }
      yield* removeFile(lockPath).pipe(Effect.ignore);
    }
    return yield* Effect.fail(
      new ServeConfigError({ message: "Could not acquire the service lock at " + lockPath }),
    );
  });

const constantTimeEqual = (left: string, right: string): boolean => {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  if (a.byteLength !== b.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < a.byteLength; index++) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
};

export const tokenEquals = constantTimeEqual;

const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];

/**
 * In dev the UI is served by a Vite server on whatever loopback port was free,
 * so any loopback port is accepted.
 */
const loopbackAnyPort = (host: string): boolean => {
  const separator = host.lastIndexOf(":");
  if (separator === -1) return false;
  const port = host.slice(separator + 1);
  return loopbackHosts.includes(host.slice(0, separator)) && /^\d{1,5}$/.test(port);
};

/** A bare origin (scheme and host, no path), normalized so default ports disappear. */
export const parseTrustedOrigin = (raw: string, source: string): string => {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ServeConfigError({
      message: `${source} needs an origin such as https://box.example.ts.net, not "${trimmed}"`,
    });
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new ServeConfigError({
      message: `${source} needs an origin (no path, credentials or query), not "${trimmed}"`,
    });
  }
  return url.origin;
};

const trustedHosts = (origins: ReadonlyArray<string>): ReadonlyArray<string> =>
  origins.map((origin) => new URL(origin).host);

/** Bare IPv6 literals take brackets in a host header or URL. */
const formattedHost = (host: string): string => (isIP(host) === 6 ? `[${host}]` : host);

const wildcardHosts = new Set(["0.0.0.0", "::", "[::]"]);

/** The address a local client can use; a wildcard bind advertises loopback. */
export const serviceHost = (host: string): string =>
  wildcardHosts.has(host) ? "127.0.0.1" : host;

/** `http://host:port` as a browser spells the bound interface (default port omitted). */
export const serviceOrigin = (host: string, port: number): string =>
  "http://" + formattedHost(host) + (port === 80 ? "" : `:${port}`);

/** The URL written to service.json for local clients. */
export const serviceUrl = (host: string, port: number): string =>
  serviceOrigin(serviceHost(host), port);

export const isLoopbackUrl = (value: string): boolean => {
  try {
    return loopbackHosts.includes(new URL(value).hostname);
  } catch {
    return false;
  }
};

/**
 * Browser links for a running service: every origin it admits, with the token
 * in the query (the UI swaps it for a session cookie). Addresses another
 * machine can open come first, since loopback is only useful in place.
 */
export const serviceLinks = (
  service: Pick<ServiceRegistration, "url" | "token" | "trustedOrigins">,
): ReadonlyArray<string> => {
  const links: Array<string> = [];
  const seen = new Set<string>();
  for (const origin of [service.url, ...(service.trustedOrigins ?? [])]) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    const link = new URL("/", url);
    link.searchParams.set("token", service.token);
    if (seen.has(link.href)) continue;
    seen.add(link.href);
    links.push(link.href);
  }
  return [
    ...links.filter((link) => !isLoopbackUrl(link)),
    ...links.filter(isLoopbackUrl),
  ];
};

export const hostAllowed = (
  host: string | undefined,
  port: number,
  dev: boolean,
  trustedOrigins: ReadonlyArray<string> = [],
): boolean => {
  if (host === undefined || host === "") return false;
  if (dev && loopbackAnyPort(host)) return true;
  if (loopbackHosts.map((name) => `${name}:${port}`).includes(host)) return true;
  return trustedHosts(trustedOrigins).includes(host);
};

export const originAllowed = (
  origin: string | undefined,
  port: number,
  dev: boolean,
  trustedOrigins: ReadonlyArray<string> = [],
): boolean => {
  if (origin === undefined || origin === "") return true;
  // The desktop shell serves the UI from its own scheme (apps/desktop/src/main/app-protocol.ts).
  if (origin === "ballast://app") return true;
  if (trustedOrigins.includes(origin)) return true;
  if (!origin.startsWith("http://")) return false;
  const host = origin.slice("http://".length);
  if (dev && loopbackAnyPort(host)) return true;
  return loopbackHosts.map((name) => `${name}:${port}`).includes(host);
};

export const resolveServiceVersion = (): Effect.Effect<
  string,
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const env = yield* readEnvironment(["BALLAST_SERVICE_VERSION"]);
    const configured = envValue(env, "BALLAST_SERVICE_VERSION");
    if (configured !== undefined) return configured;
    const moduleDir = yield* path.fromFileUrl(new URL(".", import.meta.url)).pipe(Effect.orDie);
    const candidates = [
      path.join(moduleDir, "version.json"),
      path.join(moduleDir, "..", "version.json"),
    ];
    for (const candidate of candidates) {
      const value = yield* readJson(candidate).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      if (typeof value === "object" && value !== null) {
        const version = (value as { version?: unknown }).version;
        if (typeof version === "string" && version !== "") return version;
      }
    }
    return AGENT_VERSION;
  });

export const machineName = (): string => hostname() || "machine";

export const isAbsoluteProjectPath = isAbsolutePath;
export const pathExists = fileExists;
