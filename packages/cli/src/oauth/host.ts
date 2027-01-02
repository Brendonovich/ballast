import { Context, Effect, Layer } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import type {
  CredentialOAuthHost,
  ExistingCredentialAuthorization,
} from "@ballast/core";
import {
  DEFAULT_OAUTH_SERVICE_URL,
  authorizeViaRelay,
  refreshRelayToken,
} from "./relay.ts";
import {
  defaultOAuthStorePath,
  loadStoredAuthorization,
  saveStoredAuthorization,
} from "./store.ts";

export interface CredentialOAuthHostOptions {
  /** Injectable for tests; defaults to opening the system browser. */
  readonly openUrl?: (url: string) => Effect.Effect<void, Error>;
  /** Called when a validated stored authorization exists; return true to reuse it. */
  readonly chooseExistingAuthorization?: (
    existing: ExistingCredentialAuthorization,
  ) => Effect.Effect<boolean, unknown>;
  /** Override the local OAuth token store path (also read from BALLAST_OAUTH_STORE). */
  readonly storePath?: string;
}

const resolveServiceUrl = (serviceUrl: string | undefined): string =>
  serviceUrl ?? process.env.BALLAST_OAUTH_URL ?? DEFAULT_OAUTH_SERVICE_URL;

/** Build the host-provided OAuth flow, storage and prompts used by credential providers. */
export const makeCredentialOAuthHost = (
  options: CredentialOAuthHostOptions = {},
): CredentialOAuthHost => {
  const storePath = options.storePath ?? defaultOAuthStorePath();
  const chooseExisting =
    options.chooseExistingAuthorization ?? (() => Effect.succeed(true));
  return {
    authorize: (request) =>
      Effect.scoped(
        authorizeViaRelay({
          provider: request.oauth,
          serviceUrl: resolveServiceUrl(request.serviceUrl),
          scopes: request.scopes,
          ...(options.openUrl === undefined ? {} : { openUrl: options.openUrl }),
        }),
      ),
    refresh: (request) =>
      Effect.scoped(
        Effect.gen(function* () {
          const httpContext = yield* Layer.build(FetchHttpClient.layer);
          const httpClient = Context.get(httpContext, HttpClient.HttpClient);
          return yield* refreshRelayToken({
            http: httpClient,
            serviceUrl: resolveServiceUrl(request.serviceUrl),
            provider: request.oauth,
            refreshToken: request.refreshToken,
          });
        }),
      ),
    loadAuthorization: (oauth) =>
      Effect.sync(() => loadStoredAuthorization(oauth, storePath)),
    saveAuthorization: (oauth, value) =>
      Effect.sync(() => {
        try {
          saveStoredAuthorization(oauth, value, storePath);
        } catch {
          // Authorization remains usable in memory when storage is unavailable.
        }
      }),
    chooseExistingAuthorization: chooseExisting,
  };
};
