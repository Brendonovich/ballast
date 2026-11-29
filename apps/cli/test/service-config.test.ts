import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { NodeCrypto, NodeFileSystem, NodePath } from "@effect/platform-node";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import {
  readServiceConfig,
  resolveServeOptions,
  saveServiceConfig,
} from "../src/service/config.ts";

type Platform = FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom;

const run = <A, E>(
  env: Record<string, string>,
  effect: Effect.Effect<A, E, Platform>,
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(NodeFileSystem.layer),
      Effect.provide(NodePath.layer),
      Effect.provide(NodeCrypto.layer),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
    ),
  );

const withRoot = async (body: (root: string, env: Record<string, string>) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "ballast-service-config-"));
  try {
    await body(root, {
      HOME: root,
      BALLAST_STATE_DIR: root,
      BALLAST_DATA_DIR: join(root, "data"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("saved service config", () => {
  test("applies only when no flag or environment value overrides it", () =>
    withRoot(async (root, env) => {
      const saved = await run(
        env,
        saveServiceConfig(root, {
          host: "100.88.38.104",
          port: 47832,
          trustedOrigins: ["http://brendan-box:47832/"],
        }),
      );
      expect(saved).toEqual({
        schemaVersion: 1,
        host: "100.88.38.104",
        port: 47832,
        trustedOrigins: ["http://brendan-box:47832"],
      });

      const fromFile = await run(env, resolveServeOptions({}));
      expect(fromFile.host).toBe("100.88.38.104");
      expect(fromFile.port).toBe(47832);
      expect(fromFile.trustedOrigins).toContain("http://brendan-box:47832");

      const fromFlag = await run(env, resolveServeOptions({ host: "127.0.0.1", port: 5000 }));
      expect(fromFlag.host).toBe("127.0.0.1");
      expect(fromFlag.port).toBe(5000);

      const fromEnv = await run(
        { ...env, BALLAST_SERVICE_HOST: "100.64.0.1", BALLAST_SERVICE_PORT: "6000" },
        resolveServeOptions({}),
      );
      expect(fromEnv.host).toBe("100.64.0.1");
      expect(fromEnv.port).toBe(6000);

      expect(await run(env, saveServiceConfig(root, { reset: true }))).toEqual({
        schemaVersion: 1,
      });
      const afterReset = await run(env, resolveServeOptions({}));
      expect(afterReset.host).toBe("127.0.0.1");
      expect(afterReset.port).toBe(0);
      expect(afterReset.trustedOrigins).toEqual([]);
    }));

  test("a malformed file is reported instead of silently defaulting", () =>
    withRoot(async (root, env) => {
      await writeFile(join(root, "service-config.json"), "{");
      const error = await run(env, Effect.flip(readServiceConfig(root)));
      expect(error.message).toContain("service-config.json");
    }));
});
