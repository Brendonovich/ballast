import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { Effect, Queue, Schema } from "effect";
import type * as Duration from "effect/Duration";
import { HttpClient, HttpClientRequest } from "effect/http";

/** Default Ballast OAuth relay origin; override with credential serviceUrl or BALLAST_OAUTH_URL. */
export const DEFAULT_OAUTH_SERVICE_URL = "https://ballast-oauth.brendonovich.workers.dev";

export interface RelayToken {
  readonly accessToken: string;
  readonly refreshToken: string | undefined;
  readonly expiresIn: number;
  readonly scopes: ReadonlyArray<string>;
  readonly tokenType: string | undefined;
}

export interface AuthorizeViaRelayOptions {
  /** Relay provider id: normalized OAuth domain[/subpath], for example "example.com/provider". */
  readonly provider: string;
  readonly serviceUrl: string;
  readonly scopes: ReadonlyArray<string>;
  readonly timeout?: Duration.Input;
  /** Injectable for tests; defaults to opening the system browser. */
  readonly openUrl?: (url: string) => Effect.Effect<void, Error>;
  readonly callbackHost?: string;
  readonly callbackPort?: number;
}

type CallbackMessage =
  | { readonly _tag: "authorized"; readonly token: RelayToken }
  | { readonly _tag: "failed"; readonly reason: string };

const successHtml = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Connected</title></head>
  <body style="font-family: system-ui, sans-serif; padding: 2rem">
    <h1>Connected</h1>
    <p>You can close this tab and return to Ballast.</p>
  </body>
</html>`;

const failureHtml = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Authorization failed</title></head>
  <body style="font-family: system-ui, sans-serif; padding: 2rem">
    <h1>Authorization failed</h1>
    <p>Return to Ballast and try again.</p>
  </body>
</html>`;

const respondHtml = (response: ServerResponse, status: number, body: string): void => {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  response.end(body);
};

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error("Authorization callback body is too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const openSystemBrowser = (url: string): Effect.Effect<void, Error> =>
  Effect.sync(() => {
    if (process.env.BALLAST_NO_BROWSER === "1" || process.env.CI === "1") return;
    const command =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    try {
      const child = spawn(command, args, { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
    } catch {
      // The authorize URL is logged, so the user can open it manually.
    }
  });

const parseRelayToken = (params: URLSearchParams): RelayToken => {
  const accessToken = params.get("access_token") ?? "";
  if (accessToken.length === 0) throw new Error("Authorization callback did not include an access token");
  const expiresInValue = params.get("expires_in") ?? "";
  const expiresIn = Number(expiresInValue);
  if (expiresInValue === "" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error("Authorization callback did not include a valid token expiry");
  }
  const refreshToken = params.get("refresh_token") ?? undefined;
  const tokenType = params.get("token_type") ?? undefined;
  return {
    accessToken,
    refreshToken: refreshToken === undefined || refreshToken.length === 0 ? undefined : refreshToken,
    expiresIn,
    scopes: (params.get("scope") ?? "").split(/\s+/).filter((scope) => scope.length > 0),
    tokenType: tokenType === undefined || tokenType.length === 0 ? undefined : tokenType,
  };
};

/**
 * Start a loopback callback server, open the relay authorize URL, and wait for
 * the relay to POST the tokens (or an error) back to the localhost server.
 * Nothing is persisted; the returned token pair lives in memory only.
 */
export const authorizeViaRelay = (
  options: AuthorizeViaRelayOptions,
): Effect.Effect<RelayToken, Error, import("effect/Scope").Scope> =>
  Effect.gen(function* () {
    const host = options.callbackHost ?? "127.0.0.1";
    const requestedPort = options.callbackPort ?? 0;
    const provider = options.provider;
    const state = randomBytes(24).toString("base64url");
    const results = yield* Queue.unbounded<CallbackMessage>();
    let settled = false;

    const settle = (message: CallbackMessage): void => {
      if (settled) return;
      settled = true;
      Queue.offerUnsafe(results, message);
    };

    const handleRequest = (request: IncomingMessage, response: ServerResponse): void => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://" + host);
        if (url.pathname !== "/callback") {
          respondHtml(response, 404, "<!doctype html><p>Not found</p>");
          return;
        }
        let params: URLSearchParams;
        if (request.method === "POST") {
          try {
            params = new URLSearchParams(await readBody(request));
          } catch (error) {
            respondHtml(response, 400, failureHtml);
            settle({
              _tag: "failed",
              reason: error instanceof Error ? error.message : String(error),
            });
            return;
          }
        } else {
          params = url.searchParams;
        }
        if (params.get("state") !== state) {
          respondHtml(response, 400, failureHtml);
          settle({ _tag: "failed", reason: "Authorization callback state did not match" });
          return;
        }
        const error = params.get("error");
        if (error !== null && error.length > 0) {
          respondHtml(response, 400, failureHtml);
          settle({
            _tag: "failed",
            reason: params.get("error_description") ?? error,
          });
          return;
        }
        let token: RelayToken;
        try {
          token = parseRelayToken(params);
        } catch (cause) {
          respondHtml(response, 400, failureHtml);
          settle({
            _tag: "failed",
            reason: cause instanceof Error ? cause.message : String(cause),
          });
          return;
        }
        respondHtml(response, 200, successHtml);
        settle({ _tag: "authorized", token });
      })();
    };

    const server = yield* Effect.acquireRelease(
      Effect.callback<Server, Error>((resume) => {
        const started = createServer(handleRequest);
        const onError = (cause: Error) =>
          resume(
            Effect.fail(
              new Error(
                cause.message.includes("EADDRINUSE")
                  ? "Authorization callback port is already in use: " + cause.message
                  : "Could not start the authorization callback server: " + cause.message,
              ),
            ),
          );
        started.once("error", onError);
        started.listen(requestedPort, host, () => {
          started.off("error", onError);
          resume(Effect.succeed(started));
        });
        return Effect.sync(() => {
          started.off("error", onError);
          if (started.listening) started.close();
        });
      }),
      (started) =>
        Effect.sync(() => {
          if (started.listening) started.close();
        }),
    );
    const address = server.address();
    if (address === null || typeof address === "string") {
      return yield* Effect.fail(new Error("The authorization callback server did not report a TCP port"));
    }
    const redirectUri = "http://" + host + ":" + address.port + "/callback";
    const origin = options.serviceUrl.replace(/\/+$/, "");
    const authorizeUrl = new URL(origin + "/oauth/" + encodeURIComponent(provider) + "/authorize");
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("state", state);
    authorizeUrl.searchParams.set("force_verify", "true");
    if (options.scopes.length > 0) {
      authorizeUrl.searchParams.set("scope", options.scopes.join(" "));
    }

    yield* Effect.log("Authorize " + provider + ": " + authorizeUrl.toString());
    const open = options.openUrl ?? openSystemBrowser;
    yield* open(authorizeUrl.toString());

    return yield* Queue.take(results).pipe(
      Effect.timeoutOrElse({
        duration: options.timeout ?? "5 minutes",
        orElse: () =>
          Effect.fail(
            new Error("Timed out waiting for the " + provider + " authorization callback"),
          ),
      }),
      Effect.flatMap((message) =>
        message._tag === "failed"
          ? Effect.fail(new Error(message.reason))
          : Effect.succeed(message.token),
      ),
    );
  });

const RefreshResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optional(Schema.String),
  expires_in: Schema.Number,
  scope: Schema.optional(Schema.String),
  token_type: Schema.optional(Schema.String),
});

const RefreshErrorResponse = Schema.Struct({
  error: Schema.optional(Schema.String),
  error_description: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
});

/** Refresh a relay token through the stateless cloud service. */
export const refreshRelayToken = (options: {
  readonly http: HttpClient.HttpClient;
  readonly serviceUrl: string;
  readonly provider: string;
  readonly refreshToken: string;
}): Effect.Effect<RelayToken, Error> =>
  Effect.gen(function* () {
    const url =
      options.serviceUrl.replace(/\/+$/, "") +
      "/oauth/" +
      encodeURIComponent(options.provider) +
      "/refresh";
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeader("Accept", "application/json"),
      HttpClientRequest.setHeader("Content-Type", "application/json"),
      HttpClientRequest.bodyJsonUnsafe({ refresh_token: options.refreshToken }),
    );
    const response = yield* options.http.execute(request).pipe(
      Effect.mapError(
        (cause) =>
          new Error(
            "Could not reach the Ballast OAuth service: " + cause.message,
          ),
      ),
    );
    const body = yield* response.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (response.status < 200 || response.status >= 300) {
      const parsed = Schema.decodeUnknownOption(RefreshErrorResponse)(body);
      const reason =
        parsed._tag === "Some"
          ? (parsed.value.error_description ?? parsed.value.message ?? parsed.value.error)
          : undefined;
      return yield* Effect.fail(
        new Error(
          reason !== undefined && reason.length > 0
            ? reason
            : "The Ballast OAuth service returned " + response.status,
        ),
      );
    }
    const decoded = yield* Schema.decodeUnknownEffect(RefreshResponse)(body).pipe(
      Effect.mapError(
        (cause) =>
          new Error(
            "The Ballast OAuth service returned an invalid token response: " + cause.message,
          ),
      ),
    );
    return {
      accessToken: decoded.access_token,
      refreshToken: decoded.refresh_token,
      expiresIn: decoded.expires_in,
      scopes: (decoded.scope ?? "").split(/\s+/).filter((scope) => scope.length > 0),
      tokenType: decoded.token_type,
    };
  });
