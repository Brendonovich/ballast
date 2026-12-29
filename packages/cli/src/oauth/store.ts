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

export interface StoredTwitchAuthorization {
  readonly oauth: string;
  readonly serviceUrl: string | undefined;
  readonly accessToken: string;
  readonly refreshToken: string | undefined;
  readonly expiresAt: number;
  readonly tokenType: string | undefined;
  readonly scopes: ReadonlyArray<string>;
  readonly clientId: string;
  readonly userId: string;
  readonly login: string | undefined;
  readonly displayName: string | undefined;
}

interface OAuthStoreFile {
  readonly version: 1;
  readonly authorizations: Record<string, StoredTwitchAuthorization>;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const optionalString = (value: unknown): { readonly value: string | undefined } =>
  typeof value === "string" ? { value } : { value: undefined };

const parseStoredAuthorization = (value: unknown): StoredTwitchAuthorization | undefined => {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const oauth = record.oauth;
  const accessToken = record.accessToken;
  const expiresAt = record.expiresAt;
  const clientId = record.clientId;
  const userId = record.userId;
  const scopes = record.scopes;
  if (
    typeof oauth !== "string" ||
    typeof accessToken !== "string" ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    typeof clientId !== "string" ||
    typeof userId !== "string" ||
    !Array.isArray(scopes) ||
    scopes.some((scope) => typeof scope !== "string")
  ) {
    return undefined;
  }
  const serviceUrl = optionalString(record.serviceUrl).value;
  const refreshToken = optionalString(record.refreshToken).value;
  const tokenType = optionalString(record.tokenType).value;
  const login = optionalString(record.login).value;
  const displayName = optionalString(record.displayName).value;
  return {
    oauth,
    serviceUrl,
    accessToken,
    refreshToken,
    expiresAt,
    tokenType,
    scopes: scopes as Array<string>,
    clientId,
    userId,
    login,
    displayName,
  };
};

const readStore = (storePath: string): OAuthStoreFile => {
  if (!existsSync(storePath)) return { version: 1, authorizations: {} };
  try {
    const record = asRecord(JSON.parse(readFileSync(storePath, "utf8")));
    const authorizationsRecord = asRecord(record?.authorizations);
    if (authorizationsRecord === undefined) return { version: 1, authorizations: {} };
    const authorizations: Record<string, StoredTwitchAuthorization> = {};
    for (const [key, value] of Object.entries(authorizationsRecord)) {
      const entry = parseStoredAuthorization(value);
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

export const loadStoredTwitchAuthorization = (
  oauth: string,
  storePath: string,
): StoredTwitchAuthorization | undefined => readStore(storePath).authorizations[oauth];

export const saveStoredTwitchAuthorization = (
  entry: StoredTwitchAuthorization,
  storePath: string,
): void => {
  const store = readStore(storePath);
  const authorizations = {
    ...store.authorizations,
    [entry.oauth]: entry,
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
