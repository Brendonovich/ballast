import * as Config from "effect/Config";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ensureDir, readJson, writeJsonAtomic } from "./fs.ts";

export type Environment = Readonly<Record<string, string | undefined>>;

/** Read a fixed set of environment variables through Effect's Config service. */
export const readEnvironment = (
  keys: ReadonlyArray<string> = ["BALLAST_DATA_DIR", "XDG_DATA_HOME", "LOCALAPPDATA", "HOME"],
): Effect.Effect<Environment> =>
  Effect.forEach(
    keys,
    (key) =>
      Config.String(key).pipe(
        Config.option,
        Effect.orDie,
        Effect.map((value) => [key, Option.getOrUndefined(value)] as const),
      ),
  ).pipe(Effect.map((entries) => Object.fromEntries(entries)));

const PairedAccountSchema = Schema.Struct({
  id: Schema.String,
  login: Schema.String,
  displayName: Schema.String,
});
export type PairedAccount = Schema.Schema.Type<typeof PairedAccountSchema>;

const CloudSessionSchema = Schema.Struct({
  version: Schema.Literal(2),
  url: Schema.String,
  machineId: Schema.String,
  machineName: Schema.String,
  machineKey: Schema.String,
  account: PairedAccountSchema,
  accessToken: Schema.String,
  refreshToken: Schema.String,
  accessExpiresAt: Schema.Number,
  refreshExpiresAt: Schema.Number,
  scopes: Schema.Array(Schema.String),
  signedInAt: Schema.Number,
  /** slot -> cloud Twitch connection id. */
  bindings: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type CloudSession = Schema.Schema.Type<typeof CloudSessionSchema>;

/**
 * Where Ballast keeps local state. Override with `BALLAST_DATA_DIR`.
 *
 * Tokens are plain JSON for now; moving them to the OS keychain is planned and
 * documented in docs/integrations/twitch.md.
 */
export const resolveDataDir = (path: Path.Path, env: Environment): string => {
  const explicit = env["BALLAST_DATA_DIR"];
  if (explicit !== undefined && explicit !== "") {
    return path.resolve(explicit);
  }
  const xdg = env["XDG_DATA_HOME"];
  if (xdg !== undefined && xdg !== "") {
    return path.join(xdg, "ballast");
  }
  if (process.platform === "win32" && env["LOCALAPPDATA"] !== undefined) {
    return path.join(env["LOCALAPPDATA"], "ballast");
  }
  return path.join(env["HOME"] ?? "", ".local", "share", "ballast");
};

export const cloudPairingPath = (path: Path.Path, dataDir: string): string =>
  path.join(dataDir, "cloud.json");

export const dataDirOf = (
  dataDir: string | undefined,
): Effect.Effect<string, never, Path.Path> =>
  dataDir === undefined
    ? Effect.gen(function* () {
        const path = yield* Path.Path;
        return resolveDataDir(path, yield* readEnvironment());
      })
    : Effect.succeed(dataDir);

export const decodeCloudSession = (value: unknown): CloudSession =>
  Schema.decodeUnknownSync(CloudSessionSchema)(value);

export const readCloudSession = (
  dataDir?: string,
): Effect.Effect<CloudSession | undefined, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const root = yield* dataDirOf(dataDir);
    const value = yield* readJson(cloudPairingPath(path, root));
    if (value === undefined) return undefined;
    // A stale or corrupt file is a typed failure, not a defect: callers log it
    // and treat the machine as signed out instead of failing to start.
    return yield* Schema.decodeUnknownEffect(CloudSessionSchema)(value);
  });

export const writeCloudSession = (
  session: CloudSession,
  dataDir?: string,
): Effect.Effect<
  void,
  unknown,
  SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const root = yield* dataDirOf(dataDir);
    yield* ensureDir(root);
    yield* writeJsonAtomic(cloudPairingPath(path, root), session);
  });

