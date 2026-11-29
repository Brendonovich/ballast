import { describe, expect, it } from "@effect/vitest";
import { NodeCrypto, NodeFileSystem, NodePath } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { RuntimeSession } from "../src/runtime-session.ts";
import { EventHistoryLive } from "../src/service/event-history.ts";
import {
  EventLog,
  EventLogLive,
  EventRouter,
  EventRouterLive,
} from "../src/service/telemetry.ts";

const RouterLive = EventRouterLive.pipe(
  Layer.provideMerge(EventLogLive),
  Layer.provideMerge(EventHistoryLive),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeFileSystem.layer),
  Layer.provide(NodePath.layer),
);

describe("service telemetry", () => {
  it.effect("stores decoded payload Dates and bytes as JSON", () =>
    Effect.gen(function* () {
      const events = yield* EventLog;
      const redeemedAt = new Date("2026-01-02T03:04:05.000Z");
      yield* events.record({
        direction: "inbound",
        integration: "example",
        topic: "example/channel.channel_points_custom_reward_redemption.add",
        payload: {
          id: "redemption-1",
          redeemed_at: redeemedAt,
          nested: { when: redeemedAt },
          bytes: new Uint8Array([1, 2, 3]),
        },
      });

      const [entry] = yield* events.entries;
      expect(entry?.payload).toEqual({
        id: "redemption-1",
        redeemed_at: "2026-01-02T03:04:05.000Z",
        nested: { when: "2026-01-02T03:04:05.000Z" },
        bytes: [1, 2, 3],
      });
    }).pipe(Effect.provide(EventLogLive)),
  );

  it.effect("buffers a relayed event until the generation registers", () =>
    Effect.gen(function* () {
      const router = yield* EventRouter;
      const key = "example/broadcaster/example/channel.channel_points_custom_reward_redemption.add";
      const delivered: Array<unknown> = [];
      const session: RuntimeSession = {
        generation: 1,
        subscriptions: new Set([key]),
        ready: Effect.void,
        exitReason: Effect.succeed(undefined),
        deliver: (_key, payload) => {
          delivered.push(payload);
        },
        deliverTimer: () => undefined,
        updateParams: () => undefined,
        close: Effect.void,
      };

      yield* router.expectSubscriptions({
        projectId: "project",
        scriptId: "script",
        subscriptions: [key],
      });
      yield* router.publishInbound({
        integration: "example",
        slot: "broadcaster",
        topic: "example/channel.channel_points_custom_reward_redemption.add",
        payload: { id: "redemption-1" },
      });
      expect(delivered).toEqual([]);

      yield* router.register({ projectId: "project", scriptId: "script", session });
      expect(delivered).toEqual([{ id: "redemption-1" }]);
    }).pipe(Effect.provide(RouterLive)),
  );

  it.effect("holds startup events until a bound generation announces its topics", () =>
    Effect.gen(function* () {
      const router = yield* EventRouter;
      const key = "example/broadcaster/example/channel.channel_points_custom_reward_redemption.add";
      const delivered: Array<unknown> = [];
      const session: RuntimeSession = {
        generation: 1,
        subscriptions: new Set([key]),
        ready: Effect.void,
        exitReason: Effect.succeed(undefined),
        deliver: (_key, payload) => {
          delivered.push(payload);
        },
        deliverTimer: () => undefined,
        updateParams: () => undefined,
        close: Effect.void,
      };

      yield* router.beginWarmup;
      yield* router.publishInbound({
        integration: "example",
        slot: "broadcaster",
        topic: "example/channel.channel_points_custom_reward_redemption.add",
        connectionId: "conn_example",
        payload: { id: "redemption-startup" },
      });
      expect(delivered).toEqual([]);

      yield* router.expectSubscriptions({
        projectId: "project",
        scriptId: "script",
        subscriptions: [key],
        bindings: new Map([["example/broadcaster", "conn_example"]]),
      });
      yield* router.register({ projectId: "project", scriptId: "script", session });
      yield* router.finishWarmup;
      expect(delivered).toEqual([{ id: "redemption-startup" }]);
    }).pipe(Effect.provide(RouterLive)),
  );

  it.effect("still drops an event that no generation expects", () =>
    Effect.gen(function* () {
      const router = yield* EventRouter;
      const events = yield* EventLog;

      yield* router.publishInbound({
        integration: "example",
        slot: "broadcaster",
        topic: "example/channel.channel_points_custom_reward_redemption.add",
        payload: { id: "redemption-2" },
      });

      const [entry] = yield* events.entries;
      expect(entry?.dropped).toBe(true);
    }).pipe(Effect.provide(RouterLive)),
  );
});
