import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import type {
  ReconcileSubscriptionsRequest,
  RelayServerMessage,
  RelayStreamRef,
  TwitchSubscription,
} from "@ballast/cloud-protocol";

export interface MockCloudOptions {
  readonly twitchUserId?: string;
  readonly login?: string;
  readonly displayName?: string;
  readonly connectionId?: string;
  readonly machineId?: string;
  readonly machineToken?: string;
  readonly scopes?: ReadonlyArray<string>;
}

export interface MockRelayConnection {
  readonly url: string;
  readonly after: number | undefined;
}

export interface MockCloudServer {
  readonly url: string;
  readonly twitchUserId: string;
  readonly connectionId: string;
  readonly machineId: string;
  readonly machineToken: string;
  readonly reconciled: () => ReadonlyArray<ReconcileSubscriptionsRequest>;
  readonly relayConnections: () => ReadonlyArray<MockRelayConnection>;
  /** Publish a redemption to the stream and every connected socket. */
  readonly emitRedemption: (title: string) => boolean;
  /** Drop the relay sockets so agents have to reconnect with their cursor. */
  readonly dropRelay: () => void;
  /** Fail GET /api/connections to simulate the cloud being unreachable. */
  readonly setFailConnections: (fail: boolean) => void;
  readonly close: () => Promise<void>;
}

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const json = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
};

const text = (response: ServerResponse, status: number, body: string): void => {
  response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  response.end(body);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const envelope = (input: {
  readonly connectionId: string;
  readonly title: string;
  readonly twitchUserId: string;
}) => {
  const now = Date.now();
  return {
    id: "twitch:" + randomUUID(),
    integration: "twitch",
    topic: "twitch/channel.channel_points_custom_reward_redemption.add",
    connectionId: input.connectionId,
    occurredAt: now,
    receivedAt: now,
    payload: {
      id: "redemption-" + randomUUID(),
      broadcaster_user_id: input.twitchUserId,
      broadcaster_user_login: "streamer",
      broadcaster_user_name: "Streamer",
      user_id: "9001",
      user_login: "viewer",
      user_name: "Viewer",
      user_input: "",
      status: "unfulfilled",
      reward: {
        id: "reward-1",
        title: input.title,
        cost: 100,
        prompt: "Use the reward",
      },
      redeemed_at: new Date().toISOString(),
    },
    onStale: "drop" as const,
    maxAgeMs: 60_000,
  };
};

/**
 * A stand-in for the Ballast cloud gateway: pairing claim, machine-authorized
 * token/reconcile/Helix routes, and a relay WebSocket that can push a Twitch
 * redemption envelope.
 */
export const startMockCloudServer = async (
  options: MockCloudOptions = {},
): Promise<MockCloudServer> => {
  const twitchUserId = options.twitchUserId ?? "1337";
  const login = options.login ?? "streamer";
  const displayName = options.displayName ?? "Streamer";
  const connectionId = options.connectionId ?? "conn-1";
  const machineId = options.machineId ?? "m_1";
  const machineToken = options.machineToken ?? "blst_m_mock";
  const scopes = options.scopes ?? ["channel:read:redemptions"];

  const stream: RelayStreamRef = { _tag: "twitch", connectionId };
  const reconciled: Array<ReconcileSubscriptionsRequest> = [];
  const relayConnections: Array<MockRelayConnection> = [];
  const sockets = new Set<WebSocket>();
  const entries: Array<RelayServerMessage> = [];
  let head = 0;
  let failConnections = false;

  const publish = (message: RelayServerMessage): void => {
    entries.push(message);
    if (entries.length > 1_000) entries.shift();
    const encoded = JSON.stringify(message);
    for (const socket of sockets) {
      if (socket.readyState === socket.OPEN) socket.send(encoded);
    }
  };

  const authorized = (request: IncomingMessage): boolean => {
    const header = request.headers.authorization;
    return header === "Bearer " + machineToken;
  };

  const http: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const body = await readBody(request);

      // RFC 8628 device authorization: the mock approves immediately.
      if (request.method === "POST" && url.pathname === "/oauth2/device_authorization") {
        json(response, 200, {
          device_code: "demo-device-code",
          user_code: "DEMO-CODE",
          verification_uri: "http://" + request.headers.host + "/demo/authorize",
          verification_uri_complete: "http://" + request.headers.host + "/demo/authorize?code=DEMO-CODE",
          expires_in: 300,
          interval: 1,
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/oauth2/token") {
        const parsed: unknown =
          body.trim().length === 0
            ? undefined
            : body.trimStart().startsWith("{")
              ? JSON.parse(body)
              : Object.fromEntries(new URLSearchParams(body));
        const grantType = isRecord(parsed) ? parsed["grant_type"] : undefined;
        if (grantType === "authorization_pending") {
          json(response, 400, { error: "authorization_pending" });
          return;
        }
        json(response, 200, {
          access_token: machineToken,
          refresh_token: "demo-refresh-token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: scopes.join(" "),
          machine_id: machineId,
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/oauth2/revoke") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/account") {
        json(response, 200, { id: "usr_mock", login, displayName });
        return;
      }

      if (url.pathname === "/demo/redeem") {
        const title = url.searchParams.get("title") ?? "Hydrate";
        const seq = ++head;
        publish({
          _tag: "event",
          seq,
          envelope: envelope({ connectionId, title, twitchUserId }),
          stale: false,
        });
        json(response, 200, { sent: true, seq });
        return;
      }

      if (!authorized(request)) {
        json(response, 401, {
          error: { tag: "unauthorized", message: "Missing or invalid machine token" },
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/twitch/authorize") {
        json(response, 200, {
          url: "http://" + (request.headers.host ?? "127.0.0.1") + "/demo/twitch/connected",
          expiresAt: Date.now() + 10 * 60_000,
        });
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/connections") {
        if (failConnections) {
          json(response, 503, { error: { tag: "unavailable", message: "cloud offline" } });
          return;
        }
        json(response, 200, {
          connections: [
            {
              id: connectionId,
              twitchUserId,
              login,
              displayName,
              scopes,
              createdAt: Date.now(),
            },
          ],
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/tokens/twitch") {
        json(response, 200, {
          accessToken: "cloud-access-token",
          expiresAt: Date.now() + 3_600_000,
          scopes,
          twitchUserId,
          login,
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/api/twitch/subscriptions/reconcile"
      ) {
        const parsed: unknown = body.trim().length === 0 ? undefined : JSON.parse(body);
        if (!isRecord(parsed) || !Array.isArray(parsed["subscriptions"])) {
          json(response, 400, {
            error: { tag: "invalid_request", message: "Invalid reconcile body" },
          });
          return;
        }
        const specs: ReconcileSubscriptionsRequest = {
          connectionId:
            typeof parsed["connectionId"] === "string" ? parsed["connectionId"] : connectionId,
          subscriptions: parsed["subscriptions"].flatMap((spec: unknown) => {
            if (!isRecord(spec) || typeof spec["type"] !== "string") return [];
            const condition: Record<string, string> = {};
            if (isRecord(spec["condition"])) {
              for (const [key, value] of Object.entries(spec["condition"])) {
                if (typeof value === "string") condition[key] = value;
              }
            }
            return [
              {
                type: spec["type"],
                version: typeof spec["version"] === "number" ? spec["version"] : 1,
                condition,
                onStale: spec["onStale"] === "deliver" ? "deliver" : "drop",
                maxAgeMs: typeof spec["maxAgeMs"] === "number" ? spec["maxAgeMs"] : 60_000,
              },
            ];
          }),
        };
        reconciled.push(specs);
        const rows: Array<TwitchSubscription> = specs.subscriptions.map((spec, index) => ({
          id: "cloud-sub-" + (index + 1),
          providerSubscriptionId: "provider-sub-" + (index + 1),
          type: spec.type,
          version: spec.version,
          condition: spec.condition,
          status: "enabled",
          cost: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }));
        json(response, 200, {
          subscriptions: rows,
          totalCost: rows.length,
          maxCost: 10,
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/twitch/helix") {
        const parsed: unknown = body.trim().length === 0 ? undefined : JSON.parse(body);
        const path = isRecord(parsed) && typeof parsed["path"] === "string" ? parsed["path"] : "";
        const helixBody =
          path === "/helix/users"
            ? {
                data: [
                  {
                    id: twitchUserId,
                    login,
                    display_name: displayName,
                    type: "",
                    broadcaster_type: "",
                    description: "",
                    profile_image_url: "https://example.com/profile.png",
                    offline_image_url: "https://example.com/offline.png",
                    view_count: 0,
                    created_at: "2020-01-01T00:00:00Z",
                  },
                ],
              }
            : { data: [] };
        json(response, 200, { status: 200, body: helixBody, refreshed: false });
        return;
      }

      text(response, 404, "not found");
    })().catch((cause: unknown) => {
      text(response, 500, cause instanceof Error ? cause.message : String(cause));
    });
  });

  const wss = new WebSocketServer({ noServer: true });

  http.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const prefix = "/relay/twitch/";
    if (!url.pathname.startsWith(prefix)) {
      socket.destroy();
      return;
    }
    const header = request.headers.authorization;
    if (header !== "Bearer " + machineToken) {
      socket.destroy();
      return;
    }
    const requestedId = decodeURIComponent(url.pathname.slice(prefix.length));
    if (requestedId !== connectionId) {
      socket.destroy();
      return;
    }
    const rawAfter = url.searchParams.get("after");
    const after =
      rawAfter === null || !Number.isFinite(Number(rawAfter))
        ? undefined
        : Number(rawAfter);
    relayConnections.push({ url: url.pathname + url.search, after });
    wss.handleUpgrade(request, socket, head, (websocket) => {
      wss.emit("connection", websocket, after);
    });
  });

  wss.on("connection", (socket: WebSocket, after: number | undefined) => {
    const first = entries[0];
    const oldest = first?._tag === "event" ? first.seq : null;
    const gap =
      after !== undefined &&
      ((oldest === null && after < head) || (oldest !== null && after + 1 < oldest));
    socket.send(
      JSON.stringify({
        _tag: "hello",
        stream,
        serverTime: Date.now(),
        head,
        oldest,
        gap,
      } satisfies RelayServerMessage),
    );
    if (after !== undefined) {
      for (const entry of entries) {
        if (entry._tag === "event" && entry.seq > after) socket.send(JSON.stringify(entry));
      }
    }
    sockets.add(socket);
    socket.on("message", () => {
      // The only client message is `pong`; the mock has nothing to track.
    });
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", () => resolve());
  });

  const address = http.address();
  if (address === null || typeof address === "string") {
    throw new Error("Mock cloud did not bind a TCP port");
  }
  const url = "http://127.0.0.1:" + address.port;

  let closed = false;

  return {
    url,
    twitchUserId,
    connectionId,
    machineId,
    machineToken,
    reconciled: () => [...reconciled],
    setFailConnections: (fail) => {
      failConnections = fail;
    },
    relayConnections: () => [...relayConnections],
    emitRedemption: (title: string): boolean => {
      const seq = ++head;
      publish({
        _tag: "event",
        seq,
        envelope: envelope({ connectionId, title, twitchUserId }),
        stale: false,
      });
      return true;
    },
    dropRelay: () => {
      for (const socket of sockets) socket.terminate();
      sockets.clear();
    },
    close: async () => {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.terminate();
      sockets.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
};
