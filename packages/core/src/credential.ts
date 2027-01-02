import { Effect, Schema } from "effect";
import type { Scope } from "effect/Scope";

/** A value a credential can expose to config references or consumers. */
export type CredentialFieldValue = string | number | boolean | ReadonlyArray<string>;

/** Field names a credential exposes, for example `accessToken` or `userId`. */
export type CredentialFields = Readonly<Record<string, CredentialFieldValue | undefined>>;

export interface CredentialCapability<Fields = CredentialFields> {
  /** Current fields; providers with expiring tokens may refresh before returning them. */
  readonly fields: Effect.Effect<Fields, unknown>;
  /** Force a refresh and return the updated fields. */
  readonly refresh: Effect.Effect<Fields, unknown>;
}

export interface CredentialResourceUsage {
  /** Resource id assigned to or referencing this credential. */
  readonly id: string;
  /** Script requirements declared by that resource. */
  readonly requirements: ReadonlyArray<unknown>;
}

export interface CredentialOAuthToken {
  readonly accessToken: string;
  readonly refreshToken: string | undefined;
  readonly expiresIn: number;
  readonly scopes: ReadonlyArray<string>;
  readonly tokenType: string | undefined;
}

export interface CredentialOAuthAuthorizeRequest {
  /** Normalized OAuth domain or domain/subpath, e.g. `twitch.tv` or `twitch.tv/bot`. */
  readonly oauth: string;
  /** Relay origin override; defaults to the host's configured OAuth service. */
  readonly serviceUrl?: string;
  readonly scopes: ReadonlyArray<string>;
}

export interface CredentialOAuthRefreshRequest {
  readonly oauth: string;
  readonly serviceUrl?: string;
  readonly refreshToken: string;
}

export interface ExistingCredentialAuthorization {
  /** User-defined credential id. */
  readonly id: string;
  /** Normalized OAuth domain or domain/subpath. */
  readonly oauth: string;
  /** Human-readable account description shown by the host. */
  readonly description: string;
  /** Provider-defined details for hosts that want to render them. */
  readonly details?: Readonly<Record<string, unknown>>;
}

/** Host-provided OAuth machinery shared by credential providers. */
export interface CredentialOAuthHost {
  authorize: (
    request: CredentialOAuthAuthorizeRequest,
  ) => Effect.Effect<CredentialOAuthToken, Error>;
  refresh: (
    request: CredentialOAuthRefreshRequest,
  ) => Effect.Effect<CredentialOAuthToken, Error>;
  /** Previously stored authorization data for `oauth`, if any. */
  loadAuthorization: (oauth: string) => Effect.Effect<unknown, never>;
  saveAuthorization: (oauth: string, value: unknown) => Effect.Effect<void, never>;
  /** Ask whether a validated stored authorization should be reused. */
  chooseExistingAuthorization: (
    existing: ExistingCredentialAuthorization,
  ) => Effect.Effect<boolean, unknown>;
}

export interface CredentialConnectContext {
  /** User-defined credential id from the config credentials section. */
  readonly id: string;
  /** Normalized OAuth domain or domain/subpath, e.g. `twitch.tv` or `twitch.tv/bot`. */
  readonly oauth: string;
  /** Declared resources using this credential and their requirements. */
  readonly resources: ReadonlyArray<CredentialResourceUsage>;
  /** Ask the host to confirm opening an interactive authorization flow. */
  readonly confirmAuthorization: Effect.Effect<void, unknown>;
  /** Host-provided OAuth flow, storage and prompts. */
  readonly oauthHost?: CredentialOAuthHost;
}

/**
 * Provider for one OAuth site, keyed by its domain. Credential configs are
 * user-named entries under `credentials` whose `oauth` field is a domain (such
 * as `twitch.tv`) with an optional subpath (`twitch.tv/bot`) for multiple OAuth
 * endpoints/things on the same site.
 */
export interface CredentialDefinition<Config = any, Fields = CredentialFields> {
  /** Host/domain this provider serves, e.g. `twitch.tv`. */
  readonly domain: string;
  /** Schema for the credential's JSON config (excluding the common `oauth` field). */
  readonly config: Schema.Codec<Config, unknown, never, never>;
  /** True when connect decides whether to reuse an existing authorization before prompting the browser. */
  readonly handlesAuthorizationPrompt?: boolean;
  /** Authorize the credential and expose its live fields; scoped cleanup closes it. */
  readonly connect: (
    config: Config,
    context: CredentialConnectContext,
  ) => Effect.Effect<CredentialCapability<Fields>, unknown, Scope>;
}

export interface CredentialTarget<Fields = CredentialFields> {
  readonly id: string;
  readonly oauth: string;
  readonly fields: Effect.Effect<Fields, unknown>;
  readonly refresh: Effect.Effect<Fields, unknown>;
}

/** Runtime access to credentials prepared for this run, keyed by credential id. */
export interface CredentialService {
  readonly get: <Fields = CredentialFields>(
    id: string,
  ) => Effect.Effect<CredentialTarget<Fields>, unknown>;
}

/**
 * Normalize a credential's `oauth` field to `domain[/subpath]`.
 * Accepts a bare domain, a domain with a subpath, or an http(s) URL.
 */
export const normalizeCredentialSource = (value: string): string | undefined => {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  let host: string;
  let rawPath = "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    host = url.hostname;
    rawPath = url.pathname;
  } else {
    const slash = trimmed.indexOf("/");
    host = slash === -1 ? trimmed : trimmed.slice(0, slash);
    rawPath = slash === -1 ? "" : trimmed.slice(slash);
  }
  host = host.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("www.")) host = host.slice(4);
  if (host.length === 0 || /\s/.test(host) || host.includes(":")) return undefined;
  let path = rawPath.replace(/\/+$/, "");
  if (path === "/") path = "";
  if (path.length > 0 && !path.startsWith("/")) path = "/" + path;
  if (/\s/.test(path)) return undefined;
  return host + path;
};

/** Older name kept as an alias for OAuth domain normalization. */
export const normalizeCredentialReference = normalizeCredentialSource;

export const credentialDomainOf = (source: string): string => {
  const normalized = normalizeCredentialSource(source) ?? source.trim().toLowerCase();
  const slash = normalized.indexOf("/");
  return slash === -1 ? normalized : normalized.slice(0, slash);
};

export const findCredentialDefinition = (
  definitions: ReadonlyArray<CredentialDefinition<any, any>>,
  source: string,
): CredentialDefinition<any, any> | undefined => {
  const domain = credentialDomainOf(source);
  return definitions.find((definition) => {
    const normalized = normalizeCredentialSource(definition.domain);
    return normalized !== undefined && normalized === domain;
  });
};

export interface CredentialFieldReference {
  readonly id: string;
  readonly field: string;
  readonly token: string;
}

const CREDENTIAL_FIELD_REFERENCE = /\{(?:oauth|credential):([^}]+)\}/g;

/** Parse `my-twitch.accessToken` (credential id and field are split at the last dot). */
export const parseCredentialFieldReference = (
  token: string,
): { readonly id: string; readonly field: string } | undefined => {
  const dot = token.lastIndexOf(".");
  if (dot <= 0 || dot === token.length - 1) return undefined;
  const id = token.slice(0, dot);
  const field = token.slice(dot + 1).trim();
  if (id.length === 0 || id.trim() !== id || /[{}]/.test(id)) return undefined;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) return undefined;
  return { id, field };
};

/** Find all `{oauth:<id>.<field>}` / `{credential:<id>.<field>}` references in a config value. */
export const collectCredentialFieldReferences = (
  value: unknown,
  path = "",
): Effect.Effect<ReadonlyArray<CredentialFieldReference & { readonly path: string }>, Error> =>
  Effect.gen(function* () {
    if (typeof value === "string") {
      if (!value.includes("{oauth:") && !value.includes("{credential:")) return [];
      const found: Array<CredentialFieldReference & { readonly path: string }> = [];
      for (const match of value.matchAll(CREDENTIAL_FIELD_REFERENCE)) {
        const token = match[1]!;
        const parsed = parseCredentialFieldReference(token);
        if (parsed === undefined) {
          return yield* Effect.fail(
            new Error(
              `Invalid credential reference "${match[0]}"` +
                (path === "" ? "" : ` (referenced by config field "${path}")`),
            ),
          );
        }
        found.push({ ...parsed, token: match[0]!, path });
      }
      return found;
    }
    if (Array.isArray(value)) {
      const found: Array<CredentialFieldReference & { readonly path: string }> = [];
      for (let index = 0; index < value.length; index++) {
        found.push(
          ...(yield* collectCredentialFieldReferences(
            value[index],
            `${path}[${index}]`,
          )),
        );
      }
      return found;
    }
    if (typeof value === "object" && value !== null) {
      const found: Array<CredentialFieldReference & { readonly path: string }> = [];
      for (const [key, item] of Object.entries(value)) {
        found.push(
          ...(yield* collectCredentialFieldReferences(
            item,
            path === "" ? key : `${path}.${key}`,
          )),
        );
      }
      return found;
    }
    return [];
  });

const formatCredentialField = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map((item) => String(item)).join(" ");
  return undefined;
};

/**
 * Resolve `{oauth:<id>.<field>}` / `{credential:<id>.<field>}` references in
 * config values. References are substituted inline like `{env:NAME}`.
 */
export const resolveConfigCredentialFields = (
  value: unknown,
  fieldsById: ReadonlyMap<string, CredentialFields>,
  path = "",
): Effect.Effect<unknown, Error> =>
  Effect.gen(function* () {
    if (typeof value === "string") {
      if (!value.includes("{oauth:") && !value.includes("{credential:")) return value;
      let resolvedValue = "";
      let cursor = 0;
      for (const match of value.matchAll(CREDENTIAL_FIELD_REFERENCE)) {
        const token = match[1]!;
        const parsed = parseCredentialFieldReference(token);
        if (parsed === undefined) {
          return yield* Effect.fail(
            new Error(
              `Invalid credential reference "${match[0]}"` +
                (path === "" ? "" : ` (referenced by config field "${path}")`),
            ),
          );
        }
        const fields = fieldsById.get(parsed.id);
        if (fields === undefined) {
          return yield* Effect.fail(
            new Error(
              `Credential "${parsed.id}" is not configured` +
                (path === "" ? "" : ` (referenced by config field "${path}")`),
            ),
          );
        }
        const raw = fields[parsed.field];
        const formatted = formatCredentialField(raw);
        if (formatted === undefined) {
          return yield* Effect.fail(
            new Error(
              `Credential "${parsed.id}" has no value for field "${parsed.field}"` +
                (path === "" ? "" : ` (referenced by config field "${path}")`),
            ),
          );
        }
        const index = match.index ?? 0;
        resolvedValue += value.slice(cursor, index) + formatted;
        cursor = index + match[0].length;
      }
      resolvedValue += value.slice(cursor);
      return resolvedValue;
    }
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (let index = 0; index < value.length; index++) {
        items.push(
          yield* resolveConfigCredentialFields(
            value[index],
            fieldsById,
            `${path}[${index}]`,
          ),
        );
      }
      return items;
    }
    if (typeof value === "object" && value !== null) {
      const entries: Array<[string, unknown]> = [];
      for (const [key, item] of Object.entries(value)) {
        entries.push([
          key,
          yield* resolveConfigCredentialFields(
            item,
            fieldsById,
            path === "" ? key : `${path}.${key}`,
          ),
        ]);
      }
      return Object.fromEntries(entries);
    }
    return value;
  });