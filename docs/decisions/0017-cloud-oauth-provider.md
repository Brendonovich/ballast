# 0017 — The cloud is an OAuth authorization server; machines sign in with the device grant

*Status: accepted and implemented · supersedes the pairing half of 0015 and
the machine-token half of 0002, and replaces the share sign-in handoff of
0014 · 2026-11-29 · amended by 0018: the agent's one sign-in also grants
`shares:write`, and the hosted cloud's share server reuses it*

## Context

Decision 0015 made Anomaly sign-in the only account root and moved machine
pairing onto the share sign-in handoff: the agent opens
`GET /api/pairing/login` with a loopback `redirect_uri`, a `state` and an
S256 challenge, the cloud runs the OIDC code flow, then redirects the browser
to `http://127.0.0.1:<port>/pair-auth/callback` with a two-minute code. The
agent redeems the code at `POST /api/pairing/claim` and stores a permanent
`machineToken`.

Three problems follow from that:

1. **The credential is permanent.** `machineToken` never expires, cannot be
   rotated, and is only revocable by deleting the machine row. Every API call,
   webhook registration and relay connection replays the same secret.
2. **The callback must be loopback.** RFC 8252 loopback is correct for a native
   app, but it assumes the browser and the agent are the same host. A service
   reached over Tailscale, SSH or a remote desktop cannot complete sign-in at
   all, and the cloud rejects any non-loopback `redirect_uri` by design.
3. **It is a bespoke protocol.** `state`, PKCE, sealed in-flight rows, the
   claim endpoint and the callback route exist only for pairing, then again in
   a slightly different form for share sign-in.

The cloud is already the only service that holds the Twitch app secret, the
webhook secrets and the relay. It is therefore already the resource server for
everything a machine does. It is the natural place to be the authorization
server too.

## Decision

The cloud **is an OAuth 2.0 authorization server for its own APIs**. A machine
does not pair; it **signs in** with the OAuth 2.0 Device Authorization Grant
(RFC 8628) and receives an **access token and a refresh token**. Anomaly stays
the human identity provider; the cloud federates it, exactly as decision 0014
already does for shares.

- **Clients** are first-party and statically known: `ballast-agent` (public,
  device grant + refresh) and later `ballast-web` (public, authorization code
  + PKCE). No dynamic client registration.
- **One machine belongs to one account.** Device approval creates (or reuses)
  the `machines` row and binds it to the approving account.
- **Access tokens are opaque**, 15 minutes, hashed at rest, scoped. They
  authenticate the existing cloud APIs and the relay. Opaque keeps revocation
  immediate and avoids key management; the Worker already does one D1 lookup
  per machine request.
- **Refresh tokens rotate** on every use, are hashed at rest, expire after 90
  idle days, and reuse revokes the whole family.
- **The human never handles a Ballast token.** They type an 8-character code
  (or open a link) on any browser, sign in with Anomaly once, and approve the
  machine.

## Design

### Endpoints

| Route | Purpose |
| --- | --- |
| `GET /.well-known/oauth-authorization-server` | AS metadata (RFC 8414): endpoints, grants, scopes |
| `POST /oauth2/device_authorization` | Start a device sign-in |
| `POST /oauth2/token` | `device_code` and `refresh_token` grants |
| `POST /oauth2/revoke` | RFC 7009 revocation |
| `GET /oauth2/device` | Verification page: enter code, Anomaly sign-in, approve |
| `GET /oauth2/device/callback` | OIDC return; approves the pending code |
| `GET /api/account` | The account an access token belongs to |

`/oauth2/*` is deliberately not `/oauth/*`, which already belongs to the
Twitch OAuth callback.

### Device sign-in

1. The agent posts `client_id=ballast-agent`, `scope=machine offline_access`,
   `machine_name`, `platform` and a locally generated, stable `machine_key`
   (128-bit, not a secret) to `/oauth2/device_authorization`.
2. The cloud returns `device_code`, `user_code`, `verification_uri`
   (`https://<cloud>/oauth2/device`), `verification_uri_complete`,
   `expires_in=600` and `interval=2`.
3. The agent shows the code and link in the web UI, `ballast cloud login` and
   `ballast status`, and polls `/oauth2/token` with
   `grant_type=urn:ietf:params:oauth:grant-type:device_code` at `interval`.
   It answers `authorization_pending`, then `slow_down`, then tokens.
4. The user opens the link (on any machine), signs in with Anomaly if needed,
   sees the machine name and approves. The cloud records
   `account_id`/`machine_id` on the device row and shows "You can close this".
5. The poll receives
   `{ access_token, refresh_token, token_type: "Bearer", expires_in, scope }`.

No loopback listener, no PKCE verifier on the agent, no claim endpoint, no
callback route. The same flow works on a headless box, over SSH, or through
Tailscale, because the browser only ever talks to the cloud.

### Tokens

- `access_token`: opaque, 32 random bytes, hashed with the existing token
  pepper, TTL 15 minutes, scopes, bound to `(client_id, account_id, machine_id)`.
- `refresh_token`: opaque, 32 random bytes, hashed, 90-day idle expiry, one
  family per sign-in. Rotation returns a new refresh token; presenting a
  rotated token revokes the family and answers `invalid_grant`.
- The agent refreshes at `expires_in - 60s`; the first 401 from any cloud call
  forces one refresh and retries the call once. Unrecoverable refresh failure
  moves the status to `error` and closes the relay.
- `POST /oauth2/revoke` (sign-out) revokes the family and its access tokens.
  The relay rejects the machine id if no unexpired access token exists.

The relay handshake keeps its current shape: `Authorization: Bearer <access>`
on `/relay/<machineId>`, validated by the Worker, which already checks that
the token's machine matches the path. Token expiry does not tear down an open
socket; the agent reconnects with a fresh token after a refresh.

> **Amended by 0019.** The relay route is now per stream
> (`/relay/twitch/<connectionId>` or `/relay/hooks/<hookId>`, with
> `?after=<seq>`); the token still authenticates by account and `machine` scope.

### Storage (`0007_oauth.sql`)

```sql
-- the machine row loses its permanent secret
ALTER TABLE machines ADD COLUMN machine_key TEXT;
CREATE UNIQUE INDEX machines_account_key ON machines(account_id, machine_key);

CREATE TABLE oauth_device_authorizations (
  device_code_hash TEXT PRIMARY KEY,
  user_code_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  machine_name TEXT NOT NULL,
  platform TEXT,
  machine_key TEXT NOT NULL,
  scopes TEXT NOT NULL,
  status TEXT NOT NULL,            -- pending | approved | consumed | denied
  account_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  machine_id TEXT REFERENCES machines(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  approved_at INTEGER
);

CREATE TABLE oauth_tokens (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- access | refresh
  token_hash TEXT NOT NULL UNIQUE,
  family_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  machine_id TEXT REFERENCES machines(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE INDEX oauth_tokens_family ON oauth_tokens(family_id);
CREATE INDEX oauth_tokens_account ON oauth_tokens(account_id);
```

`machines.token_hash` and the `/api/pairing/*` module are removed. The
current dev database must be recreated rather than migrated: its applied
`0006` renamed `users` to `accounts` while the committed file keeps `users`,
so the history no longer matches.

### Agent (`apps/cli/src/service/cloud-link.ts`)

`CloudLink` stops keeping a pairing `pending` map and a callback base:

- `beginLogin(machineName)` → device authorization, then a poll fiber.
- `session`: `{ url, account, machine, accessToken, refreshToken,
  accessExpiresAt, refreshExpiresAt, scopes, signedInAt }` in
  `<dataDir>/cloud.json` (0600), replacing `CloudPairing`.
- `api` and `relay` take a token provider that reads the current access token,
  so refresh does not rebuild their clients.
- `signOut()` revokes, closes the relay and deletes `cloud.json`.
- The refresh fiber is a plain `Effect.forkIn(scope)`; there is no attempt to
  survive a restart mid-refresh, because the refresh token is on disk.

RPC and UI renames (breaking is fine under the repo rules):

| Before | After |
| --- | --- |
| `BeginCloudPairing` | `BeginCloudLogin` |
| `UnpairCloud` | `SignOutCloud` |
| `CloudPairingSession` | `CloudLoginSession { userCode, verificationUri, verificationUriComplete?, expiresAt, interval }` |
| `CloudStatus.pairedAt` | `signedInAt`, plus `token: { expiresAt, scopes }` |
| states `unlinked/linking/linked` | `signed-out/signing-in/signed-in` |

`apps/web/src/screens/SettingsScreen.tsx` shows the code and link with a copy
button (works when the UI itself is remote), then the account, machine, relay
and token expiry. `ballast cloud login|status|logout` replaces
`ballast pair`.

### Share sign-in

Sharing uses the same server. Originally it ran a second device grant with a
second first-party client, `ballast-cli` (scope `shares:write`); decision
0018 folds the hosted cloud into the agent's one sign-in by letting
`ballast-agent` request `shares:write` too. A share server that is not this
machine's cloud still uses the `ballast-cli` device grant, because it is a
different authorization server. That retires `blst_s_…` sessions,
`/api/shares/auth/*`, the `share_sign_ins` / `share_auth_codes` tables, and
the agent's `/share-auth/callback`. `GET /api/account` tells either client
which account its token belongs to.

## Consequences

- **Remote and headless sign-in works.** That is the immediate bug this fixes.
- **Credentials are short-lived and revocable.** A leaked access token dies in
  15 minutes; a leaked refresh token is one family, revocable and detected on
  reuse.
- **Less code, not more.** Pairing loses the loopback callback, PKCE state,
  claim endpoint and sealed pending rows. The new code is a standard grant
  implementation the tests can drive directly.
- **Opaque tokens cost one D1 lookup.** Already the case for `machineToken`;
  no change in latency class, and no key rotation or JWKS.
- **Device flow is not one click.** The user reads/copies an 8-character code
  or opens a link. In exchange it works from any browser, which the loopback
  handoff cannot.
- **The cloud is now an authorization server.** Third-party tooling (MCP, CI)
  can later be given scoped tokens without inventing another credential, but
  only after client registration and consent exist. Until then the client list
  stays static and first-party.
- **The relay's token is an access token.** Anywhere that assumed a stable
  machine secret (tests, e2e fixtures, `cloud.json` shape) must move to the
  login shape. `BALLAST_CLOUD_URL` and `--cloud` keep working.

## Verification

Unit invariants:

- A device code is single-use, expires after 10 minutes, and only the client
  that requested it can redeem it.
- An access token stops authenticating at `expires_at` and after revocation.
- Refreshing rotates the refresh token; reusing the old one revokes the family.
- The relay refuses an access token whose machine id differs from the path.

End to end (agent + cloud, real HTTP): device authorization, approval through
the test issuer, token grant, a Twitch call and a relay connection with the
access token, refresh mid-run without dropping the relay after reconnect, then
`ballast cloud logout` makes the same access token fail.
