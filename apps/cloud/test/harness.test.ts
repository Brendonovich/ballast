import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Result } from "effect";
import { WebSocket, WebSocketServer } from "ws";

import type {
  EventEnvelope,
  RelayServerMessage,
} from "@ballast/cloud-protocol";
import { EventSub } from "@ballast/module-twitch";

import { parseAfter } from "../src/relay/stream.ts";
import { makeTestApp } from "./support/test-app.ts";
import { MemoryRelayStreams } from "./support/memory-relay.ts";

type Hello = Extract<RelayServerMessage, { _tag: "hello" }>;
type EventMessage = Extract<RelayServerMessage, { _tag: "event" }>;

const waitFor = async <A extends RelayServerMessage>(
  messages: ReadonlyArray<RelayServerMessage>,
  predicate: (message: RelayServerMessage) => message is A,
): Promise<A> => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const found = messages.find(predicate);
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for a relay message");
};

const envelope = (id: string, connectionId: string): EventEnvelope => ({
  id,
  integration: "twitch",
  topic: "twitch/channel.cheer",
  connectionId,
  occurredAt: Date.now() - 1_000,
  receivedAt: Date.now() - 1_000,
  payload: { bits: 100 },
  onStale: "drop",
  maxAgeMs: 60_000,
});

const headerRecord = (headers: Readonly<Record<string, string | string[] | undefined>>) =>
  Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) =>
      typeof value === "string"
        ? [[name.toLowerCase(), value] as const]
        : Array.isArray(value)
          ? [[name.toLowerCase(), value.join(",")] as const]
          : [],
    ),
  );

describe("local end-to-end harness", () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
  });

  it(
    "delivers a signed EventSub notification to a connection's relay stream",
    async () => {
      const streams = new MemoryRelayStreams();
      const test = await makeTestApp({ relay: streams.gateway });
      const { account, webhookSecret } = await test.seedAccount({});
      await test.seedMachine(account.accountId);
      await test.seedSubscription(account, { providerSubscriptionId: "sub-1" });

      const wss = new WebSocketServer({ noServer: true });
      let port = 0;
      const server = createServer(async (request, response) => {
        const chunks: Array<Uint8Array> = [];
        for await (const chunk of request) chunks.push(new Uint8Array(chunk));
        const body = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
        const result = await Effect.runPromise(
          test.app.fetch({
            method: request.method ?? "GET",
            url: `http://127.0.0.1:${port}${request.url ?? "/"}`,
            headers: headerRecord(request.headers),
            body: new Uint8Array(body),
          }),
        );
        response.writeHead(result.status, result.headers ?? {});
        response.end(result.body);
      });

      server.on("upgrade", async (request, socket, head) => {
        const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
        const access = await Effect.runPromise(
          test.app
            .authenticateRelay({
              method: "GET",
              url: url.toString(),
              headers: headerRecord(request.headers),
              body: new Uint8Array(),
            })
            .pipe(Effect.result),
        );
        if (Result.isFailure(access)) {
          socket.destroy();
          return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
          streams.connect(
            access.success.relayStreamId,
            access.success.stream,
            ws,
            parseAfter(url),
          );
        });
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as AddressInfo).port;
      servers.push({
        close: () =>
          new Promise<void>((resolve) => {
            wss.close();
            server.close(() => resolve());
          }),
      });

      const { token } = await test.seedMachine(account.accountId);

      // One event queued while the agent is offline must replay from a cursor.
      await Effect.runPromise(
        streams.gateway.enqueueEvent(account.relayStreamId, envelope("buffered-1", account.id)),
      );

      const messages: Array<RelayServerMessage> = [];
      const client = new WebSocket(
        `ws://127.0.0.1:${port}/relay/twitch/${account.id}?after=0`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      client.on("message", (data) => {
        messages.push(JSON.parse(data.toString()) as RelayServerMessage);
      });
      await new Promise<void>((resolve, reject) => {
        client.once("open", resolve);
        client.once("error", reject);
      });

      const hello = await waitFor(
        messages,
        (message): message is Hello => message._tag === "hello",
      );
      expect(hello).toMatchObject({
        stream: { _tag: "twitch", connectionId: account.id },
        head: 1,
        oldest: 1,
        gap: false,
      });
      const buffered = await waitFor(
        messages,
        (message): message is EventMessage =>
          message._tag === "event" && message.envelope.id === "buffered-1",
      );
      expect(buffered.stale).toBe(false);
      expect(buffered.seq).toBe(1);

      const timestamp = new Date().toISOString();
      const messageId = "webhook-1";
      const payload = JSON.stringify({
        subscription: {
          id: "sub-1",
          status: "enabled",
          type: "channel.channel_points_custom_reward_redemption.add",
          version: "1",
          condition: { broadcaster_user_id: account.twitchUserId },
        },
        event: {
          id: "redemption-1",
          reward: { title: "Hydrate", cost: 100 },
          user_name: "viewer",
        },
      });
      const signature = await Effect.runPromise(
        EventSub.computeSignature({
          secret: webhookSecret,
          messageId,
          timestamp,
          body: payload,
        }),
      );
      const response = await fetch(
        `http://127.0.0.1:${port}/webhooks/twitch/eventsub/${account.id}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "twitch-eventsub-message-id": messageId,
            "twitch-eventsub-message-timestamp": timestamp,
            "twitch-eventsub-message-signature": signature,
            "twitch-eventsub-message-type": "notification",
          },
          body: payload,
        },
      );
      expect(response.status).toBe(204);

      const delivered = await waitFor(
        messages,
        (message): message is EventMessage =>
          message._tag === "event" && message.envelope.id === "twitch:webhook-1",
      );
      expect(delivered.envelope).toMatchObject({
        integration: "twitch",
        connectionId: account.id,
        payload: expect.objectContaining({ id: "redemption-1" }),
      });
      expect(streams.head(account.relayStreamId)).toBe(2);

      client.close();
    },
    20_000,
  );
});
