import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import { integrationExternal } from "../scripts/bundle-external.mjs";

// Rolldown calls `external` a second time with the resolved module id. On a
// Windows build that id is a drive-letter path, which the old "starts with . or
// /" rule classified as a bare package and emitted verbatim. dev-29 shipped
// integrations importing D:\a\ballast\... and no Windows service could start.
const buildIntegration = async (resolvedId) => {
  const directory = await mkdtemp(join(tmpdir(), "ballast-integration-bundle-"));
  try {
    const entry = join(directory, "entry.ts");
    await writeFile(entry, 'import "@ballast/core";\nimport "ws";\n');
    const build = await rolldown({
      input: entry,
      platform: "node",
      external: integrationExternal,
      plugins: [
        {
          name: "fixture",
          resolveId(source) {
            return source === "@ballast/core" ? resolvedId : null;
          },
          load(id) {
            return id === resolvedId ? "globalThis.__ballastFixture = 1;\n" : null;
          },
        },
      ],
    });
    try {
      const output = await build.generate({ format: "esm", codeSplitting: false });
      return output.output[0];
    } finally {
      await build.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

describe("integration bundling", () => {
  it("inlines a workspace module resolved to a Windows drive path", async () => {
    const resolved = "D:\\a\\ballast\\ballast\\packages\\core\\src\\index.ts";
    const chunk = await buildIntegration(resolved);

    // The module id still appears in a generated comment, but never as an import.
    expect(chunk.code).not.toMatch(/\bfrom\s*["']D:/);
    expect(chunk.imports).toEqual(["ws"]);
    expect(chunk.code).toContain("__ballastFixture = 1");
  });
});
