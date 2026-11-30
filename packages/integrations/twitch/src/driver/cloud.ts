import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import { TwitchTokenResponse } from "@ballast/cloud-protocol";
import type { CloudApi, CloudRelay } from "@ballast/cloud-client";
import * as Twitch from "../index.ts";
import { TwitchTransportError, fromCloudError } from "./errors.ts";
import { twitchTopicType } from "./conditions.ts";
import type { TwitchIdentity, TwitchSubscriptionSpec, TwitchTransport } from "./transport.ts";
import { busTopic } from "./transport.ts";

const accessTokenMarginMs = 60_000;

export interface CloudTwitchTransportOptions {
  readonly slot: string;
  readonly connectionId: string;
  readonly api: CloudApi;
  readonly relay: CloudRelay;
  readonly publish: (topicKey: string, payload: unknown) => void;
  /** Owner id for owner-keyed subscription reconcile. */
  readonly owner?: string;
}

const identityOf = (token: Schema.Schema.Type<typeof TwitchTokenResponse>): TwitchIdentity => ({
  userId: token.twitchUserId,
  login: token.login,
  scopes: token.scopes,
  accessToken: token.accessToken,
  expiresAt: token.expiresAt,
});

const decodePayload = (topic: string, payload: unknown): unknown => {
  const type = twitchTopicType(topic);
  if (type === undefined || !Twitch.EventSub.isSubscriptionType(type)) return payload;
  const decoded = Schema.decodeUnknownOption(Twitch.EventSub.subscriptions[type].payload)(payload);
  if (Option.isSome(decoded)) return decoded.value;
  console.warn("[twitch:cloud] could not decode " + topic + "; delivering the raw payload");
  return payload;
};

/**
 * The cloud gateway transport: short-lived tokens, relay events and Helix
 * proxying. No Twitch app credentials or refresh tokens reach the machine.
 */
export const startCloudTwitchTransport = (
  options: CloudTwitchTransportOptions,
): Effect.Effect<TwitchTransport, TwitchTransportError, Scope.Scope> =>
  Effect.gen(function* () {
    const slot = options.slot;
    const token = yield* Ref.make<
      Schema.Schema.Type<typeof TwitchTokenResponse> | undefined
    >(undefined);
    const desired = yield* Ref.make<ReadonlyArray<TwitchSubscriptionSpec>>([]);

    const getToken = Effect.gen(function* () {
      const cached = yield* Ref.get(token);
      if (cached !== undefined && cached.expiresAt - accessTokenMarginMs > Date.now()) {
        return identityOf(cached);
      }
      const next = yield* options.api.getToken(options.connectionId).pipe(Effect.mapError(fromCloudError));
      yield* Ref.set(token, next);
      return identityOf(next);
    });

    const reconcile = (specs: ReadonlyArray<TwitchSubscriptionSpec>) =>
      options.api.reconcile(options.connectionId, specs, options.owner);

    const subscribe = (
      specs: ReadonlyArray<TwitchSubscriptionSpec>,
    ): Effect.Effect<void, TwitchTransportError> =>
      Effect.gen(function* () {
        yield* Ref.set(desired, specs);
        yield* reconcile(specs).pipe(
          Effect.mapError(
            (error) =>
              new TwitchTransportError({
                reason:
                  "Could not reconcile Twitch EventSub subscriptions for " +
                  slot +
                  ": " +
                  error.message +
                  (error.tag === "missing_scopes" && error.missingScopes !== undefined
                    ? " (missing scopes: " + error.missingScopes.join(", ") + ")"
                    : ""),
                ...(error.tag === undefined ? {} : { tag: error.tag }),
                ...(error.status === undefined ? {} : { status: error.status }),
                ...(error.missingScopes === undefined
                  ? {}
                  : { missingScopes: error.missingScopes }),
              }),
          ),
        );
        for (const spec of specs) {
          console.log("[twitch:" + slot + "] subscribed " + spec.type);
        }
      });

    yield* options.relay.listen(
      { _tag: "twitch", connectionId: options.connectionId },
      (message) =>
        Effect.gen(function* () {
          if (message._tag === "event") {
            const envelope = message.envelope;
            if (envelope.integration !== "twitch") {
              return;
            }
            console.log("[twitch:" + slot + "] event " + envelope.topic);
            options.publish(
              busTopic(slot, envelope.topic),
              decodePayload(envelope.topic, envelope.payload),
            );
            return;
          }
          if (
            message._tag === "subscription_revoked" &&
            message.connectionId === options.connectionId
          ) {
            const specs = yield* Ref.get(desired);
            console.log(
              "[twitch:" +
                slot +
                "] subscription revoked; reconciling " +
                specs.length +
                " EventSub subscriptions",
            );
            yield* reconcile(specs).pipe(
              Effect.catch((error) =>
                Effect.logWarning(
                  "[twitch:" + slot + "] reconcile after revocation failed",
                  error.message,
                ),
              ),
            );
          }
        }),
    );

    const request = (
      name: Twitch.Helix.RequestName,
      input: unknown,
    ): Effect.Effect<unknown, TwitchTransportError> =>
      Effect.gen(function* () {
        const executor = Twitch.Helix.helixRequests[name];
        const encoded = yield* executor.encode(input).pipe(
          Effect.mapError(
            (error) =>
              new TwitchTransportError({
                reason: error.message,
                ...(error.status === undefined ? {} : { status: error.status }),
              }),
          ),
        );
        const body =
          encoded.body === undefined
            ? undefined
            : yield* Schema.decodeUnknownEffect(Schema.Json)(encoded.body).pipe(
                Effect.mapError(
                  (cause) =>
                    new TwitchTransportError({
                      reason: "Invalid Helix body for " + name + ": " + cause.message,
                    }),
                ),
              );
        const response = yield* options.api.helix({
          connectionId: options.connectionId,
          method: executor.method,
          path: "/helix" + executor.path,
          query: encoded.query,
          ...(body === undefined ? {} : { body }),
          scopes: executor.scopes,
        }).pipe(Effect.mapError(fromCloudError));
        if (response.status < 200 || response.status >= 300) {
          const parsed = Option.getOrUndefined(
            Schema.decodeUnknownOption(
              Schema.Struct({ message: Schema.optional(Schema.String) }),
            )(response.body),
          );
          return yield* new TwitchTransportError({
            reason:
              parsed?.message ??
              "Twitch Helix request " + name + " failed (" + response.status + ")",
            status: response.status,
            tag: "upstream_error",
          });
        }
        return yield* executor.decode(response.body).pipe(
          Effect.mapError(
            (error) =>
              new TwitchTransportError({
                reason: error.message,
                ...(error.status === undefined ? {} : { status: error.status }),
              }),
          ),
        );
      });

    return {
      mode: "cloud",
      slot,
      connectionId: options.connectionId,
      getToken,
      subscribe,
      request,
    };
  });
