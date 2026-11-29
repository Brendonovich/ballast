import { Schema } from "effect";

export const CloudState = Schema.Literals(["unlinked", "linking", "linked", "error"]);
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

export const CloudStatus = Schema.Struct({
  state: CloudState,
  cloudUrl: Schema.optionalKey(Schema.String),
  account: Schema.optionalKey(CloudAccount),
  machine: Schema.optionalKey(CloudMachine),
  relay: Schema.optionalKey(CloudRelay),
  pairedAt: Schema.optionalKey(Schema.Number),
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

export const BeginCloudPairingRequest = Schema.Struct({
  machineName: Schema.String,
});
export type BeginCloudPairingRequest = typeof BeginCloudPairingRequest.Type;

/**
 * The result of asking the cloud to pair this machine. The UI opens `url` in
 * the browser, where the user signs in with Anomaly; the service receives the
 * one-time code on its loopback callback and finishes the pairing itself.
 */
export const CloudPairingSession = Schema.Struct({
  url: Schema.String,
  expiresAt: Schema.Number,
  instructions: Schema.String,
});
export type CloudPairingSession = typeof CloudPairingSession.Type;

export const cloudUnlinked = (): CloudStatus => ({ state: "unlinked" });
