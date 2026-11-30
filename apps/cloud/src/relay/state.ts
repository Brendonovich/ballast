import { Schema } from "effect";

import {
  DEFAULT_MAX_BUFFERED_EVENTS,
  DEFAULT_RETENTION_MS,
  EventEnvelope,
  type RelayServerMessage,
  type RelayStreamRef,
  WebhookRelayDelivery,
} from "@ballast/cloud-protocol";

/** One relayed event, with the dedupe id inside its envelope. */
export const StoredRelayEvent = Schema.Struct({
  _tag: Schema.Literal("event"),
  seq: Schema.Number,
  receivedAt: Schema.Number,
  envelope: EventEnvelope,
});
export type StoredRelayEvent = typeof StoredRelayEvent.Type;

/** One generic webhook delivery, with the freshness policy it was accepted under. */
export const StoredRelayWebhook = Schema.Struct({
  _tag: Schema.Literal("webhook"),
  seq: Schema.Number,
  receivedAt: Schema.Number,
  delivery: WebhookRelayDelivery,
  maxAgeMs: Schema.Number,
  onStale: Schema.Literals(["drop", "deliver"]),
});
export type StoredRelayWebhook = typeof StoredRelayWebhook.Type;

/**
 * The append-only log of one relay stream. Entries share one seq space so
 * events and webhook deliveries keep their relative order.
 */
export const StoredRelayEntry = Schema.Union([StoredRelayEvent, StoredRelayWebhook]);
export type StoredRelayEntry = typeof StoredRelayEntry.Type;

export const RelayLog = Schema.Struct({
  /** The seq the next accepted entry receives; one more than head. */
  nextSeq: Schema.Number,
  entries: Schema.Array(StoredRelayEntry),
  /** Event id -> when it was first accepted, for duplicate suppression. */
  seen: Schema.Array(Schema.Tuple([Schema.String, Schema.Number])),
});
export type RelayLog = typeof RelayLog.Type;

export const emptyRelayLog: RelayLog = {
  nextSeq: 1,
  entries: [],
  seen: [],
};

export interface RelayOptions {
  readonly retentionMs?: number;
  readonly maxBufferedEntries?: number;
}

const resolveOptions = (input: RelayOptions | undefined) => ({
  retentionMs: input?.retentionMs ?? DEFAULT_RETENTION_MS,
  maxBufferedEntries: input?.maxBufferedEntries ?? DEFAULT_MAX_BUFFERED_EVENTS,
});

const policyOf = (
  entry: StoredRelayEntry,
): { readonly maxAgeMs: number; readonly onStale: "drop" | "deliver" } =>
  entry._tag === "event"
    ? { maxAgeMs: entry.envelope.maxAgeMs, onStale: entry.envelope.onStale }
    : { maxAgeMs: entry.maxAgeMs, onStale: entry.onStale };

/**
 * Evict entries older than the retention window and past the size limit,
 * oldest first. nextSeq never moves, so seq values stay unique and gaps are
 * observable by a client cursor.
 */
export const pruneLog = (
  log: RelayLog,
  now: number,
  input?: RelayOptions,
): RelayLog => {
  const { retentionMs, maxBufferedEntries } = resolveOptions(input);
  const cutoff = now - retentionMs;
  const retained = log.entries
    .filter((entry) => entry.receivedAt >= cutoff)
    .sort((left, right) => left.seq - right.seq);
  const entries = maxBufferedEntries > 0 ? retained.slice(-maxBufferedEntries) : [];
  return {
    nextSeq: log.nextSeq,
    entries,
    seen: log.seen.filter(([, acceptedAt]) => acceptedAt >= cutoff),
  };
};

export interface AppendResult {
  readonly duplicate: boolean;
  readonly seq: number | null;
}

const append = (
  log: RelayLog,
  entry: StoredRelayEntry,
  seen: ReadonlyArray<readonly [string, number]>,
  now: number,
  input?: RelayOptions,
): { readonly log: RelayLog; readonly result: AppendResult } => ({
  log: pruneLog(
    {
      nextSeq: entry.seq + 1,
      entries: [...log.entries, entry],
      seen: [...log.seen, ...seen],
    },
    now,
    input,
  ),
  result: { duplicate: false, seq: entry.seq },
});

/**
 * Accept one event into the stream. The envelope id is the dedupe key, so a
 * provider retry (Twitch repeats the same EventSub message id) is a no-op.
 */
export const appendEvent = (
  log: RelayLog,
  envelope: EventEnvelope,
  now: number,
  input?: RelayOptions,
): { readonly log: RelayLog; readonly result: AppendResult } => {
  if (log.seen.some(([id]) => id === envelope.id))
    return { log, result: { duplicate: true, seq: null } };
  return append(
    log,
    { _tag: "event", seq: log.nextSeq, receivedAt: now, envelope },
    [[envelope.id, now]],
    now,
    input,
  );
};

/** Accept one webhook delivery. Each accepted request is a separate delivery. */
export const appendWebhook = (
  log: RelayLog,
  delivery: WebhookRelayDelivery,
  policy: { readonly maxAgeMs: number; readonly onStale: "drop" | "deliver" },
  now: number,
  input?: RelayOptions,
): { readonly log: RelayLog; readonly result: AppendResult } =>
  append(
    log,
    {
      _tag: "webhook",
      seq: log.nextSeq,
      receivedAt: now,
      delivery,
      maxAgeMs: policy.maxAgeMs,
      onStale: policy.onStale,
    },
    [],
    now,
    input,
  );

/** The wire message for one entry; live entries are never stale. */
export const entryMessage = (
  entry: StoredRelayEntry,
  stale: boolean,
): RelayServerMessage =>
  entry._tag === "event"
    ? { _tag: "event", seq: entry.seq, envelope: entry.envelope, stale }
    : {
        _tag: "webhook_delivery",
        seq: entry.seq,
        stale,
        delivery: entry.delivery,
      };

export type RelayHello = Extract<RelayServerMessage, { _tag: "hello" }>;

export interface Replay {
  readonly log: RelayLog;
  readonly hello: RelayHello;
  readonly messages: ReadonlyArray<RelayServerMessage>;
}

/**
 * What a freshly connected socket receives: the hello frame, then every
 * retained entry after the client's cursor in seq order. Without a cursor
 * nothing is replayed, so the client reads live from head.
 *
 * An entry older than its maxAgeMs is skipped when its policy is "drop" and
 * sent with stale: true when it is "deliver".
 */
export const replayLog = (
  log: RelayLog,
  stream: RelayStreamRef,
  after: number | null,
  now: number,
  input?: RelayOptions,
): Replay => {
  const pruned = pruneLog(log, now, input);
  const head = pruned.nextSeq - 1;
  const oldest = pruned.entries[0]?.seq ?? null;
  // A cursor past head belongs to an earlier stream with the same id (for
  // example a hook that was unregistered and registered again): replay all.
  if (after !== null && after > head) after = 0;
  const gap =
    after !== null &&
    ((oldest !== null && after + 1 < oldest) ||
      (oldest === null && after < head));
  const messages: Array<RelayServerMessage> = [];
  if (after !== null) {
    for (const entry of pruned.entries) {
      if (entry.seq <= after) continue;
      const policy = policyOf(entry);
      if (now - entry.receivedAt > policy.maxAgeMs) {
        if (policy.onStale === "drop") continue;
        messages.push(entryMessage(entry, true));
        continue;
      }
      messages.push(entryMessage(entry, false));
    }
  }
  return {
    log: pruned,
    hello: {
      _tag: "hello",
      stream,
      serverTime: now,
      head,
      oldest,
      gap,
    },
    messages,
  };
};
