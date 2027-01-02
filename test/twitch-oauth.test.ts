import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import test from "node:test";

import { NodePath } from "@effect/platform-node";
import { Effect, Logger } from "effect";

import { preflightScript, runScript } from "@ballast/core";
import { makeTwitchCredential, twitchCredential } from "@ballast/twitch";
import { twitchAccountResource } from "../packages/twitch/src/resource.ts";
import { makeCredentialOAuthHost } from "../packages/cli/src/oauth/index.ts";

const helixFixture = new URL("./twitch-helix.fixture.ts", import.meta.url).pathname;

const tempStorePath = (): string =>
  join(mkdtempSync(join(tmpdir(), "ballast-oauth-")), "oauth.json");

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

const listen = (server: Server): Promise<string> =>
  new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("No TCP port"));
        return;
      }
      resolve("http://127.0.0.1:" + address.port);
    });
  });

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

const startHttpServer = (
  respond: (request: RecordedRequest, response: ServerResponse) => void,
): Promise<{ url: string; requests: Array<RecordedRequest>; server: Server }> => {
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
  return listen(server).then((url) => ({ url, requests, server }));
};

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const relayProviderPath = (provider: string): string => "/oauth/" + encodeURIComponent(provider);

/** Test double for the Blood OAuth service; the service itself has its own tests. */
const startMockRelay = (provider = "twitch.tv"): Promise<{
  url: string;
  server: Server;
  requests: Array<RecordedRequest>;
}> => {
  const requests: Array<RecordedRequest> = [];
  const base = relayProviderPath(provider);
  let redirectUri = "";
  let localState = "";
  const server = createServer((incoming, response) => {
    void readBody(incoming).then((body) => {
      const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
      requests.push({
        method: incoming.method ?? "GET",
        url: incoming.url ?? "/",
        headers: incoming.headers,
        body,
      });
      if (incoming.method === "GET" && url.pathname === base + "/authorize") {
        redirectUri = url.searchParams.get("redirect_uri") ?? "";
        localState = url.searchParams.get("state") ?? "";
        response.statusCode = 302;
        response.setHeader(
          "location",
          "https://id.twitch.tv/oauth2/authorize?" +
            new URLSearchParams({ state: "mock-provider-state" }),
        );
        response.end();
        return;
      }
      if (incoming.method === "GET" && url.pathname === base + "/callback") {
        const state = url.searchParams.get("state");
        if (state !== "mock-provider-state") {
          response.statusCode = 400;
          response.end("bad state");
          return;
        }
        const fields: Array<[string, string]> = [
          ["state", localState],
          ["access_token", "access-token-1"],
          ["refresh_token", "refresh-token-1"],
          ["expires_in", "1"],
          ["scope", "user:write:chat"],
          ["token_type", "bearer"],
        ];
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(
          '<!doctype html><form method="post" action="' +
            escapeHtml(redirectUri) +
            '">' +
            fields
              .map(
                ([name, value]) =>
                  '<input type="hidden" name="' +
                  escapeHtml(name) +
                  '" value="' +
                  escapeHtml(value) +
                  '">',
              )
              .join("") +
            '<script>document.forms[0].submit()</script></form>',
        );
        return;
      }
      if (incoming.method === "POST" && url.pathname === base + "/refresh") {
        const parsed = JSON.parse(body) as { refresh_token?: string };
        if (parsed.refresh_token !== "refresh-token-1") {
          response.statusCode = 400;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            access_token: "access-token-2",
            refresh_token: "refresh-token-2",
            expires_in: 3600,
            scope: "user:write:chat",
            token_type: "bearer",
          }),
        );
        return;
      }
      response.statusCode = 404;
      response.end("not found");
    });
  });
  return listen(server).then((url) => ({ url, server, requests }));
};

const captureLogger = () => {
  const logs: Array<string> = [];
  const logger = Logger.make((options) => {
    logs.push(JSON.stringify(options.message));
  });
  return { logs, layer: Logger.layer([logger]) };
};

/** Simulate a browser following authorize -> provider callback -> localhost form POST. */
const simulateBrowser =
  (origin: string, openedUrls: Array<string>, provider = "twitch.tv") =>
  (url: string) =>
  Effect.tryPromise({
    try: async () => {
      openedUrls.push(url);
      const authorize = await fetch(url, { redirect: "manual" });
      if (authorize.status !== 302) {
        throw new Error("Expected relay authorize redirect, got " + authorize.status);
      }
      const providerUrl = new URL(authorize.headers.get("location") ?? "");
      const providerState = providerUrl.searchParams.get("state");
      if (providerState === null) throw new Error("Missing provider state");
      const callbackUrl =
        origin +
        relayProviderPath(provider) +
        "/callback?" +
        new URLSearchParams({ code: "code-1", state: providerState }).toString();
      const callback = await fetch(callbackUrl);
      const html = await callback.text();
      const action = /<form method="post" action="([^"]+)">/.exec(html)?.[1];
      if (action === undefined) throw new Error("Missing local callback form: " + html.slice(0, 200));
      const fields: Array<[string, string]> = [];
      for (const match of html.matchAll(
        /<input type="hidden" name="([^"]+)" value="([^"]*)">/g,
      )) {
        fields.push([match[1]!, match[2]!]);
      }
      const posted = await fetch(action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      });
      if (posted.status !== 200) {
        throw new Error("Localhost callback failed with " + posted.status);
      }
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

test("twitch oauth auth runs the relay flow, keeps tokens in memory and refreshes via the relay", async () => {
  const relayServer = await startMockRelay();
  let staleTokenSeen = false;
  const helixServer = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/validate") {
      response.end(
        JSON.stringify({
          client_id: "cloud-client",
          login: "streamer",
          user_id: "53168490",
          scopes: ["user:write:chat"],
          expires_in: 3600,
        }),
      );
      return;
    }
    if (request.method === "GET" && request.url === "/users?login=twitchdev") {
      if (request.headers["authorization"] === "Bearer access-token-1") staleTokenSeen = true;
      response.end(
        JSON.stringify({
          data: [
            {
              id: "53168490",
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

  const openedUrls: Array<string> = [];
  const resources = [twitchAccountResource];
  try {
    const { logs, layer } = captureLogger();
    await Effect.runPromise(
      runScript(
        helixFixture,
        resources,
        {
          credentials: {
            twitch: {
              oauth: "twitch.tv",
              serviceUrl: relayServer.url,
              validateUrl: helixServer.url + "/validate",
            },
          },
          resources: {
            broadcaster: {
              auth: {
                type: "accessToken",
                accessToken: "{credential:twitch.accessToken}",
              },
              helixUrl: helixServer.url,
              validateUrl: helixServer.url + "/validate",
            },
          },
        },
        {
          credentials: [makeTwitchCredential()],
          oauthHost: makeCredentialOAuthHost({
            openUrl: simulateBrowser(relayServer.url, openedUrls),
            storePath: tempStorePath(),
          }),
        },
      ).pipe(Effect.provide(NodePath.layer), Effect.provide(layer)),
    );

    assert.ok(logs.some((log) => log.includes("sent:msg-1:twitchdev")), logs.join("\n"));
    const opened = new URL(openedUrls[0] ?? "");
    assert.equal(opened.origin + opened.pathname, relayServer.url + "/oauth/twitch.tv/authorize");
    assert.equal(opened.searchParams.get("scope"), "user:write:chat");
    assert.equal(opened.searchParams.get("force_verify"), "true");
    assert.ok((opened.searchParams.get("state") ?? "").length > 0);
    assert.match(opened.searchParams.get("redirect_uri") ?? "", /^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    const authorize = relayServer.requests.find((request) => request.url.startsWith("/oauth/twitch.tv/authorize"));
    assert.ok(authorize);
    assert.equal(new URL(authorize.url, "http://x").searchParams.get("scope"), "user:write:chat");
    const callback = relayServer.requests.find((request) => request.url.startsWith("/oauth/twitch.tv/callback"));
    assert.ok(callback);
    assert.equal(new URL(callback.url, "http://x").searchParams.get("code"), "code-1");
    assert.equal(new URL(callback.url, "http://x").searchParams.get("state"), "mock-provider-state");
    const refresh = relayServer.requests.find((request) => request.url === "/oauth/twitch.tv/refresh");
    assert.ok(refresh);
    assert.deepEqual(JSON.parse(refresh.body), { refresh_token: "refresh-token-1" });

    const validate = helixServer.requests.find((request) => request.url === "/validate");
    assert.ok(validate);
    assert.equal(validate.headers["authorization"], "OAuth access-token-1");
    const users = helixServer.requests.find((request) => request.url.startsWith("/users"));
    assert.ok(users);
    assert.equal(staleTokenSeen, false);
    assert.equal(users.headers["authorization"], "Bearer access-token-2");
    assert.equal(users.headers["client-id"], "cloud-client");
    const sent = helixServer.requests.find((request) => request.url === "/chat/messages");
    assert.ok(sent);
    assert.equal(sent.headers["authorization"], "Bearer access-token-2");
  } finally {
    await closeServer(helixServer.server);
    await closeServer(relayServer.server);
  }
});

test("twitch credential-backed accessToken preflights through oauth without connecting resources", async () => {
  const relayServer = await startMockRelay();
  const validateServer = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/validate") {
      response.end(
        JSON.stringify({
          client_id: "cloud-client",
          login: "streamer",
          user_id: "53168490",
          scopes: ["user:write:chat"],
          expires_in: 3600,
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not Found", status: 404, message: "missing" }));
  });
  const openedUrls: Array<string> = [];
  try {
    const report = await Effect.runPromise(
      preflightScript(
        helixFixture,
        [twitchAccountResource],
        {
          credentials: {
            twitch: {
              oauth: "twitch.tv",
              serviceUrl: relayServer.url,
              validateUrl: validateServer.url + "/validate",
            },
          },
          resources: {
            broadcaster: {
              auth: {
                type: "accessToken",
                accessToken: "{credential:twitch.accessToken}",
              },
              validateUrl: validateServer.url + "/validate",
            },
          },
        },
        {
          credentials: [makeTwitchCredential()],
          oauthHost: makeCredentialOAuthHost({
            openUrl: simulateBrowser(relayServer.url, openedUrls),
            storePath: tempStorePath(),
          }),
        },
      ).pipe(Effect.provide(NodePath.layer)),
    );
    assert.deepEqual(report.credentials, [{ id: "twitch", oauth: "twitch.tv", ok: true }]);
    assert.deepEqual(report.resources, [{ id: "broadcaster", kind: "twitch.account", ok: true }]);
    assert.equal(openedUrls.length, 1);
    assert.ok(relayServer.requests.some((request) => request.url === "/oauth/twitch.tv/refresh"));
    assert.ok(validateServer.requests.some((request) => request.url === "/validate"));
    assert.equal(
      validateServer.requests.some((request) => request.url.startsWith("/users")),
      false,
    );
  } finally {
    await closeServer(validateServer.server);
    await closeServer(relayServer.server);
  }
});

test("twitch credential subpath is sent to the relay as part of the provider id", async () => {
  const relayServer = await startMockRelay("twitch.tv/bot");
  const validateServer = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/validate") {
      response.end(
        JSON.stringify({
          client_id: "cloud-client",
          login: "streamer",
          user_id: "53168490",
          scopes: ["user:write:chat"],
          expires_in: 3600,
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not Found", status: 404, message: "missing" }));
  });
  const openedUrls: Array<string> = [];
  try {
    const report = await Effect.runPromise(
      preflightScript(
        helixFixture,
        [twitchAccountResource],
        {
          credentials: {
            bot: {
              oauth: "twitch.tv/bot",
              serviceUrl: relayServer.url,
              validateUrl: validateServer.url + "/validate",
            },
          },
          resources: {
            broadcaster: {
              auth: {
                type: "accessToken",
                accessToken: "{credential:bot.accessToken}",
              },
              validateUrl: validateServer.url + "/validate",
            },
          },
        },
        {
          credentials: [makeTwitchCredential()],
          oauthHost: makeCredentialOAuthHost({
            openUrl: simulateBrowser(relayServer.url, openedUrls, "twitch.tv/bot"),
            storePath: tempStorePath(),
          }),
        },
      ).pipe(Effect.provide(NodePath.layer)),
    );
    assert.deepEqual(report.credentials, [
      { id: "bot", oauth: "twitch.tv/bot", ok: true },
    ]);
    const opened = new URL(openedUrls[0] ?? "");
    assert.equal(
      opened.origin + opened.pathname,
      relayServer.url + "/oauth/twitch.tv%2Fbot/authorize",
    );
    assert.ok(relayServer.requests.some((request) => request.url === "/oauth/twitch.tv%2Fbot/refresh"));
  } finally {
    await closeServer(validateServer.server);
    await closeServer(relayServer.server);
  }
});

test("twitch preflight rejects an undeclared credential before authorizing", async () => {
  const undeclared = await Effect.runPromise(
    preflightScript(
      helixFixture,
      [twitchAccountResource],
      {
        resources: {
          broadcaster: {
            auth: {
              type: "accessToken",
              accessToken: "{credential:twitch.accessToken}",
            },
          },
        },
      },
      { credentials: [twitchCredential] },
    ).pipe(Effect.provide(NodePath.layer)),
  );
  assert.equal(undeclared.resources[0]?.ok, false);
  assert.match(undeclared.resources[0]?.error ?? "", /Credential "twitch" is not declared/);
});
test("twitch oauth reuses a valid stored authorization automatically", async () => {
  const relayServer = await startMockRelay();
  const validateServer = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/validate") {
      response.end(
        JSON.stringify({
          client_id: "cloud-client",
          login: "streamer",
          user_id: "53168490",
          scopes: ["user:write:chat"],
          expires_in: 3600,
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not Found", status: 404, message: "missing" }));
  });
  const storePath = tempStorePath();
  const config = {
    credentials: {
      twitch: {
        oauth: "twitch.tv",
        serviceUrl: relayServer.url,
        validateUrl: validateServer.url + "/validate",
      },
    },
    resources: {
      broadcaster: {
        auth: {
          type: "accessToken",
          accessToken: "{credential:twitch.accessToken}",
        },
        validateUrl: validateServer.url + "/validate",
      },
    },
  };
  const authorizeCount = () =>
    relayServer.requests.filter((request) => request.url.startsWith("/oauth/twitch.tv/authorize")).length;
  try {
    const firstOpened: Array<string> = [];
    const first = await Effect.runPromise(
      preflightScript(helixFixture, [twitchAccountResource], config, {
        credentials: [makeTwitchCredential()],
        oauthHost: makeCredentialOAuthHost({
          openUrl: simulateBrowser(relayServer.url, firstOpened),
          storePath,
        }),
      }).pipe(Effect.provide(NodePath.layer)),
    );
    assert.equal(first.credentials[0]?.ok, true);
    assert.equal(firstOpened.length, 1);
    assert.equal(authorizeCount(), 1);

    const second = await Effect.runPromise(
      preflightScript(helixFixture, [twitchAccountResource], config, {
        credentials: [makeTwitchCredential()],
        oauthHost: makeCredentialOAuthHost({
          storePath,
          openUrl: () => Effect.fail(new Error("browser should not open")),
        }),
      }).pipe(Effect.provide(NodePath.layer)),
    );
    assert.equal(second.credentials[0]?.ok, true);
    assert.equal(authorizeCount(), 1);
  } finally {
    await closeServer(validateServer.server);
    await closeServer(relayServer.server);
  }
});

test("stored twitch authorization missing required scopes requires re-authorization", async () => {
  const relayServer = await startMockRelay();
  const validateServer = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/validate") {
      const scopes =
        request.headers.authorization === "OAuth stored-token"
          ? ["user:read:chat"]
          : ["user:write:chat"];
      response.end(
        JSON.stringify({
          client_id: "cloud-client",
          login: "streamer",
          user_id: "53168490",
          scopes,
          expires_in: 3600,
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not Found", status: 404, message: "missing" }));
  });
  const storePath = tempStorePath();
  writeFileSync(
    storePath,
    JSON.stringify({
      version: 1,
      authorizations: {
        "twitch.tv": {
          oauth: "twitch.tv",
          serviceUrl: relayServer.url,
          accessToken: "stored-token",
          refreshToken: "refresh-token-1",
          expiresAt: Date.now() + 3_600_000,
          tokenType: "bearer",
          scopes: ["user:read:chat"],
          clientId: "cloud-client",
          userId: "53168490",
          login: "streamer",
        },
      },
    }),
  );
  const openedUrls: Array<string> = [];
  try {
    const report = await Effect.runPromise(
      preflightScript(
        helixFixture,
        [twitchAccountResource],
        {
          credentials: {
            twitch: {
              oauth: "twitch.tv",
              serviceUrl: relayServer.url,
              validateUrl: validateServer.url + "/validate",
            },
          },
          resources: {
            broadcaster: {
              auth: {
                type: "accessToken",
                accessToken: "{credential:twitch.accessToken}",
              },
              validateUrl: validateServer.url + "/validate",
            },
          },
        },
        {
          credentials: [makeTwitchCredential()],
          oauthHost: makeCredentialOAuthHost({
            storePath,
            openUrl: simulateBrowser(relayServer.url, openedUrls),
          }),
        },
      ).pipe(Effect.provide(NodePath.layer)),
    );
    assert.equal(report.credentials[0]?.ok, true);
    assert.equal(openedUrls.length, 1);
    assert.match(
      openedUrls[0] ?? "",
      /\/oauth\/twitch\.tv\/authorize\?.*scope=user%3Awrite%3Achat/,
    );
  } finally {
    await closeServer(validateServer.server);
    await closeServer(relayServer.server);
  }
});

test("fresh twitch authorization missing required scopes fails the credential", async () => {
  const relayServer = await startMockRelay();
  const validateServer = await startHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/validate") {
      response.end(
        JSON.stringify({
          client_id: "cloud-client",
          login: "streamer",
          user_id: "53168490",
          scopes: [],
          expires_in: 3600,
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "Not Found", status: 404, message: "missing" }));
  });
  const openedUrls: Array<string> = [];
  try {
    const report = await Effect.runPromise(
      preflightScript(
        helixFixture,
        [twitchAccountResource],
        {
          credentials: {
            twitch: {
              oauth: "twitch.tv",
              serviceUrl: relayServer.url,
              validateUrl: validateServer.url + "/validate",
            },
          },
          resources: {
            broadcaster: {
              auth: {
                type: "accessToken",
                accessToken: "{credential:twitch.accessToken}",
              },
              validateUrl: validateServer.url + "/validate",
            },
          },
        },
        {
          credentials: [makeTwitchCredential()],
          oauthHost: makeCredentialOAuthHost({
            storePath: tempStorePath(),
            openUrl: simulateBrowser(relayServer.url, openedUrls),
          }),
        },
      ).pipe(Effect.provide(NodePath.layer)),
    );
    assert.equal(report.credentials[0]?.ok, false);
    assert.match(report.credentials[0]?.error ?? "", /missing scopes/);
    assert.match(report.credentials[0]?.error ?? "", /re-authorization required/);
    assert.ok(report.resources.every((result) => !result.ok));
  } finally {
    await closeServer(validateServer.server);
    await closeServer(relayServer.server);
  }
});

const twitchOfflineConfig = (relayUrl: string, validateUrl: string) => ({
  credentials: {
    twitch: {
      oauth: "twitch.tv",
      serviceUrl: relayUrl,
      validateUrl,
    },
  },
  resources: {
    broadcaster: {
      auth: {
        type: "accessToken",
        accessToken: "{credential:twitch.accessToken}",
      },
      validateUrl,
    },
  },
});

const storedTwitchAuthorization = (overrides: Record<string, unknown> = {}) => ({
  oauth: "twitch.tv",
  serviceUrl: "http://127.0.0.1:1",
  accessToken: "stored-token",
  refreshToken: "refresh-token-1",
  expiresAt: Date.now() + 3_600_000,
  tokenType: "bearer",
  scopes: ["user:write:chat"],
  clientId: "cloud-client",
  userId: "53168490",
  login: "streamer",
  ...overrides,
});

const writeStoredAuthorization = (
  storePath: string,
  authorization: Record<string, unknown> | undefined,
): void => {
  writeFileSync(
    storePath,
    JSON.stringify({
      version: 1,
      authorizations: authorization === undefined ? {} : { "twitch.tv": authorization },
    }),
  );
};

test("twitch offline preflight validates a stored token locally without network requests", async () => {
  const relayServer = await startMockRelay();
  const validateServer = await startHttpServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({}));
  });
  const storePath = tempStorePath();
  writeStoredAuthorization(storePath, storedTwitchAuthorization());
  try {
    const report = await Effect.runPromise(
      preflightScript(
        helixFixture,
        [twitchAccountResource],
        twitchOfflineConfig(relayServer.url, validateServer.url + "/validate"),
        {
          mode: "check",
          credentials: [makeTwitchCredential()],
          oauthHost: makeCredentialOAuthHost({
            storePath,
            openUrl: () => Effect.fail(new Error("browser should not open")),
          }),
        },
      ).pipe(Effect.provide(NodePath.layer)),
    );
    assert.deepEqual(report.credentials, [{ id: "twitch", oauth: "twitch.tv", ok: true }]);
    assert.deepEqual(report.resources, [
      { id: "broadcaster", kind: "twitch.account", ok: true },
    ]);
    assert.equal(relayServer.requests.length, 0);
    assert.equal(validateServer.requests.length, 0);
  } finally {
    await closeServer(validateServer.server);
    await closeServer(relayServer.server);
  }
});

test("twitch offline preflight rejects missing, expired, or under-scoped stored tokens without network", async () => {
  const relayServer = await startMockRelay();
  const validateServer = await startHttpServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({}));
  });
  try {
    const cases: Array<{
      readonly authorization: Record<string, unknown> | undefined;
      readonly pattern: RegExp;
    }> = [
      { authorization: undefined, pattern: /No stored Twitch authorization/ },
      {
        authorization: storedTwitchAuthorization({ expiresAt: Date.now() - 1_000 }),
        pattern: /expired/,
      },
      {
        authorization: storedTwitchAuthorization({ scopes: ["user:read:chat"] }),
        pattern: /missing scopes/,
      },
    ];
    for (const entry of cases) {
      const storePath = tempStorePath();
      writeStoredAuthorization(storePath, entry.authorization);
      const report = await Effect.runPromise(
        preflightScript(
          helixFixture,
          [twitchAccountResource],
          twitchOfflineConfig(relayServer.url, validateServer.url + "/validate"),
          {
            mode: "check",
            credentials: [makeTwitchCredential()],
            oauthHost: makeCredentialOAuthHost({
              storePath,
              openUrl: () => Effect.fail(new Error("browser should not open")),
            }),
          },
        ).pipe(Effect.provide(NodePath.layer)),
      );
      assert.equal(report.credentials[0]?.ok, false);
      assert.match(report.credentials[0]?.error ?? "", entry.pattern);
      assert.ok(report.resources.every((result) => !result.ok));
    }
    assert.equal(relayServer.requests.length, 0);
    assert.equal(validateServer.requests.length, 0);
  } finally {
    await closeServer(validateServer.server);
    await closeServer(relayServer.server);
  }
});

