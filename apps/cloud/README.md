# @ballast/cloud

Cloudflare Worker + D1 + one Relay Durable Object per stream (a Twitch connection or a
generic hook) for Ballast's Twitch gateway. See
`docs/decisions/0002-twitch-auth-and-cloud-gateway.md` and
`docs/decisions/0019-relay-streams.md` for the design.

## Routes

| Method + path | Purpose |
| --- | --- |
| `GET /health` | Liveness |
| `POST /api/twitch/authorize` | Machine-authenticated: start Twitch OAuth bound to the account |
| `GET /oauth/twitch/callback` | Attach the Twitch connection to the account that started the flow |
| `POST /webhooks/twitch/eventsub/:connectionId` | Twitch EventSub ingress |
| `GET /.well-known/oauth-authorization-server` | OAuth authorization-server metadata (decision 0017) |
| `POST /oauth2/device_authorization` | Start a device sign-in (RFC 8628) |
| `POST /oauth2/token` | `device_code` and `refresh_token` grants |
| `POST /oauth2/revoke` | Revoke a token family (sign-out) |
| `GET /oauth2/device` · `/oauth2/device/login` · `/oauth2/device/callback` | Verification page, Anomaly sign-in and approval |
| `GET /oauth2/client.json` | Client ID metadata document for Anomaly |
| `GET /api/account` | The account an access token belongs to |
| `GET /api/connections` | Connections for the machine's user |
| `POST /api/tokens/twitch` | Short-lived Twitch access token |
| `POST /api/twitch/helix` | Scope-checked Helix proxy |
| `POST /api/twitch/subscriptions/reconcile` | Apply EventSub subscriptions |
| `POST /api/hooks/register` | Upsert the account's generic cloud hooks |
| `POST /api/hooks/unregister` | Remove the given hook ids of the account |
| `GET /api/hooks` | List the account's hooks without secrets |
| `/hooks/:hookId` | Public generic webhook ingress, any method |
| `GET /relay/twitch/:connectionId?after=` | Authenticated WebSocket for a Twitch connection stream |
| `GET /relay/hooks/:hookId?after=` | Authenticated WebSocket for a hook stream |
| `POST /api/shares` | Share a project: create its repo and share code |
| `GET /api/shares/:id` | Share info and code (owner) |
| `POST /api/shares/:id/deploy-token` | Short-lived git write token + remote (owner) |
| `POST /api/shares/:id/deploys` | Record a pushed commit as the current deploy (subscribers poll) |
| `GET /api/shares/code/:code` | Share info by share code; no sign-in (subscribers) |
| `GET /api/shares/code/:code/diff?from=&to=` | Changed files between two deploys by commit SHA (no `from` = full snapshot); no sign-in |
| `GET /s/:code` | Share link page for browsers |

Publishing `/api/shares/*` routes need an access token with `shares:write` — normally
the machine's one cloud sign-in (decision 0018), or a `ballast-cli` token for another share
server; the share code is the only credential for `/api/shares/code/*` (rate-limited per client
IP); every other `/api/*` route uses a machine access token with `machine`.

`POST /api/twitch/authorize` takes `{ scopes }` and returns the Twitch URL. When `scopes` is empty it requests the cloud's default scopes. The cloud
has no project-consent-driven incremental authorization yet, so that default is currently a
dev stopgap covering chat-scenes: `user:read:chat`, `user:write:chat`, the bot grants and
redemptions. See `defaultScopes` in `src/config.ts`.

## Configuration

Copy `.env.example` to `.env` and fill in a Twitch app, a 32-byte
`BALLAST_TOKEN_KEY` (`openssl rand -base64 32`) and a random `BALLAST_TOKEN_PEPPER`.
Never commit `.env`. `BALLAST_TOKEN_PEPPER` has **no default**: the Worker
fails to start without it, so a deployment cannot silently use a public development pepper.

Alchemy reads `.env` itself; variables set in the shell take precedence.

## Commands

```sh
pnpm typecheck
pnpm test
pnpm dev        # alchemy dev, remote: stage dev-brendonovich, real D1 + DO + Worker
pnpm deploy:dev # alchemy dev, remote, one-shot (ALCHEMY_DEV_ONCE): the CI deployment path
pnpm dev:local  # alchemy dev, fully local: local state + workerd, no Cloudflare account
pnpm demo       # test Twitch provider + signed EventSub + relay WebSocket, against dev:local
pnpm deploy     # alchemy deploy (the only command that contacts Cloudflare)
```

Alchemy requires Node 22.22.3+ or 24.11.1+. Use `fnm`/nvm if the system Node is older.

## Remote dev (default)

`pnpm dev` is `alchemy dev --stage dev-$USER` (override with `BALLAST_CLOUD_STAGE`) with
`BALLAST_CLOUD_REMOTE_DEV=1`, which wraps the stack in `Alchemy.remote()` and uses the
Cloudflare state store: `alchemy dev` creates/adopts real Cloudflare resources (the Worker, its
D1 and the Relay Durable Object namespace) while still watching files and reapplying on change.

The Worker reads the URL it is served at with `Cloudflare.Worker.URL` (its `workers.dev` URL,
a custom domain, or the local dev server), so OAuth `redirect_uri`, EventSub callbacks,
`/hooks/...` and the share sign-in callback all use it; nothing is configured. Secrets still
come from the gitignored `.env`. The `dev-*` stage guard in `alchemy.run.ts`
keeps remote dev away from production.

`.github/workflows/cloud.yml` deploys from `dev` on every push. It runs `pnpm deploy:dev`,
which is the remote-dev stack applied once against the same `alchemy-state-store-ballast` state
store, so it updates the existing stage and exits instead of watching. CI sets
`BALLAST_CLOUD_STAGE` (default `dev-brendonovich`) and `BALLAST_CLOUD_ORIGIN`; desktop and CLI
builds bake that URL in as their default cloud. See `docs/releasing.md` for the environment
variables and secrets.

## Local development without Cloudflare

`pnpm dev:local` (and the e2e harness, which invokes `alchemy dev --stage e2e_…` directly)
keeps the original local mode: `Alchemy.localState()` (files under `.alchemy/state`), the
Cloudflare providers' local variants, the Worker and Relay Durable Object under `workerd`,
and D1 migrations applied to a local SQLite simulator. No credentials, account or network
access to Cloudflare is involved. The e2e suite uses this mode and must keep working without
`CLOUDFLARE_*` credentials.

`wrangler dev` is no longer used; `wrangler.toml` was removed so bindings cannot drift from
`alchemy.run.ts`. The local demo exercises the real Worker + D1 + DO code path:

```sh
# terminal 1
pnpm dev:local
# terminal 2
pnpm demo
```

The demo starts a test Twitch provider on `:4010`, runs OAuth → pairing → reconcile, sends a
signed EventSub notification while the agent is offline (buffered by the relay), then connects
a WebSocket and sends a live notification. Override the cloud URL with `BALLAST_CLOUD_URL` when
the dev server is on another port, and `BALLAST_DEV_PORT` to move it.

## Project sharing (decisions 0013, 0014)

The cloud is the front door for `/api/shares/*`: publishing uses the machine's one cloud
sign-in with Anomaly (0018) and only a share's owner may deploy it; subscribers never sign in,
the share code (or its `/s/<code>` link) is their read capability. Sign-ins, new shares and
share-code reads are rate-limited.
Subscribers poll for deploys; nothing is pushed over the relay. Storage lives in the shares API,
`packages/shares-api` (`@ballast/shares-api`): its own D1 database, a Cloudflare Artifacts namespace (one git
repo per share) and a Worker the cloud calls over a service binding
(`Cloudflare.Workers.bindWorker(SharesApi)`). `alchemy.run.ts` includes those resources,
so `pnpm deploy` deploys both Workers.

`BALLAST_SHARES` selects the shares API's storage: `artifacts` (default, the Worker binding),
`off`, or an `http(s)` URL of the local simulator bridge. Alchemy's local workerd only offers
Artifacts as a remote binding, so `pnpm dev:local` defaults to `off`. To develop sharing
locally (Git >= 2.32 on PATH, no Cloudflare account):

```sh
pnpm shares:bridge                                   # terminal 1: wrangler's Artifacts simulator
BALLAST_SHARES=http://127.0.0.1:8799 pnpm dev:local  # terminal 2
```

### Sign in with Anomaly

The cloud is a confidential OpenID Connect client of `ANOMALY_ISSUER` (default
`https://account.anoma.ly`; use `https://account.dev.anoma.ly` for dev stages). It sends the
authorization request to `/par` with an ES256 `private_key_jwt` assertion, uses PKCE S256,
binds the code to a per-sign-in DPoP key, requests `openid profile` plus an essential
`preferred_username`, validates the ID token and stores the user as `(iss, sub)`
(`share_users`, migration `0005`).

```sh
node scripts/anomaly-client.mjs https://<public origin> ballast
```

prints the `ANOMALY_CLIENT_ID` / `ANOMALY_CLIENT_KEY` secrets and the first-party
`ACCOUNT_CLIENTS` entry (public key only) to add to the stage in anomalyco/account. Without a
registration, a public https deployment can leave `ANOMALY_CLIENT_ID` unset: the client id is
then its own metadata document, `<origin>/oauth2/client.json`. Without
`ANOMALY_CLIENT_KEY`, sign-in answers 503. A plain-http loopback issuer is allowed for local
development.

## Abuse and auth hardening

| Control | Limit | Scope |
| --- | --- | --- |
| Device authorizations | 20 / 15 min | client IP (`CF-Connecting-IP`, else first `X-Forwarded-For`) |
| Pairing / share sign-ins | 30 / 15 min | client IP, per purpose |

Counters live in D1 (`rate_limits`) as fixed windows, so they survive Worker restarts and are
shared by isolates. A rejected attempt returns HTTP 429 with the shared `rate_limited` error tag
and `details: { limit, windowMs }`.

Token refreshes take a per-account lease in D1 (`refresh_lock` + `refresh_lock_until`, 30 s).
A request that loses the race waits up to 2 s for the winner, then returns a retryable
`upstream_error` instead of refreshing the same rotating refresh token twice. A stale lease
holder can never commit: `updateAccountSecrets` only applies while it still owns the lock.

Reconcile accepts an optional opaque `owner` id (project/script). Provider subscriptions are
shared: the cloud subscribes to the union of all owners and deletes one only when no owner still
wants it. Freshness merges conservatively: `drop` if any owner asks for drop, shortest
`maxAgeMs`. Existing clients that omit `owner` reconcile as `"default"`.

Twitch condition fields are validated against the module registry. `self` fields (`user_id`,
`moderator_user_id`, broadcaster fields on single-account topics) must be the connection's own
Twitch user; `target` fields (`broadcaster_user_id` for chat/follows) may be another linked
account or any channel where Twitch allows the token to read/moderate.

Generic webhooks (`/hooks/:hookId`) are bearer-capability URLs owned by one account.
`/api/hooks/register` upserts the supplied hooks and leaves absent ones alone; a `hookId`
owned by another account answers `409`. The secret is sealed in D1 and never returned. Edge
verification supports a shared secret or HMAC-SHA256 (hex/base64, optional prefix, optional
timestamp header and tolerance). Accepted requests are appended to that hook's stream DO as
`webhook_delivery` entries and get the hook's stored static response immediately. Limits:
64 KiB body, 32 hooks/account, 32 response headers, 4 KiB response body, 60/min per hook,
600/min per account, 120/min per IP, 30 registrations/min per account.

EventSub revocations with `status: "notification_failures_exceeded"` are recoverable: the
gateway deletes the dead provider subscription and creates it again with the stored condition
and webhook secret. `authorization_revoked` / `user_removed` set `twitch_accounts.needs_reauth`
(also surfaced on `GET /api/connections`), mark the subscription revoked with its reason, and
send the relay's `subscription_revoked` frame. Every other reason marks the subscription revoked
and notifies the connection's relay stream; the next reconcile decides whether to retry.

## Twitch protocol code

Webhook HMAC verification and message schemas, the subscription registry (types, conditions,
scopes), Helix request definitions/executor and OAuth exchange/refresh/validate come from
`@ballast/module-twitch` (`packages/integrations/twitch`). `apps/cloud` keeps only the gateway
glue: the raw Helix passthrough the agent proxy needs, the `client_credentials` app token (not
yet in the module), D1 storage, rate limits and relay routing.

## Layout

- `alchemy.run.ts` — stack and resources; local state in dev. No Worker `main` path: the
  Worker is an Effect program built by `src/worker.ts`.
- `src/cloud-worker.ts` — the Worker class (declares the Relay Durable Object).
- `src/worker.ts` — Effect Worker init (yields D1, Relay and Config bindings) and fetch handler.
- `src/resources.ts` — the shared D1 database resource.
- `src/relay/relay-do.ts` — per-stream Effect Durable Object class and `RelayLive` implementation.
- `src/app.ts` — Effect HTTP app (accounts, OAuth, pairing, tokens, Helix, EventSub, reconcile).
- `src/d1-store.ts` — D1 implementation of `CloudStore`.
- `src/secrets.ts` — AES-GCM token vault, machine-token hashing, random codes.
- `src/relay/` — per-stream log state, stream DO, path helpers, and the gateway used by the app.
- `migrations/` — accounts and linked identities, machines, pairing/sign-in handoffs, OAuth
  states, subscriptions, webhook dedupe, rate limits and the token-refresh lease.
