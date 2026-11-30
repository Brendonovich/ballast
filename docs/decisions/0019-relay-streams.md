# 0019 — Relay streams: one Durable Object per connection or hook, with client cursors

*Status: accepted · 2026-11-30 · amends 0002 (relay DO per machine, acks, machine
routing) and 0005 (hooks per machine, `/hooks/<machineId>/<hookId>`)*

## Context

Decision 0002 gave the cloud one `Relay` Durable Object per **machine**
(`relay.getByName(machineId)`). It buffered events and webhook deliveries in one
seq space, required the agent to ack every `seq`, replaced the previous socket
on connect, and used `machine_id` columns to decide where Twitch events and
generic hooks went. Decision 0005 extended that buffer to hooks keyed by
`(machine_id, hookId)` under `/hooks/<machineId>/<hookId>`.

That shape ties event routing to a machine:

- A second machine signed in to the same account cannot read the first machine's
  stream. The account is the owner of the Twitch connection and the hook, so it
  should be the routing boundary.
- A reconnect replaces the only socket, even though several consumers (the
  service, the inspector, another machine) may want the same stream at different
  positions.
- Server-side acks make the relay stateful in a way only one client can advance;
  every consumer needs its own cursor, and the server needs none.
- `machine_id` appears in `twitch_accounts`, `event_subscriptions`,
  `webhook_hooks` and the wire types, so every new reader requires a schema
  change.

Decision 0017 already reduced a machine to an authentication principal: an
opaque access token with the `machine` scope. It does not need to be a routing
key as well.

## Decision

### 1. A stream is one Twitch connection or one generic hook

A **relay stream** is the ordered, replayable log for exactly one row:

| Stream | Row | Client address |
|---|---|---|
| Twitch | `twitch_accounts` | `connectionId` |
| Hook | `webhook_hooks` | `hookId` |

Each row gets a random, server-only `relay_stream_id` at creation
(`crypto.randomUUID()`). A D1 migration adds the column, backfills existing
rows with `lower(hex(randomblob(16)))` and makes it `NOT NULL UNIQUE`. The
Durable Object is addressed with `relay.getByName(relayStreamId)`.

The stream id is an implementation detail: it never reaches a client and is not
a capability. Clients address streams by `connectionId` or `hookId`, and the
Worker maps that to `relay_stream_id` after an ownership check.

### 2. Routing is by account, not machine

The cloud stops routing by machine:

- `twitch_accounts.machine_id`, `event_subscriptions.machine_id` and
  `webhook_hooks.machine_id` are removed. Twitch EventSub ingress and hook
  ingress resolve the stream from the row itself.
- `updateAccountMachine` and `TwitchConnection.machineId` are removed.
  Reconcile no longer writes the calling machine onto the account; subscriptions
  belong to the account's connection.
- Machine-keyed rate-limit buckets for hooks become account-keyed.

A machine still exists, but only as an auth concept: an OAuth access token with
the `machine` scope (decision 0017). Any token with `MACHINE_SCOPE` for an
account may read every stream of that account. There is no per-machine fan-out
and no per-machine ownership of a connection or hook.

### 3. Connecting

```
GET /relay/twitch/<connectionId>?after=<seq>
GET /relay/hooks/<hookId>?after=<seq>
Authorization: Bearer <access token>
```

`relayStreamPath` and `relayStreamKey` in `@ballast/cloud-protocol` produce
those paths and a stable local key for persisting cursors.

The Worker:

1. authenticates the bearer token and requires `MACHINE_SCOPE`;
2. resolves the `connectionId`/`hookId` and checks that its account is the
   token's account, answering a generic `404` otherwise;
3. looks up `relay_stream_id` and forwards the upgrade to that DO, passing the
   stream ref and `after` through in the forwarded URL.

The DO trusts the Worker because its namespace is not publicly routable. Any
number of sockets may connect to one stream; the DO never closes existing
sockets on connect.

### 4. Stream state

A stream DO keeps:

- an **append-only log** of entries, where an entry is either an event envelope
  or a webhook delivery;
- a per-stream, monotonically increasing `seq`, starting at 1;
- the id-dedupe **seen** set for events, so a repeated EventSub message or a
  concurrent enqueue is not appended twice;
- retention: `DEFAULT_RETENTION_MS` (24 h) and
  `DEFAULT_MAX_BUFFERED_EVENTS` (1,000 entries); the oldest entries are evicted
  first.

There are **no acks**. No `ackedAt`/`deliveredAt` is stored, and
`RelayClientMessage` contains only `pong`. A snapshot in DO storage (or
per-entry keys; the implementation may pick the simpler one) is enough at this
size; no SQLite schema is required.

The DO appends on ingress and broadcasts live entries to every connected socket.
Ordering is per stream, established by the single DO and its `seq`.

### 5. Hello, replay and gaps

On connect the DO sends:

```ts
{ _tag: "hello", stream, serverTime, head, oldest, gap }
```

- `head` is the newest assigned `seq` (0 when empty).
- `oldest` is the oldest retained `seq`, or `null` when nothing is retained.
- `after` is the client's cursor, if given.

Then, when `after` is present, the DO replays every retained entry with
`seq > after` in order before live entries. Without `after`, nothing is
replayed and the client reads live from `head`.

`gap` is `true` when `after` is present and entries after it were already
evicted:

```ts
(oldest !== null && after + 1 < oldest) || (oldest === null && after < head)
```

A gap means the replay is incomplete; the client logs a warning and continues
from the oldest retained entry.

**Staleness on replay.** When `now - receivedAt > maxAgeMs`:

- `onStale: "drop"` skips the entry;
- `onStale: "deliver"` sends it with `stale: true`.

Live broadcasts always use `stale: false`. Eviction is by age and size only;
entries are retained whether or not any socket has read them.

`subscription_revoked` stays a **non-buffered control message**, broadcast to
the sockets connected to that connection's stream. If no socket is connected it
is dropped; the next reconcile repairs the state.

### 6. Protocol

`@ballast/cloud-protocol` carries the contract (already in `events.ts` and
`rpc.ts`):

- `RelayStreamRef` is `{ _tag: "twitch", connectionId }` or
  `{ _tag: "hook", hookId }`.
- `relayStreamPath(stream)` produces the WebSocket path above;
  `relayStreamKey(stream)` produces `twitch:<id>` or `hook:<id>` for local
  cursor storage.
- `hello` carries `stream`, `serverTime`, `head`, `oldest` and `gap`
  instead of `machineId` and `pending`.
- `RelayClientMessage` is only `pong`.
- `RelayRpcs` is `SubscribeToRelay({ stream, after? })` as a streaming RPC
  with `RelayServerMessage` elements; `AckRelayEvents` is removed.
- `TwitchConnection` no longer has `machineId`.

### 7. Generic hooks are account-owned

Hooks follow the same ownership change:

- A `hookId` is globally unique (already a 22–64 character base64url
  capability chosen by the client).
- The public URL is `POST /hooks/<hookId>` (`hookUrl(publicOrigin, hookId)`),
  with no machine segment.
- `POST /api/hooks/register` **upserts** the supplied hooks for the account.
  Hooks absent from the body are left alone, so one caller cannot delete another
  caller's hooks by omission. A `hookId` owned by another account answers
  `409`.
- `POST /api/hooks/unregister` deletes the given `hookIds` of the account;
  unknown ids are ignored.
- `GET /api/hooks` lists the account's hooks without secrets.
- The per-machine cap becomes `HOOK_MAX_PER_ACCOUNT` (and the other hook
  limits are per account).
- A delivery is appended to that hook's own stream DO, with its own `seq`,
  freshness policy and retention.

### 8. Clients keep their own cursors

The agent keeps one cursor per stream (`relayStreamKey`) and persists it
locally, updating it only after the entry has been handed to its listeners. On
restart or reconnect it connects with `?after=<cursor>`, so it resumes exactly
where it left off. A first connect with no cursor starts live. On
`gap: true` it logs a warning. Client-side dedupe by envelope `id` (and
`deliveryId` for webhook deliveries) stays as a cheap safety net for
redelivery.

Because the cursor is client-side, the delivery contract is "replay after the
client's cursor", not "replay until acknowledged": an entry evicted before the
client reads it is gone, and a crash before the cursor is persisted repeats the
entry (and the id dedupe drops it).

## Consequences

- Several machines, or several consumers on one machine, can read the same
  account's streams independently. Each has its own cursor and its own socket;
  none displaces another.
- The relay no longer needs ack bookkeeping, a per-machine pending count, or a
  machine id on any connection/subscription/hook row. The Worker only maps
  `connectionId`/`hookId` to `relay_stream_id`.
- Losing the server-side ack means at-least-once only up to retention: an event
  is replayed while it is retained and after the client's cursor, and is lost
  after eviction. The client must persist cursors and still be idempotent where
  duplicates matter.
- A token for an account can read all of that account's streams. That is the
  intended trust boundary: a machine token is not narrower than the account.
- Hook ids become a global namespace. Registration conflicts surface as
  `409`, and the full-set replace semantics of 0005 are gone.
- The old `/relay/<machineId>` route, `AckRelayEvents`, `hello.pending` and
  `TwitchConnection.machineId` are a breaking protocol change. All
  clients must move to stream paths and cursors together; there is no
  compatibility layer.
- Retention stays 24 h / 1,000 entries per stream. Streams are smaller than the
  old per-machine buffer, so the same limits per stream cost more in total;
  revisit if an account has many idle connections.
- The inspector can later read a stream by `relay_stream_id`; this decision
  does not add a history HTTP route.

## Verification

- `pnpm --filter @ballast/cloud-protocol test` for `RelayStreamRef`,
  `relayStreamPath`/`relayStreamKey`, the `hello` shape and the reduced
  `RelayClientMessage`.
- `pnpm --filter @ballast/cloud test` for the Worker ownership check, stream
  routing and DO replay/gap/staleness behaviour.
- `pnpm --filter @ballast/cloud-client test` for cursor persistence, resume,
  gap handling and dedupe.
