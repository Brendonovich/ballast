import { mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import {
  ProjectDependencies,
  ProjectDependenciesLive,
} from "../src/service/dependencies.ts";
import type { ProjectRecord } from "../src/service/projects.ts";

const project = (root: string): ProjectRecord => ({
  id: "proj_test",
  name: "dependency-test",
  root,
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

describe("project dependencies", () => {
  it.live(
    "installs third-party packages from package.json and skips service-owned ones",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "ballast-deps-")));
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => rm(root, { recursive: true, force: true })).pipe(Effect.ignore),
        );
        yield* Effect.promise(() =>
          writeFile(
            join(root, "package.json"),
            JSON.stringify(
              {
                name: "dependency-test",
                private: true,
                type: "module",
                dependencies: {
                  effect: "*",
                  "is-number": "7.0.0",
                },
              },
              null,
              2,
            ) + "\n",
            "utf8",
          ),
        );

        const dependencies = yield* ProjectDependencies;
        const before = yield* dependencies.status(project(root));
        expect(before.status).toBe("missing");

        const installed = yield* dependencies.install(project(root));
        expect(installed.status).toBe("ready");
        expect(installed.dependencies.find((entry) => entry.name === "effect")?.serviceOwned).toBe(true);
        expect(installed.dependencies.find((entry) => entry.name === "is-number")?.version).toBe("7.0.0");
        expect((yield* Effect.promise(() => stat(join(root, "node_modules", "is-number", "package.json")))).isFile()).toBe(true);
        expect(yield* Effect.promise(() => readlink(join(root, "node_modules")))).toContain(".ballast/deps/");
        expect((yield* Effect.promise(() => stat(join(root, "package-lock.json")))).isFile()).toBe(true);
        expect(
          yield* Effect.promise(() => stat(join(root, "node_modules", "effect")).then(() => true).catch(() => false)),
        ).toBe(false);

        const lock = JSON.parse(yield* Effect.promise(() => readFile(join(root, "package-lock.json"), "utf8"))) as {
          packages: Record<string, unknown>;
        };
        expect(lock.packages["node_modules/is-number"]).toBeDefined();
      }).pipe(Effect.provide(ProjectDependenciesLive), Effect.provide(NodeServices.layer)),
    120_000,
  );
});
