# Ballast OAuth relay

A small stateless OAuth relay for Cloudflare Workers, written in Blood with
[Artery](https://github.com/matthewp/artery). It lets local Ballast processes
authenticate with OAuth services such as Twitch without shipping the provider's
client secret to every machine.

The Worker holds provider client ids/secrets (from Worker secrets read through
`artery.Vars`) and a single registered HTTPS callback URL per provider. A
provider id is the normalized OAuth domain/subpath (for example `twitch.tv`
or `twitch.tv/bot`; the latter is URL-encoded as `twitch.tv%2Fbot` in relay
paths). The local process starts a loopback HTTP server, opens the browser at
the relay's `/oauth/<provider>/authorize` endpoint, and receives the result
back at its localhost callback. The relay exchanges the authorization code server-side
through `artery.Fetch`, then delivers the tokens to the localhost callback in
an auto-submitted form POST (never in a URL or browser history) and keeps
nothing:

- No database, KV, R2, D1 or Durable Objects: the Worker is stateless.
- Authorization state is an HMAC-SHA256-signed value carried by the provider's
  `state` parameter; it binds the loopback redirect URI and the caller's own
  OAuth state. The local runtime also times out waiting after five minutes.
- Tokens exist only in memory while a request is handled.
- `POST /oauth/<provider>/refresh` exchanges a refresh token using the
  provider secret and returns the new token pair without storing either.

## Endpoints

- `GET /oauth/:provider/authorize?redirect_uri=http://127.0.0.1:<port>/callback&state=<local-state>&scope=<scopes>&force_verify=true`
  validates that `redirect_uri` is an explicit loopback HTTP URL, then redirects
  to the provider's authorization endpoint. When `force_verify=true`, it also
  forwards Twitch's `force_verify=true` parameter so the account chooser and
  consent screen always appear.
- `GET /oauth/:provider/callback` verifies the signed state, exchanges the code
  for tokens with the provider, and auto-POSTs the result to the loopback
  callback.
- `POST /oauth/:provider/refresh` accepts JSON or form `{ refresh_token }` and
  returns `{ access_token, refresh_token?, expires_in, scope, token_type? }`.
- `GET /health` lists configured providers.

## Build and test

The app lives in `app/oauth.blood` (routes, layer and helpers) with tests in
`app/oauth_tests.blood`. It needs Blood 0.0.19 (Artery's toolchain), Node 24 and
a wasm-capable Clang with `wasm-ld` for builds; `scripts/oauth-artery.mjs`
finds the pinned `.toolchain/blood-0.0.19` binary and a wasi-sdk Clang under
`~/.local/wasi-sdk-*/` (override with `BLOOD` / `BLOOD_CC`).

```sh
bash scripts/bootstrap-artery.sh
(cd services/oauth && npm install)   # artery-workers, cf, vite, binaryen
pnpm oauth:test                      # native Artery tests, every binding in memory
pnpm oauth:build                     # build/app.wasm + build/worker.js (wasm-opt)
pnpm oauth:dev                       # cf dev at http://localhost:5173
pnpm oauth:deploy                    # build, then cf deploy
```

`services/oauth/cloudflare.config.ts` names the Worker `ballast-oauth` and
declares the secret bindings `OAUTH_STATE_SECRET`, `TWITCH_CLIENT_ID` and
`TWITCH_CLIENT_SECRET`, plus optional text vars `PUBLIC_ORIGIN`,
`TWITCH_AUTHORIZATION_URL` and `TWITCH_TOKEN_URL`. Register
`https://<relay-host>/oauth/twitch.tv/callback` as the redirect URL in the
Twitch developer console (subpath provider ids use their own URL-encoded
callback path). Sign in with `npx cf auth login` and set the Worker secrets
with `cf` before deploying.

Ballast's local runtime defaults to
`https://ballast-oauth.brendonovich.workers.dev`; override it per account with
`auth.serviceUrl` or globally with `BALLAST_OAUTH_URL`.