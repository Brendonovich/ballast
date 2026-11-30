import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { AGENT_NAME, hostAllowed, originAllowed, serviceOrigin, tokenEquals } from "./config.ts";
import type { LifecycleService } from "./lifecycle.ts";
import { fileExists } from "./fs.ts";
import { SESSION_TTL_SECONDS, issueSession, sessionCookieName, verifySession } from "./session.ts";

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const PLACEHOLDER = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ballast</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:3rem auto;max-width:40rem;padding:0 1.5rem;color:#222}code{background:#f2f2f2;padding:.1rem .3rem;border-radius:.25rem}</style>
</head>
<body><h1>Ballast</h1><p>The service is running, but the web UI has not been built yet.</p><p>Run <code>pnpm --filter @ballast/web build</code> and restart the service, or pass <code>--web-dir</code>.</p></body>
</html>`;

const authorized = (
  request: HttpServerRequest.HttpServerRequest,
  token: string,
  devToken: string | undefined,
  dev: boolean,
  sessionKey: string,
  port: number,
): boolean => {
  const header = request.headers["authorization"];
  if (header !== undefined) {
    const value = Array.isArray(header) ? header[0] : header;
    if (value !== undefined && value.startsWith("Bearer ")) {
      const candidate = value.slice("Bearer ".length);
      if (tokenEquals(candidate, token)) return true;
      if (dev && devToken !== undefined && tokenEquals(candidate, devToken)) return true;
    }
  }
  // A signed session outlives the per-run token (and the browser).
  const cookie = request.cookies[sessionCookieName(port)];
  if (cookie !== undefined && verifySession(sessionKey, cookie)) return true;
  if (cookie !== undefined && tokenEquals(cookie, token)) return true;
  if (dev && devToken !== undefined && cookie !== undefined && tokenEquals(cookie, devToken)) {
    return true;
  }
  return false;
};

const pathOf = (request: HttpServerRequest.HttpServerRequest): { pathname: string; url: URL } => {
  const url = new URL(request.url, "http://127.0.0.1");
  return { pathname: url.pathname, url };
};

const unauthorized = () =>
  HttpServerResponse.text("Unauthorized\n", {
    status: 401,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

const forbidden = () =>
  HttpServerResponse.text("Forbidden\n", {
    status: 403,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });

const contentType = (path: Path.Path, file: string): string =>
  MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";

const staticResponse = (
  webDir: string | undefined,
  pathname: string,
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (webDir === undefined) {
      return HttpServerResponse.text(PLACEHOLDER, {
        contentType: "text/html; charset=utf-8",
        headers: { "referrer-policy": "no-referrer" },
      });
    }
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const candidate = path.resolve(webDir, path.normalize(relative));
    const inside = path.relative(path.resolve(webDir), candidate);
    if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) {
      return HttpServerResponse.text("Not found\n", { status: 404 });
    }
    const exists = yield* fileExists(candidate).pipe(
      Effect.catch(() => Effect.succeed(false)),
    );
    let file = candidate;
    if (!exists) {
      if (relative !== "index.html" && path.extname(relative) !== "") {
        return HttpServerResponse.text("Not found\n", { status: 404 });
      }
      file = path.join(webDir, "index.html");
    }
    const content = yield* fs.readFile(file).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (content === undefined) {
      return HttpServerResponse.text(PLACEHOLDER, {
        contentType: "text/html; charset=utf-8",
        headers: { "referrer-policy": "no-referrer" },
      });
    }
    return HttpServerResponse.uint8Array(content, {
      headers: {
        "content-type": contentType(path, file),
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  });

export interface HttpRoutesOptions {
  readonly token: string;
  /** Persistent secret that signs browser sessions; survives restarts. */
  readonly sessionKey: string;
  /** Interface the server bound; its origin is admitted in addition to loopback. */
  readonly host: string;
  readonly dev: boolean;
  readonly devToken: string | undefined;
  /** Reverse-proxy origins whose hosts are accepted in Host and Origin (BALLAST_TRUSTED_ORIGINS). */
  readonly trustedOrigins: ReadonlyArray<string>;
  readonly port: Ref.Ref<number>;
  readonly webDir: string | undefined;
  readonly startedAt: number;
  readonly version: string;
  readonly pid: number;
  readonly health: () => Effect.Effect<Record<string, unknown>>;
}

export const registerHttpRoutes = (
  router: HttpRouter.HttpRouter,
  options: HttpRoutesOptions,
  lifecycle: LifecycleService,
) =>
  Effect.gen(function* () {
    yield* router.addGlobalMiddleware((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const port = yield* Ref.get(options.port);
        // Binding beyond loopback is an explicit opt-in: admit exactly the
        // address that was bound, never whatever Host or Origin a client sends.
        const trustedOrigins = [...options.trustedOrigins, serviceOrigin(options.host, port)];
        const host = request.headers["host"];
        if (
          !hostAllowed(
            Array.isArray(host) ? host[0] : host,
            port,
            options.dev,
            trustedOrigins,
          )
        ) {
          return forbidden();
        }
        const origin = request.headers["origin"];
        if (
          !originAllowed(
            Array.isArray(origin) ? origin[0] : origin,
            port,
            options.dev,
            trustedOrigins,
          )
        ) {
          return forbidden();
        }
        const { pathname, url } = pathOf(request);
        if (pathname === "/health") return yield* effect;
        const queryToken = url.searchParams.get("token");
        if (
          (pathname === "/" || pathname === "/auth") &&
          queryToken !== null
        ) {
          if (!tokenEquals(queryToken, options.token)) return unauthorized();
          const response = HttpServerResponse.redirect("/");
          return yield* HttpServerResponse.setCookie(
            response,
            sessionCookieName(port),
            issueSession(options.sessionKey),
            {
              httpOnly: true,
              sameSite: "strict",
              path: "/",
              maxAge: Duration.seconds(SESSION_TTL_SECONDS),
            },
          ).pipe(Effect.orDie);
        }
        // The desktop main process uses the Node global WebSocket, which cannot
        // set an Authorization header. Scope the query-token form to the RPC
        // upgrade; the UI exchange and CLI keep cookies/headers.
        if (pathname === "/rpc" && queryToken !== null) {
          if (!tokenEquals(queryToken, options.token)) return unauthorized();
          return yield* effect;
        }
        if (
          !authorized(
            request,
            options.token,
            options.devToken,
            options.dev,
            options.sessionKey,
            port,
          )
        ) {
          return unauthorized();
        }
        return yield* effect;
      }),
    );

    yield* router.add("POST", "/shutdown", () =>
      Effect.gen(function* () {
        yield* Effect.forkDetach(
          Effect.sleep("100 millis").pipe(Effect.andThen(lifecycle.stop(0))),
        );
        return yield* HttpServerResponse.json({ ok: true }, { status: 202 }).pipe(Effect.orDie);
      }),
    );

    yield* router.add(
      "GET",
      "/health",
      Effect.gen(function* () {
        const body = yield* options.health();
        return yield* HttpServerResponse.json({
          ok: true,
          name: AGENT_NAME,
          version: options.version,
          apiVersion: 1,
          pid: options.pid,
          startedAt: options.startedAt,
          uptimeMs: Math.max(0, Date.now() - options.startedAt),
          ...body,
        }).pipe(Effect.orDie);
      }),
    );

    const serveStatic = (request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        const { pathname } = pathOf(request);
        return yield* staticResponse(options.webDir, pathname);
      });

    yield* router.add("GET", "/", serveStatic);
    yield* router.add("GET", "/auth", HttpServerResponse.redirect("/"));
    yield* router.add("GET", "/*", serveStatic);
  });
