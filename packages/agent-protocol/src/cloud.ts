import { Schema } from "effect";

export const CloudState = Schema.Literals(["signed-out", "signing-in", "signed-in", "error"]);
export type CloudState = typeof CloudState.Type;

export const CloudAccount = Schema.Struct({
  id: Schema.String,
  login: Schema.String,
  displayName: Schema.String,
  avatarUrl: Schema.optionalKey(Schema.String),
});
export type CloudAccount = typeof CloudAccount.Type;

export const CloudMachine = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  hostname: Schema.optionalKey(Schema.String),
  platform: Schema.optionalKey(Schema.String),
});
export type CloudMachine = typeof CloudMachine.Type;

export const CloudRelay = Schema.Struct({
  connected: Schema.Boolean,
  lastEventAt: Schema.optionalKey(Schema.Number),
  /** Events buffered in the cloud and not yet acknowledged by this machine. */
  pending: Schema.optionalKey(Schema.Number),
  lastError: Schema.optionalKey(Schema.String),
});
export type CloudRelay = typeof CloudRelay.Type;

export const CloudToken = Schema.Struct({
  expiresAt: Schema.Number,
  scopes: Schema.Array(Schema.String),
});
export type CloudToken = typeof CloudToken.Type;

export const CloudStatus = Schema.Struct({
  state: CloudState,
  cloudUrl: Schema.optionalKey(Schema.String),
  account: Schema.optionalKey(CloudAccount),
  machine: Schema.optionalKey(CloudMachine),
  relay: Schema.optionalKey(CloudRelay),
  token: Schema.optionalKey(CloudToken),
  signedInAt: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(Schema.String),
});
export type CloudStatus = typeof CloudStatus.Type;

/** A Twitch account available through this machine's cloud link. */
export const CloudTwitchAccount = Schema.Struct({
  id: Schema.String,
  login: Schema.String,
  displayName: Schema.String,
  avatarUrl: Schema.optionalKey(Schema.String),
  scopes: Schema.Array(Schema.String),
  needsReauth: Schema.Boolean,
});
export type CloudTwitchAccount = typeof CloudTwitchAccount.Type;

export const ListCloudAccountsResponse = Schema.Struct({
  accounts: Schema.Array(CloudTwitchAccount),
});
export type ListCloudAccountsResponse = typeof ListCloudAccountsResponse.Type;

export const BeginCloudLoginRequest = Schema.Struct({
  machineName: Schema.String,
});
export type BeginCloudLoginRequest = typeof BeginCloudLoginRequest.Type;

/**
 * Start the cloud's browser flow to link another Twitch account. Unlike
 * `StartConnectionAuth`, this needs no connection: the account is linked to
 * this machine's Ballast cloud, then any Twitch connection can pick it.
 */
export const BeginCloudTwitchAuthRequest = Schema.Struct({
  scopes: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type BeginCloudTwitchAuthRequest = typeof BeginCloudTwitchAuthRequest.Type;

/**
 * A device sign-in (decision 0017): show the user code, open the verification
 * URL on any browser, and the service polls until the cloud issues tokens.
 */
export const CloudLoginSession = Schema.Struct({
  userCode: Schema.String,
  verificationUri: Schema.String,
  verificationUriComplete: Schema.optionalKey(Schema.String),
  expiresAt: Schema.Number,
  interval: Schema.Number,
});
export type CloudLoginSession = typeof CloudLoginSession.Type;

export const cloudSignedOut = (): CloudStatus => ({ state: "signed-out" });
