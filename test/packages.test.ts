import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NodePath } from "@effect/platform-node";
import { Effect } from "effect";
import test from "node:test";
import { planScript } from "../packages/core/src/index.ts";
import { discoverPackages } from "../packages/cli/src/packages.ts";

const root = resolve(import.meta.dirname, "..");

test("discovers packages and resources from project package.json ballast entries", async () => {
  const project = mkdtempSync(join(tmpdir(), "ballast-packages-"));
  const packageDir = join(project, "node_modules", "@example", "custom");
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ dependencies: { "@example/custom": "1.0.0" } }),
  );
  const effectUrl = pathToFileURL(join(root, "node_modules", "effect", "dist", "index.js")).href;
  writeFileSync(
    join(packageDir, "entry.js"),
    `import { Schema } from "${effectUrl}";
export const ballastPackage = {
  name: "@example/custom",
  description: "Custom test resource.",
  resources: [
    {
      kind: "example.resource",
      config: Schema.Struct({ value: Schema.String }),
      connect: () => { throw new Error("not connected in this test"); },
    },
  ],
};
`,
  );
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({
      name: "@example/custom",
      type: "module",
      ballast: "./entry.js",
    }),
  );
  const script = join(project, "script.ts");
  writeFileSync(script, "export default undefined;\n");

  const discovered = await discoverPackages({ scriptPath: script });
  const custom = discovered.packages.find((pkg) => pkg.name === "@example/custom");
  assert.ok(custom);
  assert.equal(custom.info.resources[0]?.kind, "example.resource");
  assert.ok(discovered.resources.some((resource) => resource.kind === "example.resource"));
  assert.ok(!discovered.packages.some((pkg) => pkg.name === "@ballast/core"));
});

test("planScript collects resource definitions supplied by declarations", async () => {
  const fixture = resolve(root, "test/lifx-resource.fixture.ts");
  const manifest = await Effect.runPromise(
    planScript(fixture, []).pipe(Effect.provide(NodePath.layer)),
  );
  assert.ok(manifest.declarations.some((declaration) => declaration.kind === "lifx.bulb"));
});
