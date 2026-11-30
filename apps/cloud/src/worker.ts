import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Twitch from "@brendonovich/alchemy-twitch";
import * as Alchemy from "alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Effect, Option, Result } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { FetchHttpClient } from "effect/http";

import { makeCloudApp, type CloudAppService } from "./app.ts";
import { BallastCloudWorker } from "./cloud-worker.ts";
import { loadCloudConfig } from "./config.ts";
import { makeD1CloudStore } from "./d1-store.ts";
import { HOOK_MAX_BODY_BYTES } from "./hooks.ts";
import type { HttpRequest, HttpResponse } from "./http.ts";
import { Relay, RelayLive } from "./relay/relay-do.ts";
import type { RelayGatewayService } from "./relay/gateway.ts";
import { BallastDatabase } from "./resources.ts";
import { SharesApi } from "@ballast/shares-api";
import { makeTokenVault } from "./secrets.ts";
import { makeTwitchApi } from "./twitch-api.ts";

const normalize = (
  request: Request,
  body: Uint8Array,
): HttpRequest => ({
  method: request.method,
  url: request.url,
  headers: Object.fromEntries(request.headers.entries()),
  body,
});

const toResponse = (response: HttpResponse): Response =>
  new Response(response.body ?? null, {
    status: response.status,
    ...(response.headers === undefined ? {} : { headers: response.headers }),
  });

const textResponse = (status: number, body: string): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.raw(new Response(body, { status }), { status });

class BodyTooLarge extends Error {}

const readCappedBody = (
  request: Request,
  limit: number,
): Effect.Effect<Uint8Array, BodyTooLarge> =>
  Effect.tryPromise({
    try: async () => {
      if (request.body === null) return new Uint8Array();
      const reader = request.body.getReader();
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        total += chunk.value.byteLength;
        if (total > limit) {
          await reader.cancel();
          throw new BodyTooLarge();
        }
        chunks.push(chunk.value);
      }
      const body = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return body;
    },
    catch: () => new BodyTooLarge(),
  });

export default BallastCloudWorker.make(
    {
      main: import.meta.url,
      dev: { port: Number(process.env.BALLAST_DEV_PORT ?? "1338"), strictPort: true },
    },
    Effect.gen(function* () {
    const configFor = yield* loadCloudConfig;
    // The URL this Worker is served at (workers.dev, a custom domain, or the
    // local dev server), for OAuth redirects, EventSub callbacks and hook URLs.
    const selfUrl = yield* Cloudflare.Worker.URL;
    const database = yield* Cloudflare.D1.QueryDatabase(BallastDatabase);
    const store = makeD1CloudStore(yield* database.raw);
    const relay = yield* Relay;
    const runtime = yield* RuntimeContext;
    const relayGateway: RelayGatewayService = {
      enqueueEvent: (streamId, envelope) =>
        relay
          .getByName(streamId)
          .enqueueEvent(envelope)
          .pipe(Effect.provideService(RuntimeContext, runtime)),
      notify: (streamId, message) =>
        relay
          .getByName(streamId)
          .notify(message)
          .pipe(Effect.provideService(RuntimeContext, runtime)),
      enqueueWebhook: (streamId, delivery, policy) =>
        relay
          .getByName(streamId)
          .enqueueWebhook(delivery, policy)
          .pipe(Effect.provideService(RuntimeContext, runtime)),
    };
    // Project sharing: the shares API Worker over a service binding.
    const shares = yield* Cloudflare.Workers.bindWorker(SharesApi);

    // One app-wide conduit. Its shard points at this Worker; every account's
    // subscriptions are fanned out from the conduit route.
    const conduit = yield* Twitch.EventSub.Conduit("BallastEventSub");
    const eventSubPath = Twitch.EventSub.eventSubPath(conduit);
    const eventSubTypes = Object.keys(
      Twitch.EventSub.subscriptions,
    ) as ReadonlyArray<Twitch.EventSub.SubscriptionType>;

    // Subscriptions belong to the conduit, not to the ingress route.
    // manage() declares the Twitch app credentials and conduit-id binding
    // during init and leaves the Helix calls to the runtime methods.
    const eventSub = yield* Twitch.EventSub.manage(conduit);

    // The URL binding is only readable at request time, so the app is built on first use.
    const app: Effect.Effect<CloudAppService> = yield* Effect.cached(
      Effect.gen(function* () {
        const config = configFor(yield* selfUrl.pipe(Effect.provideService(RuntimeContext, runtime)));
        const vault = yield* makeTokenVault(config).pipe(Effect.orDie);
        const twitch = yield* makeTwitchApi(config).pipe(Effect.provide(FetchHttpClient.layer));
        return yield* makeCloudApp({
          config,
          store,
          vault,
          twitch,
          eventSub,
          relay: relayGateway,
          shares,
        });
      }),
    );

    // Register the conduit route. Deploying this call points the conduit shard here.
    const consume = Twitch.EventSub.consume(conduit, eventSubTypes, (notification) =>
      Effect.flatMap(app, (service) =>
        service.handleEventSubNotification({
          messageId: notification.messageId,
          messageTimestamp: notification.messageTimestamp,
          receivedAt: notification.receivedAt,
          subscription: notification.subscription,
          type: notification.type,
          payload: notification.payload,
        }),
      ),
    );
    // The package skips the conduit shard whenever AlchemyContext.dev is true,
    // but dev uses a real workers.dev URL that Twitch can reach. Only a deploy
    // is live anyway, so presenting dev as live just adds the shard.
    const alchemyContext = yield* Effect.serviceOption(AlchemyContext);
    yield* (Option.isSome(alchemyContext)
      ? consume.pipe(
          Effect.provideService(AlchemyContext, {
            ...alchemyContext.value,
            dev: false,
          }),
        )
      : consume);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const source = request.source;
        if (!(source instanceof Request))
          return textResponse(500, "Unsupported request source");

        const url = new URL(source.url, "http://worker");
        // The package's WebhookHost route owns this path. Return before
        // reading the body so the two listeners cannot race over the request
        // stream; the route's response wins because it registered first.
        if (url.pathname === eventSubPath) return textResponse(404, "Not found");
        if (url.pathname.startsWith("/relay/")) {
          // The app authenticates the token and resolves the stream this
          // account may read; the DO namespace itself is not publicly routable.
          const access = yield* Effect.result(
            (yield* app).authenticateRelay(normalize(source, new Uint8Array())),
          );
          if (Result.isFailure(access))
            return textResponse(access.failure.status, access.failure.message);
          return yield* relay.getByName(access.success.relayStreamId).fetch(request);
        }

        const body =
          source.method === "GET" || source.method === "HEAD"
            ? new Uint8Array()
            : url.pathname.startsWith("/hooks/")
              ? yield* Effect.result(readCappedBody(source, HOOK_MAX_BODY_BYTES)).pipe(
                  Effect.flatMap((result) =>
                    Result.isFailure(result)
                      ? Effect.succeed(undefined)
                      : Effect.succeed(result.success),
                  ),
                )
              : new Uint8Array(yield* Effect.promise(() => source.arrayBuffer()));
        if (body === undefined)
          return textResponse(413, "Payload Too Large");
        const response = yield* (yield* app).fetch(normalize(source, body));
        return HttpServerResponse.raw(toResponse(response), {
          status: response.status,
        });
      }),
    };
  }).pipe(
    Effect.provide(Twitch.twitchAppLayerConfigFetch),
    Effect.provide(Twitch.EventSub.EventSubSourceLive),
    Effect.provide(RelayLive),
    Effect.provide(Cloudflare.D1.QueryDatabaseBinding),
    // Erase the RuntimeContext service from init's requirements; the Worker
    // platform supplies the real runtime context at both plan and runtime.
    Effect.provide(Alchemy.RuntimeContext.phantom),
  ),
);

