import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import type { CloudStatus } from "@ballast/agent-protocol";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { CloudLink } from "../src/service/cloud-link.ts";
import { ProjectManagerLive } from "../src/service/projects.ts";
import { ShareServers, ShareServersLive } from "../src/service/share-servers.ts";
import { LogsLive, ServiceHubLive } from "../src/service/telemetry.ts";

const CLOUD = "https://cloud.test";

const signedIn = (scopes: ReadonlyArray<string>): CloudStatus => ({
  state: "signed-in",
  cloudUrl: CLOUD,
  account: { id: "usr_1", login: "ada", displayName: "Ada" },
  machine: { id: "m_1", name: "Test machine" },
  relay: { connected: true },
  token: { expiresAt: Date.now() + 900_000, scopes },
  signedInAt: Date.now(),
});

const cloudLayer = (status: CloudStatus, onBegin?: () => void) =>
  Layer.succeed(
    CloudLink,
    CloudLink.of({
      status: Effect.succeed(status),
      api: Effect.succeed(undefined),
      relay: Effect.succeed(undefined),
      beginLogin: () => {
        onBegin?.();
        return Effect.succeed({
          userCode: "ABCD-EFGH",
          verificationUri: CLOUD + "/oauth2/device",
          expiresAt: Date.now() + 600_000,
          interval: 2,
        });
      },
      signOut: () => Effect.succeed({ state: "signed-out" }),
      accessToken: Effect.succeed(status.state === "signed-in" ? "access-token" : undefined),
      refreshAccessToken: Effect.succeed(true),
      baseUrl: Effect.succeed(CLOUD),
      noteEvent: () => Effect.void,
      fail: () => Effect.void,
      close: () => Effect.void,
    }),
  );

const layer = (dataDir: string, status: CloudStatus, onBegin?: () => void) =>
  ShareServersLive({ dataDir, shareServer: undefined, cloudUrl: CLOUD }).pipe(
    Layer.provideMerge(ProjectManagerLive(dataDir)),
    Layer.provideMerge(ServiceHubLive),
    Layer.provideMerge(LogsLive),
    Layer.provideMerge(cloudLayer(status, onBegin)),
    Layer.provide(NodeServices.layer),
    Layer.provide(SecureRandom.layerWebCrypto),
  );

const withDataDir = <A, E, R>(
  use: (dataDir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "ballast-share-servers-"))),
    use,
    (dataDir) => Effect.sync(() => rmSync(dataDir, { recursive: true, force: true })),
  );

describe("share servers", () => {
  it.effect("treats the cloud as signed in only when its token grants shares:write", () =>
    Effect.gen(function* () {
      const results = yield* Effect.forEach(
        [
          ["machine", "shares:write", "offline_access"],
          ["machine", "offline_access"],
        ] as ReadonlyArray<ReadonlyArray<string>>,
        (scopes) =>
          withDataDir((dataDir) =>
            Effect.gen(function* () {
              const servers = yield* ShareServers;
              const status = yield* servers.status;
              return {
                signedIn: yield* servers.isSignedIn(CLOUD),
                entry: status.servers.find((candidate) => candidate.url === CLOUD),
              };
            }).pipe(Effect.provide(layer(dataDir, signedIn(scopes)))),
          ),
      );
      expect(results[0]).toMatchObject({
        signedIn: true,
        entry: { url: CLOUD, viaCloud: true, user: { username: "ada" } },
      });
      expect(results[1]).toMatchObject({ signedIn: false, entry: { url: CLOUD, viaCloud: true } });
      expect(results[1]?.entry?.user).toBeUndefined();
    }),
  );

  it.effect("delegates a cloud share sign-in instead of starting a second flow", () => {
    let began = 0;
    return withDataDir((dataDir) =>
      Effect.gen(function* () {
        const servers = yield* ShareServers;
        const started = yield* servers.beginSignIn(CLOUD);
        expect(started.server).toBe(CLOUD);
        expect(started.userCode).toBe("ABCD-EFGH");
        expect(began).toBe(1);
      }).pipe(
        Effect.provide(
          layer(dataDir, { state: "signed-out" }, () => void (began += 1)),
        ),
      ),
    );
  });
});
