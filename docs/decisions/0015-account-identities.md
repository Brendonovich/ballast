# 0015 — One account root: Anomaly pairs machines, Twitch is a linked connection

*Status: accepted and implemented · amends 0002, 0013 and 0014 · the machine
pairing handoff is superseded by 0017*

## Context

Decisions 0013 and 0014 left the cloud with two unrelated identity systems in
one D1 database:

- `users` (a Twitch user id) owned machines, Twitch connections, EventSub
  routing and webhook hooks. A pairing code could only be minted by the Twitch
  OAuth callback.
- `share_users` (an OpenID Connect subject, "Sign in with Anomaly") owned
  shares. It had no relation to `users`, so a person who published a share and
  paired a machine was two different principals.

That split was historical, not intentional: pairing predates Sign in with
Anomaly, and 0014 only moved the sharing half. It also made generic cloud
webhooks require a Twitch login even though they have nothing to do with
Twitch.

## Decision

There is one **account** root. Every principal is an account:

- The existing `users` table becomes the account table (id, username, name,
  email, timestamps). Its name is kept so existing foreign keys stay valid;
  its Twitch-specific columns are renamed. Ids of existing share users are
  preserved, so existing shares keep their owner.
- `account_identities(account_id, issuer, subject)` links sign-in identities
  to an account. Anomaly is the primary issuer; a Twitch identity is recorded
  so account lookups and conflict detection are uniform.
- `machines.account_id`, `twitch_accounts.account_id` and
  `account_sessions.account_id` reference the account.

Anomaly sign-in is the **only** way to create an account. Twitch OAuth never
creates one: it attaches a Twitch connection to the account that started the
flow, which the cloud knows because `POST /api/twitch/authorize` is
machine-authenticated and binds the OAuth state to `machine.account_id`.
Twitch sign-in is therefore an account-linking step, not a login.

### Pairing uses the 0014 handoff

`ballast pair` no longer retypes a code printed after a Twitch login. The
agent opens `GET /api/pairing/login` with a loopback `redirect_uri`, a
`state` and an S256 `code_challenge`, exactly like share sign-in. The cloud
runs the OIDC code flow, creates or reuses the account for the issuer's
subject, and redirects to the agent with a two-minute single-use code. The
agent posts `{ code, codeVerifier, machineName }` to
`POST /api/pairing/claim` and receives `{ machineId, machineToken, account }`.

Share sign-in and machine pairing share one browser handoff
(`/api/shares/auth/login`, `/api/shares/auth/callback`) and one set of
`auth_sign_ins`/`auth_codes` rows; the row's `purpose` decides whether the
code becomes a session or a machine. The OIDC client registration and callback
URI stay as decision 0014 fixed them.

### Consequences

- A paired machine and the same person's shares belong to one account, on the
  cloud that issued both. Other share servers remain independent per decision
  0014: their sessions live in `share-servers.json`, not in this account.
- Webhooks, the relay and Twitch mode keep keying off the machine token. They
  no longer imply that the account ever signed in to Twitch.
- A Twitch account may be connected to exactly one Ballast account
  (`twitch_accounts.twitch_user_id` is globally unique); a second attempt is a
  conflict rather than a silent token copy.
- Existing pre-0015 data migrates: `users` becomes `accounts`, share users
  merge in with their ids, share sessions become account sessions, and the old
  pairing codes are dropped. There was no production data, so no account
  linking flow is provided for legacy Twitch-only accounts; they can connect
  Twitch again from Settings after pairing.
- The agent protocol renames the pairing result from `user` to `account`
  (`{ id, login, displayName }`) and drops `PairCloud`'s manual code path.
