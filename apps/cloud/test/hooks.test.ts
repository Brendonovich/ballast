import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Result } from "effect";
import { WebSocket, WebSocketServer } from "ws";

import type { RelayServerMessage } from "@ballast/cloud-protocol";

import { HOOK_MAX_PER_ACCOUNT } from "../src/hooks.ts";
import { parseAfter } from "../src/relay/stream.ts";
import { makeTestApp } from "./support/test-app.ts";
import { MemoryRelayStreams } from "./support/memory-relay.ts";

const hookId = "N3xAbcdefghijklmnopqrstuv";
const hookId2 = "Q7zAbcdefghijklmnopqrstuv";

type Hello = Extract<RelayServerMessage, { _tag: "hello" }>;
type Delivery = Extract<RelayServerMessage, { _tag: "webhook_delivery" }>;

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

const json = (body: string | undefined) =>
  body === undefined ? undefined : (JSON.parse(body) as unknown);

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

const register = (
  test: Awaited<ReturnType<typeof makeTestApp>>,
  token: string,
  hooks: ReadonlyArray<unknown>,
) =>
  test.request({
    method: "POST",
    path: "/api/hooks/register",
    headers: { authorization: `Bearer ${token}` },
    body: { hooks },
  });

const unregister = (
  test: Awaited<ReturnType<typeof makeTestApp>>,
  token: string,
  hookIds: ReadonlyArray<string>,
) =>
  test.request({
    method: "POST",
    path: "/api/hooks/unregister",
    headers: { authorization: `Bearer ${token}` },
    body: { hookIds },
  });

const postHook = (
  test: Awaited<ReturnType<typeof makeTestApp>>,
  id: string,
  options: {
    readonly body?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly method?: string;
  } = {},
) =>
  test.request({
    method: options.method ?? "POST",
    path: `/hooks/${id}`,
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.body === undefined ? {} : { rawBody: options.body }),
  });

const hmac = (
  secret: string,
  timestamp: string | undefined,
  body: string,
  encoding: "hex" | "base64",
): string => {
  const digest = createHmac("sha256", secret);
  digest.update(timestamp === undefined ? body : timestamp + "." + body);
  return digest.digest(encoding);
};

describe("cloud hook registration", () => {
  it("upserts hooks for the account and leaves absent hooks alone", async () => {
    const test = await makeTestApp();
    const machine = await test.seedMachine("user-1");
    const created = await register(test, machine.token, [
      {
        hookId,
        label: "Ko-fi",
        verification: { type: "shared-secret", header: "x-kofi-token", secret: "super-secret" },
        response: { status: 200, body: "ok", headers: { "x-hook": "yes" } },
      },
      { hookId: hookId2 },
    ]);
    expect(created.status).toBe(200);
    expect(json(created.body)).toEqual({
      hooks: [
        { hookId, url: `http://localhost:1338/hooks/${hookId}` },
        { hookId: hookId2, url: `http://localhost:1338/hooks/${hookId2}` },
      ],
    });

    // Registering a subset must not delete hooks it does not mention.
    const updated = await register(test, machine.token, [{ hookId, label: "Ko-fi v2" }]);
    expect(updated.status).toBe(200);
    const rows = await Effect.runPromise(test.store.listHooks("user-1"));
    expect(rows.map((row) => [row.hookId, row.label])).toEqual([
      [hookId, "Ko-fi v2"],
      [hookId2, null],
    ]);

    const listed = await test.request({
      method: "GET",
      path: "/api/hooks",
      headers: { authorization: `Bearer ${machine.token}` },
    });
    expect(listed.status).toBe(200);
    expect(listed.body).not.toContain("super-secret");
    expect(json(listed.body)).toEqual({
      hooks: [
        { hookId, url: `http://localhost:1338/hooks/${hookId}`, label: "Ko-fi v2", maxAgeMs: 60_000, onStale: "drop" },
        { hookId: hookId2, url: `http://localhost:1338/hooks/${hookId2}`, label: null, maxAgeMs: 60_000, onStale: "drop" },
      ],
    });

    const removed = await unregister(test, machine.token, [hookId2]);
    expect(removed.status).toBe(204);
    const remaining = await Effect.runPromise(test.store.listHooks("user-1"));
    expect(remaining.map((row) => row.hookId)).toEqual([hookId]);
  });

  it("answers 409 when a hookId belongs to another account", async () => {
    const test = await makeTestApp();
    const owner = await test.seedMachine("user-1");
    const other = await test.seedMachine("user-2");
    expect((await register(test, owner.token, [{ hookId }])).status).toBe(200);

    const conflict = await register(test, other.token, [{ hookId }]);
    expect(conflict.status).toBe(409);
    expect(json(conflict.body)).toMatchObject({ error: { tag: "conflict" } });

    // The owner keeps the hook; unregister by the other account does nothing.
    await unregister(test, other.token, [hookId]);
    const rows = await Effect.runPromise(test.store.listHooks("user-1"));
    expect(rows.map((row) => row.hookId)).toEqual([hookId]);
  });

  it("rejects malformed ids, duplicate ids and the per-account cap", async () => {
    const test = await makeTestApp();
    const machine = await test.seedMachine("user-1");
    expect((await register(test, machine.token, [{ hookId: "short" }])).status).toBe(400);
    expect(
      (await register(test, machine.token, [{ hookId }, { hookId }])).status,
    ).toBe(400);

    const atCap = Array.from(
      { length: HOOK_MAX_PER_ACCOUNT },
      (_, index) => "A".repeat(20) + String(index).padStart(2, "0"),
    );
    expect((await register(test, machine.token, atCap.map((id) => ({ hookId: id })))).status).toBe(
      200,
    );
    expect(
      (await register(test, machine.token, [{ hookId }])).status,
    ).toBe(400);
  });

  it("returns a generic 404 for unknown or malformed hooks", async () => {
    const test = await makeTestApp();
    expect((await postHook(test, hookId)).status).toBe(404);
    expect((await postHook(test, "bad")).status).toBe(404);
  });
});

describe("cloud hook ingress", () => {
  it("verifies shared secrets and HMAC signatures", async () => {
    const test = await makeTestApp();
    const machine = await test.seedMachine("user-1");
    const shared = await register(test, machine.token, [
      {
        hookId,
        verification: { type: "shared-secret", header: "x-hook-secret", secret: "shared" },
      },
      {
        hookId: hookId2,
        verification: {
          type: "hmac-sha256",
          header: "x-hook-signature",
          secret: "hmac-secret",
          encoding: "hex",
          prefix: "sha256=",
          timestampHeader: "x-hook-timestamp",
          toleranceSeconds: 30,
        },
        response: { status: 200, body: "accepted", contentType: "text/plain" },
      },
    ]);
    expect(shared.status).toBe(200);

    expect(
      (
        await postHook(test, hookId, {
          headers: { "x-hook-secret": "wrong" },
          body: "hello",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await postHook(test, hookId, {
          headers: { "x-hook-secret": "shared" },
          body: "hello",
        })
      ).status,
    ).toBe(204);

    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = "sha256=" + hmac("hmac-secret", timestamp, "hello", "hex");
    const accepted = await postHook(test, hookId2, {
      headers: { "x-hook-signature": signature, "x-hook-timestamp": timestamp },
      body: "hello",
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toBe("accepted");
    expect(accepted.headers?.["content-type"]).toBe("text/plain");

    expect(
      (
        await postHook(test, hookId2, {
          headers: { "x-hook-signature": signature, "x-hook-timestamp": timestamp },
          body: "tampered",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await postHook(test, hookId2, {
          headers: {
            "x-hook-signature": "sha256=" + hmac("hmac-secret", "1", "hello", "hex"),
            "x-hook-timestamp": "1",
          },
          body: "hello",
        })
      ).status,
    ).toBe(401);
  });

  it("rejects oversized bodies with 413", async () => {
    const test = await makeTestApp();
    const machine = await test.seedMachine("user-1");
    await register(test, machine.token, [{ hookId }]);
    const oversized = await postHook(test, hookId, {
      body: "x".repeat(64 * 1024 + 1),
    });
    expect(oversized.status).toBe(413);
  });

  it("rate-limits per hook with Retry-After", async () => {
    const test = await makeTestApp();
    const machine = await test.seedMachine("user-1");
    await register(test, machine.token, [{ hookId }]);
    for (let request = 0; request < 60; request++) {
      const response = await postHook(test, hookId);
      expect(response.status).toBe(204);
    }
    const limited = await postHook(test, hookId);
    expect(limited.status).toBe(429);
    expect(limited.headers?.["retry-after"]).toBe("60");
  });
});

describe("cloud hook stream access", () => {
  it("does not let another account read a connection's stream", async () => {
    const test = await makeTestApp();
    const { account } = await test.seedAccount({ accountId: "user-1" });
    const other = await test.seedMachine("user-2");
    const denied = await Effect.runPromise(
      test.app
        .authenticateRelay({
          method: "GET",
          url: `http://localhost:1338/relay/twitch/${account.id}?after=0`,
          headers: { authorization: `Bearer ${other.token}` },
          body: new Uint8Array(),
        })
        .pipe(Effect.result),
    );
    expect(Result.isFailure(denied)).toBe(true);
    if (Result.isFailure(denied)) expect(denied.failure.status).toBe(404);

    const own = await test.seedMachine("user-1");
    const allowed = await Effect.runPromise(
      test.app.authenticateRelay({
        method: "GET",
        url: `http://localhost:1338/relay/twitch/${account.id}?after=0`,
        headers: { authorization: `Bearer ${own.token}` },
        body: new Uint8Array(),
      }),
    );
    expect(allowed.stream).toEqual({ _tag: "twitch", connectionId: account.id });
    expect(allowed.relayStreamId).toBe(account.relayStreamId);
  });
});

describe("cloud hook relay delivery", () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
  });

  it(
    "replays after the client cursor and broadcasts live deliveries to every socket",
    async () => {
      const streams = new MemoryRelayStreams();
      const test = await makeTestApp({ relay: streams.gateway });
      const machine = await test.seedMachine("user-1");
      await register(test, machine.token, [
        {
          hookId,
          maxAgeMs: 60_000,
          onStale: "drop",
          response: { status: 202, body: "queued" },
        },
      ]);

      const offline = await postHook(test, hookId, {
        body: "offline-body",
        headers: { "content-type": "text/plain", "x-provider": "kofi" },
      });
      expect(offline.status).toBe(202);
      expect(offline.body).toBe("queued");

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

      const connect = async (path: string) => {
        const messages: Array<RelayServerMessage> = [];
        const client = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
          headers: { authorization: `Bearer ${machine.token}` },
        });
        client.on("message", (data) => {
          messages.push(JSON.parse(data.toString()) as RelayServerMessage);
        });
        await new Promise<void>((resolve, reject) => {
          client.once("open", resolve);
          client.once("error", reject);
        });
        return { client, messages };
      };

      const first = await connect(`/relay/hooks/${hookId}?after=0`);
      const hello = await waitFor(
        first.messages,
        (message): message is Hello => message._tag === "hello",
      );
      expect(hello).toMatchObject({
        stream: { _tag: "hook", hookId },
        head: 1,
        oldest: 1,
        gap: false,
      });
      const buffered = await waitFor(
        first.messages,
        (message): message is Delivery => message._tag === "webhook_delivery",
      );
      expect(buffered.seq).toBe(1);
      expect(buffered.stale).toBe(false);
      expect(buffered.delivery.hookId).toBe(hookId);
      expect(Buffer.from(buffered.delivery.bodyBase64, "base64").toString()).toBe(
        "offline-body",
      );
      expect(buffered.delivery.headers["x-provider"]).toBe("kofi");

      // A second socket on the same stream resumes at head and gets no replay.
      const second = await connect(`/relay/hooks/${hookId}?after=1`);
      const secondHello = await waitFor(
        second.messages,
        (message): message is Hello => message._tag === "hello",
      );
      expect(secondHello).toMatchObject({ head: 1, oldest: 1, gap: false });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(second.messages.filter((message) => message._tag === "webhook_delivery")).toHaveLength(
        0,
      );

      const live = await postHook(test, hookId, { body: "live-body" });
      expect(live.status).toBe(202);
      for (const socket of [first, second]) {
        const delivered = await waitFor(
          socket.messages,
          (message): message is Delivery =>
            message._tag === "webhook_delivery" &&
            Buffer.from(message.delivery.bodyBase64, "base64").toString() === "live-body",
        );
        expect(delivered.seq).toBe(2);
        expect(delivered.stale).toBe(false);
      }

      first.client.close();
      second.client.close();
    },
    20_000,
  );
});
