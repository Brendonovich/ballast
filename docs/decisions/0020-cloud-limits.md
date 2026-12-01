# 0020 — Cloud limits for a cheap beta

*Status: proposed · 2026-11-30 · Workers Paid pricing checked 2026-11-30*

## Context

The cloud has real users now: accounts, machines, Twitch EventSub, generic hooks,
relay streams and project sharing. It runs on one Worker, one D1 database, one
Durable Object per relay stream, the shares API Worker, its D1 and a Cloudflare
Artifacts namespace.

We want the beta to stay at roughly the Workers Paid minimum ($5/month) for
normal use, with a hard ceiling in the low tens of dollars. This decision proposes
the account-level caps, rate limits and retention that make that true, and calls
out the places where the current code spends money for no product benefit.

It is not a pricing plan. There are no paid tiers yet; every account gets the same
"beta fair use" limits.

## What actually costs money

All numbers are from Cloudflare's public pricing on 2026-11-30. Workers Paid is
required regardless: Cloudflare Artifacts (project sharing) is not available on
the Free plan, and Artifacts billing started on 2026-11-19.

| Product | Included in Workers Paid, per month | Overage |
|---|---:|---|
| Workers | 10M requests · 30M CPU ms | $0.30/M requests · $0.02/M CPU ms |
| D1 | 25B rows read · 50M rows written · 5 GB | $0.001/M reads · $1/M writes · $0.75/GB |
| Durable Objects | 1M requests · 400k GB-s · 5 GB SQL | $0.15/M requests · $12.50/M GB-s · $0.20/GB |
| Artifacts | 10k operations · 1 GB | $0.15/1k ops · $0.50/GB |
| R2 (release service) | 10 GB · 1M class A · 10M class B | storage only; egress is free |

Two billing details dominate the design:

1. **Durable Object duration is the expensive meter.** A relay stream is billed
   only while its object is awake. With the hibernation WebSocket API it sleeps
   after ~10 seconds without traffic, so a stream costs 128 MB × the seconds it is
   actively receiving events. 400k GB-s is only about **868 stream-hours per
   month**, or three to four full-time 8-hour streams. After that, **$12.50 buys about
   2,170 stream-hours**. Duration is therefore roughly **$0.006 per stream-hour**
   beyond the included amount.
2. **Overage is rounded up to the next billable unit.** 1 extra GB-s costs a full
   million GB-s ($12.50); 1 extra Durable Object request costs a full million
   ($0.15). Staying under 400k GB-s matters much more than shaving 10% off
   retention.

D1 storage, Durable Object storage, event retention and Artifacts storage are all
negligible at beta scale. A stream keeping 1,000 events is ~1–2 MB; even 2,500
such streams fit the included 5 GB. Cutting retention to 1 hour would save cents.
**Do not trade inspection/replay quality for storage savings.** The things worth
fixing are write amplification and fan-out per event, and the number of streams
kept awake.

### Rough monthly cost at 100 accounts

Profiles: *light* = 2 h/day, 0.1 events/s; *normal* = 4 h/day, 0.25 events/s;
*heavy* = 8 h/day, 1 event/s. One stream per account. Shares and API traffic are
small enough to ignore at these numbers.

| 100 accounts | Active GB-s | DO requests | Workers requests | Est. total |
|---|---:|---:|---:|---:|
| Light | 2.8M | 2.2M | 2.2M | ~$43 |
| Normal | 5.5M | 10.8M | 10.8M | ~$82 |
| Heavy | 11.1M | 86.4M | 86.4M | ~$183 |

Ten heavy accounts are ~$19/month; 50 normal accounts are ~$43/month. The first
~10 light accounts fit entirely inside the $5 plan. At the target beta size
(tens of accounts, not all streaming eight hours a day) the bill should sit
between $5 and $30.

**Guardrail:** set a Workers spending limit of **$25/month** for the beta and
email alerts at **$10** and **$20**. Raise the limit only after looking at the
usage breakdown. Durable Objects have their own spending limit; set it to the
same ceiling.

## Principles

- **The account is the quota unit.** Decision 0019 made accounts the ownership
  boundary; machines, Twitch connections, hooks and streams all belong to one.
- **IP is for unauthenticated traffic only.** It protects sign-in, device
  approval and public hook/share URLs. It is never the primary limit for a
  signed-in user behind CGNAT.
- **Cap structure, not enthusiasm.** Limits on connections, hooks, streams and
  shares are predictable and cheap. Metered "events per month" quotas need hot
  path counters; avoid them until abuse proves they are needed.
- **Fail closed and explain.** Return `429` with `Retry-After` for rate limits and
  a new `quota_exceeded` error (HTTP 409) for structural caps, with
  `details: { limit, current }`. Never silently drop a request that the user
  believes succeeded.
- **No plans yet.** Document these as beta fair use. Add tiers only when there is
  a cost or product reason.

## Proposed limits

### Identity and authentication

| Control | Key | Limit | Window | Notes |
|---|---|---:|---|---|
| Device authorization | client IP | 20 | 15 min | existing |
| Device verification page / login | client IP | 60 | 15 min | existing |
| Token endpoint | client IP | 900 | 15 min | existing |
| Token endpoint | account | 1,200 | 1 hour | new; refresh + device polling |
| Revoke | client IP | 60 | 15 min | existing |
| Machines per account | account | 5 | — | new; same `machine_key` reuses the row |
| Active token families per account | account | 10 | — | new; revoke the oldest family on a new device grant |

A machine row and its token family should not accumulate on every sign-in. Reuse
the row for the same `machine_key` (already implemented) and revoke that
machine's previous family when it signs in again.

### Twitch connections and event delivery

| Control | Key | Limit | Window | Notes |
|---|---|---:|---|---|
| Twitch connections | account | 5 | — | new; broadcaster + bot + moderator is the normal case |
| Provider subscriptions | connection | cost ≤ 10 | — | existing Twitch budget |
| Subscription rows | connection | 20 | — | new; below the cost budget in practice |
| Owners per subscription | subscription | 20 | — | new; projects/scripts sharing one row |
| Reconcile | account | 30 | 1 min | new; each call may create/delete provider subscriptions |
| Twitch token | account | 120 | 1 min | new |
| Twitch token | account | 5,000 | 1 day | new |
| Helix proxy | account | 600 | 1 min | new; matches Twitch's own practical budget |
| Helix proxy | account | 50,000 | 1 day | new |
| EventSub ingress | connection | 6,000 | 1 min | new safety valve (100/s) |
| EventSub ingress | connection | 1,000,000 | 1 day | new safety valve |

EventSub ingress limits are not a user-facing product limit; they are a runaway
guard. They should sit far above any real channel and only trigger on abuse or a
provider loop. Enforce them in the stream Durable Object (which already sees
every event) or in memory, never with a D1 write per event.

### Generic webhooks

The existing per-hook body, response and hook-count limits are sensible and stay.

| Control | Key | Limit | Window | Notes |
|---|---|---:|---|---|
| Hooks | account | 32 | — | existing |
| Body | request | 64 KiB (1 MiB absolute) | — | existing |
| Static response | hook | 4 KiB · 32 headers | — | existing |
| Requests | hook | 60 | 1 min | existing |
| Requests | account | 300 | 1 min | lower from 600 |
| Requests | client IP | 120 | 1 min | existing |
| Requests | account | 25,000 | 1 day | new |
| Registrations | account | 10 | 1 min | lower from 30 |
| Inactive hook rows | — | delete after 90 days | — | existing constant, not currently enforced |

### Relay streams

| Control | Key | Limit | Notes |
|---|---|---:|---|
| Streams | account | 40 | 5 Twitch connections + 32 hooks + margin |
| Concurrent sockets | account | 20 | agents, inspector, multiple machines |
| Concurrent sockets | stream | 4 | each socket receives every broadcast |
| Entry size | entry | 256 KiB | reject/close oversized payloads |
| Reconnect attempts | account | 120 / min | clients already back off exponentially |
| Retention per stream | stream | 24 h · 1,000 entries | keep; see below |
| Dedupe ids per stream | stream | 10,000 ids · 6 h | **new cap**; the current `seen` array is unbounded |

Do not add a periodic server `ping`. Every WebSocket message to a Durable Object
is a billed request; a 30-second ping would burn the 1M included requests with
about 11 idle connections. The client already reconnects with backoff.

### Project sharing

| Control | Key | Limit | Window | Notes |
|---|---|---:|---|---|
| Shares | account | 20 | — | new |
| Stored bytes across shares | account | 100 MB | — | new; enforce on deploy |
| Share size | share | 2,000 files · 8 MiB/file · 24 MiB total | — | existing |
| Create share | account | 20 | 15 min | existing |
| Deploy token / finalize deploy | account | 30 | 1 hour | new |
| Deploy token / finalize deploy | account | 200 | 1 day | new |
| Share-code reads | client IP | 300 | 15 min | existing; a subscriber polls every 5 min |

The share-code read limit is currently a D1 write on a read-only poll. A 60-bit
share code is not guessable and a D1 read is cheap; **drop this D1 counter** (or
move it in-memory) rather than spend two writes per poll to protect a read.

Shares have no delete flow yet, so repositories remain until the account or share
is deleted. The 20-share / 100 MB caps keep the Artifacts namespace inside the
included 1 GB for roughly ten capped accounts; typical projects are far smaller.
Add `DELETE /api/shares/:id` (repo delete is one Artifacts operation) before
allowing the caps to grow.

## Retention

| Data | Where | Retain | Why |
|---|---|---|---|
| Relay log entries | stream DO | 24 h / 1,000 per stream | reconnect, replay, inspector; cheap |
| Relay dedupe ids | stream DO | 6 h / 10,000 per stream | provider retries happen in minutes, not a day |
| EventSub delivery ids | D1 `webhook_deliveries` | **remove**, or 1 h | the stream DO already dedupes; two writes per event otherwise |
| Rate-limit windows | D1 `rate_limits` | window + 1 h | fixed windows are ≤15 min |
| Device authorizations | D1 | expiry (10 min) | ephemeral |
| Sign-ins / OAuth states | D1 | expiry (15 min) | ephemeral |
| OAuth tokens | D1 | expiry (15 min access, 90 days refresh) | rotate and prune |
| Hook registrations | D1 | 90 days without a register | provider may still retry; then stop |
| Machines | D1 | account lifetime, capped at 5 | `last_seen_at` is useful UI data |
| Shares | Artifacts | account lifetime, under caps | no delete flow yet |

Run one **daily Cron Trigger** for expiry instead of pruning on request paths. It
should delete expired rate limits, device authorizations, sign-ins, OAuth states,
tokens, `webhook_deliveries` (if kept), hooks past 90 days and orphaned
subscription rows. This removes a D1 write from nearly every request and makes
cleanup reliable even when a table stops being touched.

## What to change in the code before relying on these limits

These are listed in cost order, not feature order.

1. **Stop writing D1 on every authenticated request.** `authenticate()` touches
   both the OAuth token row and the machine row on every API call;
   `enforceRateLimit()` also prunes every time. Throttle touches to once per
   5 minutes per token/machine and move pruning to the cron.
2. **Remove the per-event D1 dedupe on EventSub ingress.** Every Twitch event
   currently does a `webhook_deliveries` read, an insert and a prune. The stream
   DO already drops duplicate envelope ids. Keep one dedupe layer, not two.
   This is the difference between ~2 D1 writes per event and none.
3. **Cap the relay dedupe set.** `RelayLog.seen` is filtered by age but not by
   count, so a chatty stream accumulates every message id for 24 hours. Cap it
   at 10,000 ids / 6 hours (and mention it in decision 0019).
4. **Enforce structural caps in one place.** Add a `limits.ts` with the numbers
   above and account-keyed counters for machines, Twitch connections, hooks,
   streams and shares. Return `quota_exceeded` rather than a generic 409/429.
5. **Move hot-path limits into the stream DO.** Per-hook and per-connection
   delivery limits can be checked where the deliveries already arrive. Keep D1
   counters for sign-in, device authorization and other rare endpoints.
6. **Track share bytes per account.** Add `total_bytes` to the share row (or sum
   manifests on deploy) and reject a deploy that would exceed 100 MB. Add share
   deletion.
7. **Add a daily cron** and its prune store methods; reduce request-path pruning
   to zero.
8. **Revoke a machine's previous token family on re-sign-in** and cap families per
   account.

If only one thing ships before opening the beta, ship (1) and (2): they cut the
dominant D1 write traffic without changing any product behavior. If streaming
hours grow, the next lever is promoting the local Twitch EventSub mode for heavy
users, not making retention shorter.

## Verification

- Unit tests for each new cap: the sixth machine, sixth Twitch connection,
  thirty-third hook, forty-first stream, twenty-first share and a deploy over
  100 MB are rejected with the documented error tag.
- A protocol test that an EventSub retry is ignored by the stream DO after the
  D1 dedupe is removed (the existing relay dedupe test can be extended).
- A retention test that `RelayLog.seen` is capped while `seq` stays monotonic and
  cursors still resume correctly.
- A cost check against the deployed dev Worker after the changes: one day of a
  synthetic 1 event/s stream should show ~86k DO requests, ~11k GB-s and no D1
  writes attributable to ingress.

## Open questions

1. **Metered event quotas.** If one account can generate millions of events a
   month, do we add a soft monthly event allowance (warning at 80%, throttle at
   100%) with a batched per-account meter, or rely on stream/connection caps plus
   the spending limit? Start without it; add it only if a real account abuses the
   relay.
2. **Heavy users.** Cloud duration is ~$0.006/stream-hour after the included
   amount. Is that acceptable as a free beta cost, or should heavy users be
   steered to local EventSub mode? Measure before deciding.
3. **Account and data deletion.** Shares, hooks, token families and machine rows
   need a delete path before the beta has real churn; retention limits are not a
   substitute for account deletion.
4. **Free plan.** If sharing is off, the cloud nearly fits the Workers Free
   limits. Is keeping a free deployment for local/dev worth the separate code
   path? Probably not; the paid plan's included allowances are generous.
