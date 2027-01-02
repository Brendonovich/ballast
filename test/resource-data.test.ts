import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { NodePath } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import {
  runScript,
  type ResourceDefinition,
} from "@ballast/core";
import { resourceDataKind } from "./resource-data.fixture.ts";

const fixture = resolve(import.meta.dirname, "./resource-data.fixture.ts");

test("resources receive a lazily created persistent data directory scoped to their id", async () => {
  const root = mkdtempSync(join(tmpdir(), "ballast-resource-data-"));
  const observed: { directory?: string | undefined; marker?: string | undefined } = {};
  const resource: ResourceDefinition<{}, { readonly path: string }> = {
    kind: resourceDataKind,
    config: Schema.Struct({}),
    connect: (_config, context) =>
      Effect.sync(() => {
        const directory = context.dataDirectory;
        observed.directory = directory;
        const marker = join(directory, "marker.txt");
        if (existsSync(marker)) {
          observed.marker = readFileSync(marker, "utf8");
        } else {
          writeFileSync(marker, "persisted\n");
        }
        return { path: directory };
      }),
  };
  const config = { resources: { "my.resource/id": {} } };

  try {
    await Effect.runPromise(
      runScript(fixture, [resource], config, { dataRoot: root }).pipe(
        Effect.provide(NodePath.layer),
      ),
    );
    const expected = join(root, "my%2Eresource%2Fid");
    assert.equal(observed.directory, expected);
    assert.equal(existsSync(expected), true);
    assert.equal(readFileSync(join(expected, "marker.txt"), "utf8"), "persisted\n");

    observed.marker = undefined;
    await Effect.runPromise(
      runScript(fixture, [resource], config, { dataRoot: root }).pipe(
        Effect.provide(NodePath.layer),
      ),
    );
    assert.equal(observed.directory, expected);
    assert.equal(observed.marker, "persisted\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
