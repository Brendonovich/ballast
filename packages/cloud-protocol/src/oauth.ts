import { Schema } from "effect";

/**
 * The cloud is an OAuth 2.0 authorization server for its own APIs (decision
 * 0017). People authenticate with Anomaly; Ballast clients use the device
 * authorization grant and receive short-lived access tokens plus rotating
 * refresh tokens.
 *
 * The wire format follows the RFCs, so fields are snake_case here even though
 * the rest of the protocol is camelCase.
 */

export const OAUTH_AS_METADATA_PATH = "/.well-known/oauth-authorization-server";
export const OAUTH_DEVICE_AUTHORIZATION_PATH = "/oauth2/device_authorization";
export const OAUTH_TOKEN_PATH = "/oauth2/token";
export const OAUTH_REVOKE_PATH = "/oauth2/revoke";
/** The page a person opens to enter a user code. */
export const OAUTH_DEVICE_PAGE_PATH = "/oauth2/device";
/** Starts the Anomaly sign-in for a pending code. */
export const OAUTH_DEVICE_LOGIN_PATH = "/oauth2/device/login";
/** The OIDC redirect URI; the cloud approves the code here. */
export const OAUTH_DEVICE_CALLBACK_PATH = "/oauth2/device/callback";
/** Client ID metadata document, used as the Anomaly client id. */
export const OAUTH_CLIENT_METADATA_PATH = "/oauth2/client.json";
/** The account an access token belongs to. */
export const OAUTH_ACCOUNT_PATH = "/api/account";

export const AGENT_CLIENT_ID = "ballast-agent";
export const CLI_CLIENT_ID = "ballast-cli";

export const MACHINE_SCOPE = "machine";
export const SHARES_SCOPE = "shares:write";
export const OFFLINE_SCOPE = "offline_access";

export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const REFRESH_GRANT_TYPE = "refresh_token";

export const DEVICE_CODE_TTL_SECONDS = 600;
export const DEVICE_POLL_INTERVAL_SECONDS = 2;
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Scopes each first-party client may ask for. */
export const CLIENT_SCOPES: Readonly<Record<string, ReadonlyArray<string>>> = {
  // The agent is this machine's one sign-in: it holds the machine credential and
  // can publish shares to the same server (decision 0018).
  [AGENT_CLIENT_ID]: [MACHINE_SCOPE, SHARES_SCOPE, OFFLINE_SCOPE],
  // Standalone tooling and share servers other than this one.
  [CLI_CLIENT_ID]: [SHARES_SCOPE, OFFLINE_SCOPE],
};

export const DeviceAuthorizationRequest = Schema.Struct({
  client_id: Schema.String,
  scope: Schema.optionalKey(Schema.String),
  machine_name: Schema.optionalKey(Schema.String),
  platform: Schema.optionalKey(Schema.String),
  /** Stable per-install value so a second sign-in reuses the machine row. */
  machine_key: Schema.optionalKey(Schema.String),
});
export type DeviceAuthorizationRequest = typeof DeviceAuthorizationRequest.Type;

export const DeviceAuthorizationResponse = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  verification_uri_complete: Schema.String,
  expires_in: Schema.Number,
  interval: Schema.Number,
});
export type DeviceAuthorizationResponse = typeof DeviceAuthorizationResponse.Type;

export const OAuthTokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  token_type: Schema.Literal("Bearer"),
  expires_in: Schema.Number,
  scope: Schema.String,
  /** Ballast extension: the machine this token belongs to, when it has one. */
  machine_id: Schema.optionalKey(Schema.String),
});
export type OAuthTokenResponse = typeof OAuthTokenResponse.Type;

export const AccountResponse = Schema.Struct({
  id: Schema.String,
  login: Schema.String,
  displayName: Schema.String,
});
export type AccountResponse = typeof AccountResponse.Type;

export const OAuthErrorResponse = Schema.Struct({
  error: Schema.String,
  error_description: Schema.optionalKey(Schema.String),
});
export type OAuthErrorResponse = typeof OAuthErrorResponse.Type;

/** RFC 8628 error values that mean "keep polling". */
export const isPendingDeviceError = (error: string): boolean =>
  error === "authorization_pending" || error === "slow_down";

export const formBody = (values: Readonly<Record<string, string>>): string =>
  new URLSearchParams(values).toString();
