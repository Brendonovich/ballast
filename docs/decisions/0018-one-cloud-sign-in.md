# 0018 — One cloud sign-in covers the machine and shares

*Status: accepted and implemented (2026-11-29) · amends 0014 and 0017*

## Context

Decision 0017 made the cloud an OAuth authorization server and gave it two
first-party clients: `ballast-agent` for a machine (`machine`) and
`ballast-cli` for publishing (`shares:write`). Both run the same device grant
against the same cloud, federate the same Anomaly account and create or reuse
the same account row. Pairing a machine and then sharing a project therefore
asks the person for two codes and two browser approvals, and stores two
rotating refresh families for one account.

Nothing about publishing needs a different principal from the machine's owner.
The split came from the old pairing/share handoffs (0014, 0015), not from an
authorization requirement.

## Decision

- **The agent is the machine's one sign-in.** `ballast-agent` may request
  `shares:write`; `ballast cloud login` asks for
  `machine shares:write offline_access`.
- **A cloud-backed share server uses the cloud session.** When a share server's
  normalized URL is this machine's cloud, `ShareServers` reports the cloud
  account, sends the cloud access token on `/api/shares/*`, and forces one
  cloud refresh on a 401. It stores no share session and starts no second
  device flow.
- **Other share servers keep their own session.** A custom server (another
  deployment of the cloud or anything speaking the same paths) is a different
  authorization server, so 0014's per-server session, `ballast-cli` device
  grant and `share-servers.json` entry stay.
- **One sign-out.** Signing out of the cloud ends publishing to it; the
  Sharing section shows the cloud row as using the cloud sign-in and leaves
  sign-out to the Cloud section.
- **Existing sessions re-sign-in once.** An agent token issued before this
  change has no `shares:write`; the Sharing section treats it as signed out
  for publishing until the person completes the cloud sign-in again.

## Consequences

- A hosted-cloud user enters one code and approves once, then has Twitch,
  webhooks, the relay and sharing. `ballast shares login` against the cloud
  delegates to that same sign-in and prints its code.
- The grant is broader: every machine access token can create, read and deploy
  its account's shares. That is acceptable for a first-party desktop agent and
  matches the fact that the same process already holds the machine credential.
- Scopes are still enforced: a `ballast-cli` token cannot act as a machine,
  and a token without `shares:write` (including pre-0018 machine sessions)
  cannot publish.
- Signing out of sharing on the hosted cloud signs the machine out. There is no
  way to keep the machine signed in and drop only `shares:write`; the whole
  token family is revoked.
- Custom share servers are unchanged and still need their own sign-in.

## Verification

`apps/cloud/test/app.test.ts` drives the real device grant with
`ballast-agent` and `machine shares:write offline_access`, then creates a
share with that access token. `apps/cli/test/share-servers.test.ts` pins that
the cloud share server reports signed in exactly when the cloud token grants
`shares:write`, and that its share sign-in delegates to `cloud.beginLogin`
instead of starting a second device flow. `pnpm typecheck` and `pnpm test`
cover the rest.
