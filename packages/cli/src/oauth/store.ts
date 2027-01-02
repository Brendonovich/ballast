import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type StoredOAuthAuthorization = Readonly<Record<string, unknown>>;

interface OAuthStoreFile {
  readonly version: 1;
  readonly authorizations: Record<string, StoredOAuthAuthorization>;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const readStore = (storePath: string): OAuthStoreFile => {
  if (!existsSync(storePath)) return { version: 1, authorizations: {} };
  try {
    const record = asRecord(JSON.parse(readFileSync(storePath, "utf8")));
    const authorizationsRecord = asRecord(record?.authorizations);
    if (authorizationsRecord === undefined) return { version: 1, authorizations: {} };
    const authorizations: Record<string, StoredOAuthAuthorization> = {};
    for (const [key, value] of Object.entries(authorizationsRecord)) {
      const entry = asRecord(value);
      if (entry !== undefined) authorizations[key] = entry;
    }
    return { version: 1, authorizations };
  } catch {
    return { version: 1, authorizations: {} };
  }
};

export const defaultOAuthStorePath = (): string => {
  const override = process.env.BALLAST_OAUTH_STORE;
  if (override !== undefined && override.trim().length > 0) return override;
  const dataHome =
    process.env.XDG_DATA_HOME !== undefined && process.env.XDG_DATA_HOME.length > 0
      ? process.env.XDG_DATA_HOME
      : join(homedir(), ".local", "share");
  return join(dataHome, "ballast", "oauth.json");
};

export const loadStoredAuthorization = (
  oauth: string,
  storePath: string,
): StoredOAuthAuthorization | undefined => readStore(storePath).authorizations[oauth];

export const saveStoredAuthorization = (
  oauth: string,
  value: unknown,
  storePath: string,
): void => {
  const entry = asRecord(value);
  if (entry === undefined) return;
  const store = readStore(storePath);
  const authorizations = {
    ...store.authorizations,
    [oauth]: entry,
  };
  const directory = dirname(storePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tempPath = `${storePath}.${process.pid}.tmp`;
  const content = JSON.stringify({ version: 1, authorizations }, null, 2) + "\n";
  writeFileSync(tempPath, content, { mode: 0o600 });
  try {
    chmodSync(tempPath, 0o600);
  } catch {
    // Best effort on platforms without POSIX permissions.
  }
  renameSync(tempPath, storePath);
};
