import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { resolve } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { NodePath } from "@effect/platform-node";
import { Deferred, Effect, Fiber, Layer, Logger, Ref, Stream } from "effect";
import { Socket } from "effect/socket";

import { planScript, runScript } from "@ballast/core";
import { twitchAccountResource } from "../packages/twitch/src/resource.ts";
import { layerFromFunction } from "../packages/effect-twitch/src/eventsub/registrar.ts";
import { make as makeSocket } from "../packages/effect-twitch/src/eventsub/socket.ts";
import { subscriptionRequest } from "../packages/effect-twitch/src/eventsub/subscriptions.ts";

const helixFixture = resolve(import.meta.dirname, "./twitch-helix.fixture.ts");
const eventsubFixture = resolve(import.meta.dirname, "./twitch-eventsub.fixture.ts");
const topicsFixture = resolve(import.meta.dirname, "./twitch-topics.fixture.ts");
const resources = [twitchAccountResource] as const;
const timestamp = () => new Date().toISOString();

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const startHttpServer = (
  respond: (request: RecordedRequest, response: ServerResponse) => void,
): Promise<{ url: string; requests: Array<RecordedRequest>; server: Server }> =>
  new Promise((resolve, reject) => {
    const requests: Array<RecordedRequest> = [];
    const server = createServer((incoming, response) => {
      void readBody(incoming).then((body) => {
        const recorded: RecordedRequest = {
          method: incoming.method ?? "GET",
          url: incoming.url ?? "/",
          headers: incoming.headers,
          body,
        };
        requests.push(recorded);
        respond(recorded, response);
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("No HTTP port"));
        return;
      }
      resolve({ url: "http://127.0.0.1:" + address.port, requests, server });
    });
  });

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

const startWsServer = (
  onConnection: (socket: WebSocket, connection: number) => void,
): Promise<{ url: string; server: WebSocketServer; connections: () => number }> =>
  new Promise((resolve, reject) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    let count = 0;
    server.on("error", reject);
    server.on("listening", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("No WebSocket port"));
        return;
      }
      server.on("connection", (socket) => {
        count += 1;
        onConnection(socket, count);
      });
      resolve({ url: "ws://127.0.0.1:" + address.port, server, connections: () => count });
    });
  });

const closeWs = async (server: WebSocketServer) => {
  for (const client of server.clients) client.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
};

const captureLogger = () => {
  const logs: Array<string> = [];
  const logger = Logger.make((options) => {
    logs.push(JSON.stringify(options.message));
  });
  return { logs, layer: Logger.layer([logger]) };
};

const waitForLogs = async (
  logs: ReadonlyArray<string>,
  predicate: (logs: ReadonlyArray<string>) => boolean,
) => {
  for (let i = 0; i < 100 && !predicate(logs); i++) {
    await Effect.runPromise(Effect.sleep("20 millis"));
  }
  return predicate(logs);
};

test("plan records a twitch account declaration and config schema without connecting", async () => {
  const manifest = await Effect.runPromise(
    planScript(eventsubFixture, resources).pipe(Effect.provide(NodePath.layer)),
  );
  assert.equal(manifest.declarations.length, 1);
  const declaration = manifest.declarations[0]!;
  assert.equal(declaration.id, "broadcaster");
  assert.equal(declaration.kind, "twitch.account");
  assert.deepEqual(
    (declaration.requirements as ReadonlyArray<{ type: string; topic?: string }>)
      .map((requirement) => requirement.type + ":" + (requirement.topic ?? ""))
      .sort(),
    ["eventsub:channel.cheer", "eventsub:stream.online"],
  );
  const schema = declaration.configSchema as unknown as {
    schema: {
      properties: Record<string, unknown>;
      required: Array<string>;
    };
  };
  assert.deepEqual(Object.keys(schema.schema.properties).sort(), [
    "auth",
    "clientId",
    "eventSubUrl",
    "helixUrl",
    "userId",
    "validateUrl",
  ]);
  assert.deepEqual(schema.schema.required.sort(), ["auth"]);
  const authSchema = schema.schema.properties.auth as {
    anyOf?: Array<{ properties?: { type?: { enum?: Array<string> } } }>;
  };
  const authModes = (authSchema.anyOf ?? []).flatMap(
    (branch) => branch.properties?.type?.enum ?? [],
  );
  assert.deepEqual(authModes, ["clientCredentials", "accessToken"]);
});

test("preflight rejects clientCredentials for EventSub WebSocket projects", async () => {
  await assert.rejects(
    () =>
      Effect.runPromise(
        runScript(eventsubFixture, resources, {
          resources: {
            broadcaster: {
              clientId: "client-id-1",
              userId: "1337",
              auth: { type: "clientCredentials", clientSecret: "client-secret-1" },
            },
          },
        }).pipe(Effect.provide(NodePath.layer)),
      ),
    /Preflight validation failed for resource "broadcaster": EventSub requires accessToken auth/,
  );
});

test("preflight rejects a user token missing required scopes", async () => {
  const server = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/validate") {
      response.end(
        JSON.stringify({
          client_id: "client-id-1",
          login: "twitchdev",
          user_id: "141981764",
          scopes: [],
          expires_in: 3600,
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not Found", status: 404, message: "missing" }));
  });
  try {
    await assert.rejects(
      () =>
        Effect.runPromise(
          runScript(helixFixture, resources, {
            resources: {
              broadcaster: {
                auth: { type: "accessToken", accessToken: "token-1" },
                helixUrl: server.url,
                validateUrl: server.url + "/validate",
              },
            },
          }).pipe(Effect.provide(NodePath.layer)),
        ),
      /Preflight validation failed for resource "broadcaster": Twitch accessToken for user 141981764 is missing scopes:\n  • helix\/sendChatMessage: user:write:chat/,
    );
  } finally {
    await closeServer(server.server);
  }
});

test("client credentials obtain and refresh an app access token", async () => {
  let tokenRequests = 0;
  let staleTokenSeen = false;
  const server = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "POST" && request.url === "/token") {
      tokenRequests += 1;
      response.end(
        JSON.stringify({
          access_token: "app-token-" + tokenRequests,
          expires_in: 3600,
          token_type: "bearer",
        }),
      );
      return;
    }
    if (request.method === "GET" && request.url.startsWith("/authorization/users")) {
      response.end(
        JSON.stringify({
          data: [
            {
              user_id: "141981764",
              user_name: "TwitchDev",
              user_login: "twitchdev",
              scopes: ["user:write:chat", "user:bot"],
              has_authorized: true,
            },
          ],
        }),
      );
      return;
    }
    if (request.method === "GET" && request.url.startsWith("/users")) {
      if (request.headers["authorization"] === "Bearer app-token-2") {
        staleTokenSeen = true;
        response.statusCode = 401;
        response.end(JSON.stringify({ error: "Unauthorized", status: 401, message: "expired" }));
        return;
      }
      response.end(
        JSON.stringify({
          data: [
            {
              id: "141981764",
              login: "twitchdev",
              display_name: "TwitchDev",
              type: "",
              broadcaster_type: "partner",
              description: "",
              profile_image_url: "",
              offline_image_url: "",
              view_count: 0,
              created_at: "2016-12-14T20:32:28Z",
            },
          ],
        }),
      );
      return;
    }
    if (request.method === "POST" && request.url === "/chat/messages") {
      response.end(JSON.stringify({ data: [{ message_id: "msg-1", is_sent: true }] }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not Found", status: 404, message: "missing" }));
  });

  try {
    const { logs, layer } = captureLogger();
    await Effect.runPromise(
      runScript(helixFixture, resources, {
        resources: {
          broadcaster: {
            clientId: "client-id-1",
            userId: "141981764",
            auth: {
              type: "clientCredentials",
              clientSecret: "client-secret-1",
              tokenUrl: server.url + "/token",
            },
            helixUrl: server.url,
          },
        },
      }).pipe(Effect.provide(NodePath.layer), Effect.provide(layer)),
    );

    assert.ok(logs.some((log) => log.includes("sent:msg-1:twitchdev")), logs.join("\n"));
    assert.equal(tokenRequests, 3);
    assert.equal(staleTokenSeen, true);
    const tokenRequest = server.requests.find((request) => request.url === "/token");
    assert.ok(tokenRequest);
    const params = new URLSearchParams(tokenRequest.body);
    assert.equal(params.get("client_id"), "client-id-1");
    assert.equal(params.get("client_secret"), "client-secret-1");
    assert.equal(params.get("grant_type"), "client_credentials");
    const sent = server.requests.find((request) => request.url === "/chat/messages");
    assert.ok(sent);
    assert.equal(sent.headers["authorization"], "Bearer app-token-3");
  } finally {
    await closeServer(server.server);
  }
});

test("Helix requests use configured credentials, query/body encoding and decode responses", async () => {
  const server = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/validate") {
      response.end(
        JSON.stringify({
          client_id: "client-id-1",
          login: "twitchdev",
          user_id: "141981764",
          scopes: ["user:write:chat"],
          expires_in: 3600,
        }),
      );
      return;
    }
    if (request.method === "GET" && request.url.startsWith("/users")) {
      response.end(
        JSON.stringify({
          data: [
            {
              id: "141981764",
              login: "twitchdev",
              display_name: "TwitchDev",
              type: "",
              broadcaster_type: "partner",
              description: "Twitch development",
              profile_image_url: "https://example.com/profile.png",
              offline_image_url: "https://example.com/offline.png",
              view_count: 0,
              email: "twitchdev@example.com",
              created_at: "2016-12-14T20:32:28Z",
            },
          ],
        }),
      );
      return;
    }
    if (request.method === "POST" && request.url === "/chat/messages") {
      response.end(
        JSON.stringify({
          data: [{ message_id: "msg-1", is_sent: true }],
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not Found", status: 404, message: "missing" }));
  });

  try {
    const { logs, layer } = captureLogger();
    await Effect.runPromise(
      runScript(helixFixture, resources, {
        resources: {
          broadcaster: {
            auth: { type: "accessToken", accessToken: "token-1" },
            helixUrl: server.url,
            validateUrl: server.url + "/validate",
          },
        },
      }).pipe(Effect.provide(NodePath.layer), Effect.provide(layer)),
    );

    assert.ok(logs.some((log) => log.includes("sent:msg-1:twitchdev")), logs.join("\n"));
    const users = server.requests.find((request) => request.url.startsWith("/users"));
    assert.ok(users);
    assert.equal(users.url, "/users?login=twitchdev");
    assert.equal(users.headers["client-id"], "client-id-1");
    assert.equal(users.headers["authorization"], "Bearer token-1");

    const sent = server.requests.find((request) => request.url === "/chat/messages");
    assert.ok(sent);
    assert.equal(sent.method, "POST");
    assert.deepEqual(JSON.parse(sent.body), {
      broadcaster_id: "141981764",
      sender_id: "141981764",
      message: "hello from ballast-2",
    });
  } finally {
    await closeServer(server.server);
  }
});

test("EventSub subscriptions share one socket, create Helix subscriptions and decode events", async () => {
  let subscriptionCount = 0;
  let activeSocket: WebSocket | undefined;
  const http = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/validate") {
      response.end(
        JSON.stringify({
          client_id: "client-id-1",
          login: "broadcaster",
          user_id: "1337",
          scopes: ["bits:read"],
          expires_in: 3600,
        }),
      );
      return;
    }
    if (request.method === "POST" && request.url === "/eventsub/subscriptions") {
      const body = JSON.parse(request.body) as {
        type: string;
        version: string;
        condition: Record<string, string>;
        transport: { method: string; session_id: string };
      };
      subscriptionCount += 1;
      const subscription = {
        id: "sub-" + subscriptionCount,
        status: "enabled",
        type: body.type,
        version: String(body.version),
        condition: body.condition,
        created_at: timestamp(),
        transport: body.transport,
        cost: 1,
      };
      response.statusCode = 202;
      response.end(JSON.stringify({ data: [subscription], total: 1, total_cost: 1, max_total_cost: 10000 }));
      const event =
        body.type === "stream.online"
          ? {
              id: "stream-1",
              broadcaster_user_id: "1337",
              broadcaster_user_login: "cool_user",
              broadcaster_user_name: "Cool_User",
              type: "live",
              started_at: timestamp(),
            }
          : {
              is_anonymous: false,
              user_id: "9001",
              user_login: "cheerer",
              user_name: "Cheerer",
              broadcaster_user_id: "1337",
              broadcaster_user_login: "cool_user",
              broadcaster_user_name: "Cool_User",
              message: "PogChamp",
              bits: 100,
            };
      setTimeout(() => {
        activeSocket?.send(
          JSON.stringify({
            metadata: {
              message_id: "message-" + body.type,
              message_timestamp: timestamp(),
              message_type: "notification",
              subscription_type: body.type,
              subscription_version: String(body.version),
            },
            payload: { subscription, event },
          }),
        );
      }, 0);
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not Found", status: 404, message: "missing" }));
  });

  const ws = await startWsServer((socket) => {
    activeSocket = socket;
    socket.send(
      JSON.stringify({
        metadata: {
          message_id: "welcome-1",
          message_timestamp: timestamp(),
          message_type: "session_welcome",
        },
        payload: {
          session: {
            id: "session-1",
            status: "connected",
            connected_at: timestamp(),
            keepalive_timeout_seconds: 10,
            reconnect_url: null,
          },
        },
      }),
    );
  });

  try {
    const { logs, layer } = captureLogger();
    const fiber = Effect.runFork(
      runScript(eventsubFixture, resources, {
        resources: {
          broadcaster: {
            clientId: "client-id-1",
            userId: "1337",
            auth: { type: "accessToken", accessToken: "token-1" },
            helixUrl: http.url,
            eventSubUrl: ws.url,
            validateUrl: http.url + "/validate",
          },
        },
      }).pipe(Effect.provide(NodePath.layer), Effect.provide(layer)),
    );

    const handled = await waitForLogs(
      logs,
      (items) =>
        items.some((log) => log.includes("online:cool_user:live")) &&
        items.some((log) => log.includes("cheer:Cheerer:100")),
    );
    await Effect.runPromise(Fiber.interrupt(fiber));
    assert.equal(handled, true, logs.join("\n"));
    assert.equal(ws.connections(), 1);

    const registrations = http.requests
      .filter((request) => request.url === "/eventsub/subscriptions")
      .map((request) => JSON.parse(request.body) as Record<string, unknown>);
    assert.equal(registrations.length, 2);
    assert.deepEqual(
      registrations.map((body) => body.type).sort(),
      ["channel.cheer", "stream.online"],
    );
    for (const body of registrations) {
      assert.deepEqual(body.condition, { broadcaster_user_id: "1337" });
      assert.deepEqual(body.transport, { method: "websocket", session_id: "session-1" });
    }
  } finally {
    await closeWs(ws.server);
    await closeServer(http.server);
  }
});

test("topic conditions resolve configured account user ids and apply options/filters", async () => {
  const http = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/validate") {
      const token = request.headers["authorization"];
      response.end(
        JSON.stringify({
          client_id: "client-id-1",
          login: token === "OAuth token-2" ? "bot" : "broadcaster",
          user_id: token === "OAuth token-2" ? "9001" : "1337",
          scopes: token === "OAuth token-2" ? ["user:read:chat"] : [],
          expires_in: 3600,
        }),
      );
      return;
    }
    if (request.method === "POST" && request.url === "/eventsub/subscriptions") {
      const body = JSON.parse(request.body) as {
        type: string;
        version: string;
        condition: Record<string, string>;
        transport: { method: string; session_id: string };
      };
      response.statusCode = 202;
      response.end(
        JSON.stringify({
          data: [
            {
              id: "sub-" + body.type,
              status: "enabled",
              type: body.type,
              version: String(body.version),
              condition: body.condition,
              created_at: timestamp(),
              transport: body.transport,
              cost: 1,
            },
          ],
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not Found", status: 404, message: "missing" }));
  });
  const ws = await startWsServer((socket) => {
    socket.send(
      JSON.stringify({
        metadata: { message_id: "welcome-1", message_timestamp: timestamp(), message_type: "session_welcome" },
        payload: {
          session: {
            id: "session-topics",
            status: "connected",
            connected_at: timestamp(),
            keepalive_timeout_seconds: 10,
            reconnect_url: null,
          },
        },
      }),
    );
  });
  try {
    const fiber = Effect.runFork(
      runScript(topicsFixture, resources, {
        resources: {
          broadcaster: {
            clientId: "client-id-1",
            userId: "1337",
            auth: { type: "accessToken", accessToken: "token-1" },
            helixUrl: http.url,
            eventSubUrl: ws.url,
            validateUrl: http.url + "/validate",
          },
          bot: {
            clientId: "client-id-1",
            userId: "9001",
            auth: { type: "accessToken", accessToken: "token-2" },
            helixUrl: http.url,
            eventSubUrl: ws.url,
            validateUrl: http.url + "/validate",
          },
        },
      }).pipe(Effect.provide(NodePath.layer)),
    );
    for (let i = 0; i < 100; i++) {
      const subscriptions = http.requests.filter(
        (request) => request.url === "/eventsub/subscriptions",
      );
      if (subscriptions.length >= 2) break;
      await Effect.runPromise(Effect.sleep("20 millis"));
    }
    await Effect.runPromise(Fiber.interrupt(fiber));
    const registrations = http.requests
      .filter((request) => request.url === "/eventsub/subscriptions")
      .map((request) => JSON.parse(request.body) as Record<string, unknown>);
    const chat = registrations.find((body) => body.type === "channel.chat.message");
    const raid = registrations.find((body) => body.type === "channel.raid");
    assert.ok(chat);
    assert.ok(raid);
    assert.deepEqual(chat.condition, { broadcaster_user_id: "1337", user_id: "9001" });
    assert.deepEqual(raid.condition, { from_broadcaster_user_id: "1337" });
  } finally {
    await closeWs(ws.server);
    await closeServer(http.server);
  }
});

const welcomeMessage = (sessionId: string, keepaliveTimeoutSeconds: number) => ({
  metadata: {
    message_id: "welcome-" + sessionId,
    message_timestamp: timestamp(),
    message_type: "session_welcome",
  },
  payload: {
    session: {
      id: sessionId,
      status: "connected",
      connected_at: timestamp(),
      keepalive_timeout_seconds: keepaliveTimeoutSeconds,
      reconnect_url: null,
    },
  },
});

const redemptionEvent = (messageId: string, redemptionId: string) => ({
  metadata: {
    message_id: messageId,
    message_timestamp: timestamp(),
    message_type: "notification",
    subscription_type: "channel.channel_points_custom_reward_redemption.add",
    subscription_version: "1",
  },
  payload: {
    subscription: {
      id: "sub-1",
      status: "enabled",
      type: "channel.channel_points_custom_reward_redemption.add",
      version: "1",
      condition: { broadcaster_user_id: "1337" },
      transport: { method: "websocket", session_id: "session-1" },
      created_at: timestamp(),
      cost: 0,
    },
    event: {
      id: redemptionId,
      broadcaster_user_id: "1337",
      broadcaster_user_login: "cool_user",
      broadcaster_user_name: "Cool_User",
      user_id: "9001",
      user_login: "cooler_user",
      user_name: "Cooler_User",
      user_input: "pogchamp",
      status: "unfulfilled",
      reward: { id: "reward-1", title: redemptionId, cost: 100, prompt: "reward prompt" },
      redeemed_at: timestamp(),
    },
  },
});

const send = (socket: WebSocket, message: unknown) => socket.send(JSON.stringify(message));

test("EventSub socket creates subscriptions, dedupes by message id and follows session_reconnect", async () => {
  const second = await startWsServer((socket) => {
    send(socket, welcomeMessage("session-2", 10));
    setTimeout(() => send(socket, redemptionEvent("message-2", "redemption-2")), 20);
  });
  const first = await startWsServer((socket) => {
    send(socket, welcomeMessage("session-1", 10));
    setTimeout(() => {
      send(socket, redemptionEvent("message-1", "redemption-1"));
      send(socket, redemptionEvent("message-1", "redemption-1"));
      send(socket, {
        metadata: {
          message_id: "reconnect-1",
          message_timestamp: timestamp(),
          message_type: "session_reconnect",
        },
        payload: {
          session: {
            id: "session-reconnect",
            status: "reconnecting",
            connected_at: timestamp(),
            keepalive_timeout_seconds: 10,
            reconnect_url: second.url,
          },
        },
      });
    }, 20);
  });

  try {
    const registrations = await Effect.runPromise(
      Ref.make<ReadonlyArray<{ sessionId: string; type: string }>>([]),
    );
    const registrar = layerFromFunction((sessionId, request) =>
      Ref.update(registrations, (current) => [
        ...current,
        { sessionId, type: request.type },
      ]),
    );
    const statuses: Array<string> = [];
    const request = subscriptionRequest(
      "channel.channel_points_custom_reward_redemption.add",
      { broadcaster_user_id: "1337" },
    );

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const socket = yield* makeSocket({
            url: first.url,
            subscriptions: [request],
            handshakeTimeout: "2 seconds",
            keepaliveGrace: "100 millis",
            reconnectDelay: "10 millis",
            onStatus: (status, detail) => {
              statuses.push(detail === undefined ? status : `${status}:${detail}`);
            },
          });
          const notifications = yield* socket.notifications.pipe(
            Stream.take(2),
            Stream.runCollect,
          );
          return {
            notifications: Array.from(notifications),
            sessionId: yield* socket.sessionId,
            registrations: yield* Ref.get(registrations),
          };
        }),
      ).pipe(
        Effect.provide(Layer.mergeAll(Socket.layerWebSocketConstructorGlobal, registrar)),
      ),
    );

    assert.deepEqual(
      result.notifications.map((notification) => notification.messageId),
      ["message-1", "message-2"],
    );
    assert.equal(result.sessionId, "session-2");
    assert.equal(second.connections(), 1);
    assert.equal(
      result.registrations.filter((entry) => entry.sessionId === "session-1").length,
      1,
    );
    assert.equal(statuses[0], "connected");
    assert.ok(statuses.includes("reconnecting:session reconnect"), statuses.join(","));
    assert.equal(statuses.at(-1), "connected");
  } finally {
    await closeWs(second.server);
    await closeWs(first.server);
  }
});

test("EventSub socket creates a subscription on the active session when added late", async () => {
  let markSubscribed!: () => void;
  const subscribed = new Promise<void>((resolve) => {
    markSubscribed = resolve;
  });
  const server = await startWsServer((socket) => {
    send(socket, welcomeMessage("session-live", 10));
    void subscribed.then(() =>
      setTimeout(
        () =>
          send(socket, {
            metadata: {
              message_id: "message-online",
              message_timestamp: timestamp(),
              message_type: "notification",
              subscription_type: "stream.online",
              subscription_version: "1",
            },
            payload: {
              subscription: {
                id: "sub-online",
                status: "enabled",
                type: "stream.online",
                version: "1",
                condition: { broadcaster_user_id: "1337" },
                transport: { method: "websocket", session_id: "session-live" },
                created_at: timestamp(),
                cost: 1,
              },
              event: {
                id: "stream-1",
                broadcaster_user_id: "1337",
                broadcaster_user_login: "cool_user",
                broadcaster_user_name: "Cool_User",
                type: "live",
                started_at: timestamp(),
              },
            },
          }),
        0,
      ),
    );
  });

  try {
    const registrations = await Effect.runPromise(
      Ref.make<ReadonlyArray<{ sessionId: string; type: string }>>([]),
    );
    const registrar = layerFromFunction((sessionId, request) =>
      Ref.update(registrations, (current) => [
        ...current,
        { sessionId, type: request.type },
      ]).pipe(
        Effect.tap(() => Effect.sync(() => markSubscribed())),
      ),
    );
    const request = subscriptionRequest("stream.online", { broadcaster_user_id: "1337" });

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const socket = yield* makeSocket({
            url: server.url,
            subscriptions: [],
            handshakeTimeout: "2 seconds",
            keepaliveGrace: "100 millis",
            reconnectDelay: "10 millis",
          });
          const received = yield* Deferred.make<string>();
          const fiber = yield* Effect.forkChild(
            socket.run(request, (notification) =>
              Deferred.succeed(received, notification.messageId).pipe(Effect.asVoid),
            ),
          );
          const messageId = yield* Deferred.await(received);
          yield* Fiber.interrupt(fiber);
          return {
            messageId,
            sessionId: yield* socket.sessionId,
            registrations: yield* Ref.get(registrations),
          };
        }),
      ).pipe(
        Effect.provide(Layer.mergeAll(Socket.layerWebSocketConstructorGlobal, registrar)),
      ),
    );

    assert.equal(result.messageId, "message-online");
    assert.equal(result.sessionId, "session-live");
    assert.deepEqual(result.registrations, [{ sessionId: "session-live", type: "stream.online" }]);
  } finally {
    await closeWs(server.server);
  }
});
