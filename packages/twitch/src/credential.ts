import { Context, Effect, Layer, Ref, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import type { CredentialDefinition } from "@ballast/core";
import { Authorization } from "@ballast/effect-twitch";

export const TWITCH_CREDENTIAL_DOMAIN = "twitch.tv";

export const TwitchCredentialConfigSchema = Schema.Struct({
  /** Ballast OAuth relay origin; defaults to BALLAST_OAUTH_URL or the Ballast service. */
  serviceUrl: Schema.optional(Schema.String),
  /** Optional expected Twitch application client id for the issued token. */
  clientId: Schema.optional(Schema.String),
  /** Optional expected Twitch user id for the issued token. */
  userId: Schema.optional(Schema.String),
  /** Overridable for a mock server; defaults to https://id.twitch.tv/oauth2/validate. */
  validateUrl: Schema.optional(Schema.String),
  /** Extra scopes to request in addition to scopes required by assigned resources. */
  scopes: Schema.optional(Schema.Array(Schema.String)),
});

export type TwitchCredentialConfig = Schema.Schema.Type<typeof TwitchCredentialConfigSchema>;

export type TwitchCredentialFields = {
  readonly accessToken: string;
  readonly refreshToken: string | undefined;
  readonly expiresAt: number;
  readonly tokenType: string | undefined;
  readonly scopes: ReadonlyArray<string>;
  readonly clientId: string;
  readonly userId: string;
  readonly login: string | undefined;
};

export interface ExistingTwitchAuthorization {
  readonly id: string;
  readonly oauth: string;
  readonly login: string | undefined;
  readonly displayName: string | undefined;
  readonly userId: string;
  readonly clientId: string;
  readonly scopes: ReadonlyArray<string>;
}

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

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export const parseStoredTwitchAuthorization = (
  value: unknown,
): StoredTwitchAuthorization | undefined => {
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
  return {
    oauth,
    serviceUrl: optionalString(record.serviceUrl),
    accessToken,
    refreshToken: optionalString(record.refreshToken),
    expiresAt,
    tokenType: optionalString(record.tokenType),
    scopes: scopes as Array<string>,
    clientId,
    userId,
    login: optionalString(record.login),
    displayName: optionalString(record.displayName),
  };
};

export const formatTwitchAuthorization = (existing: ExistingTwitchAuthorization): string => {
  const handle =
    existing.login !== undefined && existing.login.length > 0 ? "@" + existing.login : undefined;
  const displayName =
    existing.displayName !== undefined &&
    existing.displayName.length > 0 &&
    existing.displayName !== existing.login
      ? existing.displayName
      : undefined;
  const name =
    displayName !== undefined && handle !== undefined
      ? `${displayName} (${handle})`
      : (handle ?? displayName);
  if (name === undefined) return `user ${existing.userId}`;
  return `${name} (user id ${existing.userId})`;
};

const storedToFields = (
  stored: StoredTwitchAuthorization,
  validated: Authorization.ValidatedTwitchToken,
  accessToken: string,
  refreshToken: string | undefined,
  tokenType: string | undefined,
): TwitchCredentialFields => ({
  accessToken,
  refreshToken,
  expiresAt:
    validated.expiresIn > 0 ? Date.now() + validated.expiresIn * 1000 : stored.expiresAt,
  tokenType,
  scopes: validated.scopes,
  clientId: validated.clientId,
  userId: validated.userId,
  login: validated.login,
});

/**
 * Build the `twitch.tv` OAuth credential provider. Credential ids are
 * user-defined in config and each credential's `oauth` field names its domain
 * or domain/subpath. One credential is shared by every Twitch resource
 * referencing it; scopes are the union of the referencing resources'
 * requirements plus any explicit `scopes` in its config.
 */
export const makeTwitchCredential =
  (): CredentialDefinition<TwitchCredentialConfig, TwitchCredentialFields> => ({
    domain: TWITCH_CREDENTIAL_DOMAIN,
    config: TwitchCredentialConfigSchema,
    handlesAuthorizationPrompt: true,
    connect: (config, context) =>
      Effect.gen(function* () {
        const host = context.oauthHost;
        if (host === undefined) {
          return yield* Effect.fail(
            new Error("Twitch credential requires an OAuth host in the credential context"),
          );
        }
        const httpContext = yield* Layer.build(FetchHttpClient.layer);
        const httpClient = Context.get(httpContext, HttpClient.HttpClient);
        const requirements = context.resources.flatMap((resource) => [...resource.requirements]);
        const requirementScopes = Authorization.twitchRequirementScopes(requirements);
        const configuredScopes = config.scopes ?? [];
        const scopes = [...new Set([...requirementScopes, ...configuredScopes])];
        const serviceUrl = config.serviceUrl;

        const capabilityFor = (
          initial: TwitchCredentialFields,
          displayName: string | undefined,
        ) =>
          Effect.gen(function* () {
            const stateRef = yield* Ref.make<TwitchCredentialFields>(initial);
            const persist = (fields: TwitchCredentialFields): Effect.Effect<void> =>
              host.saveAuthorization(context.oauth, {
                oauth: context.oauth,
                serviceUrl,
                accessToken: fields.accessToken,
                refreshToken: fields.refreshToken,
                expiresAt: fields.expiresAt,
                tokenType: fields.tokenType,
                scopes: fields.scopes,
                clientId: fields.clientId,
                userId: fields.userId,
                login: fields.login,
                displayName,
              });
            yield* persist(initial);

            const refresh: Effect.Effect<TwitchCredentialFields, Error> = Effect.gen(function* () {
              const current = yield* Ref.get(stateRef);
              if (current.refreshToken === undefined) {
                return yield* Effect.fail(
                  new Error(
                    `Twitch credential "${context.id}" did not include a refresh token; run the script again to re-authorize`,
                  ),
                );
              }
              const refreshed = yield* host.refresh({
                oauth: context.oauth,
                ...(serviceUrl === undefined ? {} : { serviceUrl }),
                refreshToken: current.refreshToken,
              });
              const updated: TwitchCredentialFields = {
                ...current,
                accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken ?? current.refreshToken,
                expiresAt: Date.now() + refreshed.expiresIn * 1000,
                tokenType: refreshed.tokenType ?? current.tokenType,
                scopes: refreshed.scopes.length > 0 ? refreshed.scopes : current.scopes,
              };
              yield* Ref.set(stateRef, updated);
              yield* persist(updated);
              return updated;
            });

            const fields: Effect.Effect<TwitchCredentialFields, unknown> = Effect.gen(function* () {
              const current = yield* Ref.get(stateRef);
              if (current.expiresAt - 60_000 > Date.now()) return current;
              return yield* refresh;
            });

            return { fields, refresh };
          });

        const scopeFailure = (
          userId: string,
          grantedScopes: ReadonlyArray<string>,
        ): Effect.Effect<string | undefined> =>
          Effect.gen(function* () {
            const missingConfigured = configuredScopes.filter(
              (scope) => !grantedScopes.includes(scope),
            );
            const requirementFailure = yield* Authorization.validateGrantedScopes(
              userId,
              grantedScopes,
              requirements,
            ).pipe(
              Effect.as(undefined),
              Effect.catch((error) =>
                Effect.succeed(error instanceof Error ? error.message : String(error)),
              ),
            );
            const configuredFailure =
              missingConfigured.length > 0
                ? `Twitch credential is missing configured scopes: ${missingConfigured.join(", ")}`
                : undefined;
            if (requirementFailure === undefined) return configuredFailure;
            if (configuredFailure === undefined) return requirementFailure;
            return `${requirementFailure}\n${configuredFailure}`;
          });

        const validateStored = (
          stored: StoredTwitchAuthorization,
        ): Effect.Effect<
          | { readonly ok: true; readonly fields: TwitchCredentialFields }
          | { readonly ok: false; readonly reason: string }
        > =>
          Effect.gen(function* () {
            const validate = (accessToken: string) =>
              Authorization.validateUserAccessToken(config, httpClient, accessToken).pipe(
                Effect.map((validated) => ({ ok: true as const, validated })),
                Effect.catch((error) =>
                  Effect.succeed({
                    ok: false as const,
                    reason: error instanceof Error ? error.message : String(error),
                  }),
                ),
              );
            let accessToken = stored.accessToken;
            let refreshToken = stored.refreshToken;
            let tokenType = stored.tokenType;
            let result = yield* validate(accessToken);
            if (!result.ok && stored.refreshToken !== undefined) {
              const refreshed = yield* host
                .refresh({
                  oauth: context.oauth,
                  ...(serviceUrl === undefined ? {} : { serviceUrl }),
                  refreshToken: stored.refreshToken,
                })
                .pipe(
                  Effect.map((token) => ({ ok: true as const, token })),
                  Effect.catch(() => Effect.succeed({ ok: false as const })),
                );
              if (refreshed.ok) {
                accessToken = refreshed.token.accessToken;
                refreshToken = refreshed.token.refreshToken ?? stored.refreshToken;
                tokenType = refreshed.token.tokenType ?? stored.tokenType;
                result = yield* validate(accessToken);
              }
            }
            if (!result.ok) {
              return { ok: false as const, reason: result.reason };
            }
            const missing = yield* scopeFailure(result.validated.userId, result.validated.scopes);
            if (missing !== undefined) {
              return { ok: false as const, reason: missing };
            }
            return {
              ok: true as const,
              fields: storedToFields(
                stored,
                result.validated,
                accessToken,
                refreshToken,
                tokenType,
              ),
            };
          });

        const stored = parseStoredTwitchAuthorization(yield* host.loadAuthorization(context.oauth));
        const storedMatchesConfig =
          stored !== undefined &&
          (config.clientId === undefined || stored.clientId === config.clientId) &&
          (config.userId === undefined || stored.userId === config.userId);

        let skipBrowserConfirmation = false;
        if (stored !== undefined && storedMatchesConfig) {
          const reused = yield* validateStored(stored);
          if (reused.ok) {
            const existing: ExistingTwitchAuthorization = {
              id: context.id,
              oauth: context.oauth,
              login: reused.fields.login,
              displayName: stored.displayName,
              userId: reused.fields.userId,
              clientId: reused.fields.clientId,
              scopes: reused.fields.scopes,
            };
            const useExisting = yield* host.chooseExistingAuthorization({
              id: context.id,
              oauth: context.oauth,
              description: formatTwitchAuthorization(existing),
              details: {
                login: reused.fields.login,
                displayName: stored.displayName,
                userId: reused.fields.userId,
                clientId: reused.fields.clientId,
                scopes: reused.fields.scopes,
              },
            });
            if (useExisting) {
              return yield* capabilityFor(reused.fields, stored.displayName);
            }
            skipBrowserConfirmation = true;
          } else {
            yield* Effect.logWarning(
              `Stored Twitch authorization for credential "${context.id}" (${context.oauth}) cannot be reused: ${reused.reason}; re-authorization required`,
            );
          }
        }

        if (!skipBrowserConfirmation) {
          yield* context.confirmAuthorization;
        }

        const issued = yield* host.authorize({
          oauth: context.oauth,
          ...(serviceUrl === undefined ? {} : { serviceUrl }),
          scopes,
        });
        const validated = yield* Authorization.validateUserAccessToken(
          config,
          httpClient,
          issued.accessToken,
        );
        const missingScopes = yield* scopeFailure(validated.userId, validated.scopes);
        if (missingScopes !== undefined) {
          return yield* Effect.fail(new Error(`${missingScopes}; re-authorization required`));
        }
        const fields: TwitchCredentialFields = {
          accessToken: issued.accessToken,
          refreshToken: issued.refreshToken,
          expiresAt: Date.now() + issued.expiresIn * 1000,
          tokenType: issued.tokenType,
          scopes: validated.scopes,
          clientId: validated.clientId,
          userId: validated.userId,
          login: validated.login,
        };
        return yield* capabilityFor(fields, undefined);
      }),
  });

export const twitchCredential = makeTwitchCredential();
