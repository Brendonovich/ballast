import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Twitch from "@brendonovich/alchemy-twitch";
import * as Alchemy from "alchemy";
import { Effect, Layer } from "effect";

import { BallastCloudWorker } from "./src/cloud-worker.ts";
import { SharesApi, SharesDatabase, makeSharesApiLayer } from "@ballast/shares-api";
import { BallastDatabase } from "./src/resources.ts";
import BallastCloudWorkerLayer from "./src/worker.ts";

const enabled = (value: string | undefined): boolean =>
  ["1", "true", "yes", "on"].includes((value ?? "").toLowerCase());

/**
 * `alchemy dev` always runs against real Cloudflare resources, wrapped in
 * `Alchemy.remote()`: Twitch can only deliver EventSub to a public HTTPS URL,
 * so dev needs a real workers.dev URL just like a deployment. The state store
 * is Ballast-owned and separate from the shared account store: the installed
 * Alchemy contract must match the store's version, and another project's store
 * may be newer. Deploys keep the account's default store.
 */
const isDev = enabled(process.env.ALCHEMY_DEV);

export default Alchemy.Stack(
  "Ballast",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Twitch.providers()),
    state: isDev
      ? Cloudflare.state({ workerName: "alchemy-state-store-ballast" })
      : Cloudflare.state(),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    if (isDev && !/^dev[-_]/i.test(stage)) {
      return yield* Effect.die(
        new Error(`Dev must use a dev-* stage, not "${stage}". Pass --stage dev-<user>.`),
      );
    }
    const deploy = Effect.gen(function* () {
      yield* BallastDatabase;
      yield* SharesDatabase;
      // Its own dev port, so it never takes the cloud's strict BALLAST_DEV_PORT.
      yield* SharesApi.pipe(
        Effect.provide(
          makeSharesApiLayer({
            devPort: Number(process.env.BALLAST_SHARES_DEV_PORT ?? "1339"),
          }),
        ),
      );
      const worker = yield* BallastCloudWorker.pipe(Effect.provide(BallastCloudWorkerLayer));
      return { url: worker.url };
    });

    // `remote()` flips this whole registration scope to live providers during
    // `alchemy dev`, so D1, the Durable Object namespace and the Worker are real
    // Cloudflare resources with a public URL Twitch can call.
    return yield* isDev ? deploy.pipe(Alchemy.remote()) : deploy;
  }),
);
