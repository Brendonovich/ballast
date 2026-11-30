import { describe, expect, it } from "vitest";

import type { EventEnvelope, WebhookRelayDelivery } from "@ballast/cloud-protocol";

import {
  appendEvent,
  appendWebhook,
  emptyRelayLog,
  replayLog,
  type RelayLog,
} from "../src/relay/state.ts";

const stream = { _tag: "twitch", connectionId: "connection-1" } as const;
const hookStream = { _tag: "hook", hookId: "hook-1" } as const;

const envelope = (id: string, overrides: Partial<EventEnvelope> = {}): EventEnvelope => ({
  id,
  integration: "twitch",
  topic: "twitch/channel.cheer",
  connectionId: "connection-1",
  occurredAt: 1_000,
  receivedAt: 1_000,
  payload: { bits: 100 },
  onStale: "drop",
  maxAgeMs: 60_000,
  ...overrides,
});

const delivery = (deliveryId: string): WebhookRelayDelivery => ({
  hookId: "hook-1",
  deliveryId,
  method: "POST",
  path: "/hooks/hook-1",
  query: {},
  headers: { "content-type": "text/plain" },
  bodyBase64: "aGVsbG8=",
  receivedAt: 1_000,
});

const appending = (
  log: RelayLog,
  ids: ReadonlyArray<string>,
  now = 1_000,
): RelayLog =>
  ids.reduce(
    (current, id, index) => appendEvent(current, envelope(id), now + index).log,
    log,
  );

const seqs = (messages: ReturnType<typeof replayLog>["messages"]): ReadonlyArray<number> =>
  messages.map((message) =>
    message._tag === "event" || message._tag === "webhook_delivery"
      ? message.seq
      : -1,
  );

describe("relay stream log", () => {
  it("assigns one ascending seq space to events and webhook deliveries", () => {
    const event = appendEvent(emptyRelayLog, envelope("e1"), 1_000);
    expect(event.result).toEqual({ duplicate: false, seq: 1 });
    const webhook = appendWebhook(
      event.log,
      delivery("d1"),
      { maxAgeMs: 60_000, onStale: "drop" },
      1_001,
    );
    expect(webhook.result).toEqual({ duplicate: false, seq: 2 });

    const replay = replayLog(webhook.log, hookStream, null, 1_002);
    expect(replay.hello).toMatchObject({ head: 2, oldest: 1, gap: false });
  });

  it("does not append an event whose id was already seen", () => {
    const first = appendEvent(emptyRelayLog, envelope("e1"), 1_000);
    const duplicate = appendEvent(first.log, envelope("e1"), 1_500);
    expect(duplicate.result).toEqual({ duplicate: true, seq: null });
    expect(duplicate.log.entries).toHaveLength(1);
    expect(duplicate.log.nextSeq).toBe(2);
  });

  it("replays only entries after the client cursor, in seq order", () => {
    const log = appending(emptyRelayLog, ["e1", "e2", "e3", "e4"]);
    const replay = replayLog(log, stream, 2, 1_010);
    expect(seqs(replay.messages)).toEqual([3, 4]);
    expect(replay.hello).toMatchObject({ head: 4, oldest: 1, gap: false, stream });
    expect(seqs(replayLog(log, stream, null, 1_010).messages)).toEqual([]);
    expect(seqs(replayLog(log, stream, 4, 1_010).messages)).toEqual([]);
  });

  it("replays from the start when the cursor is ahead of head", () => {
    const log = appending(emptyRelayLog, ["e1", "e2"]);
    const replay = replayLog(log, stream, 10, 1_010);
    expect(seqs(replay.messages)).toEqual([1, 2]);
    expect(replay.hello).toMatchObject({ head: 2, gap: false });
  });

  it("reports a gap when entries after the cursor were evicted", () => {
    let log = emptyRelayLog;
    for (let index = 0; index < 4; index++)
      log = appendEvent(log, envelope("e" + index), 1_000 + index, {
        maxBufferedEntries: 2,
      }).log;
    const behind = replayLog(log, stream, 1, 1_010);
    expect(behind.hello).toMatchObject({ head: 4, oldest: 3, gap: true });
    expect(seqs(behind.messages)).toEqual([3, 4]);
    expect(replayLog(log, stream, 3, 1_010).hello.gap).toBe(false);
  });

  it("reports a gap when every entry was evicted and the cursor is behind head", () => {
    const log = appending(emptyRelayLog, ["e1", "e2"]);
    const replay = replayLog(log, stream, 1, 1_000 + 86_400_002, {
      retentionMs: 86_400_000,
    });
    expect(replay.hello).toMatchObject({ head: 2, oldest: null, gap: true });
    expect(replay.messages).toHaveLength(0);
  });

  it("skips a stale drop entry and flags a stale deliver entry on replay", () => {
    const fresh = appendEvent(
      emptyRelayLog,
      envelope("fresh", { maxAgeMs: 60_000 }),
      9_000,
    );
    const staleDrop = appendEvent(
      fresh.log,
      envelope("stale-drop", { maxAgeMs: 5_000, onStale: "drop" }),
      1_000,
    );
    const staleDeliver = appendEvent(
      staleDrop.log,
      envelope("stale-deliver", { maxAgeMs: 5_000, onStale: "deliver" }),
      1_000,
    );
    const replay = replayLog(staleDeliver.log, stream, 0, 10_000);
    expect(replay.messages).toEqual([
      {
        _tag: "event",
        seq: 1,
        envelope: expect.objectContaining({ id: "fresh" }),
        stale: false,
      },
      {
        _tag: "event",
        seq: 3,
        envelope: expect.objectContaining({ id: "stale-deliver" }),
        stale: true,
      },
    ]);
  });

  it("delivers fresh entries on replay and flags them as not stale", () => {
    const log = appending(emptyRelayLog, ["e1"]);
    const replay = replayLog(log, stream, 0, 1_000);
    expect(replay.messages).toEqual([
      {
        _tag: "event",
        seq: 1,
        envelope: expect.objectContaining({ id: "e1" }),
        stale: false,
      },
    ]);
  });

  it("evicts the oldest entries when the buffer is full", () => {
    let log = emptyRelayLog;
    for (let index = 0; index < 5; index++)
      log = appendEvent(log, envelope("e" + index), 1_000 + index, {
        maxBufferedEntries: 3,
      }).log;
    expect(log.entries.map((entry) =>
      entry._tag === "event" ? entry.envelope.id : entry.delivery.deliveryId,
    )).toEqual(["e2", "e3", "e4"]);
    expect(log.nextSeq).toBe(6);
  });
});
