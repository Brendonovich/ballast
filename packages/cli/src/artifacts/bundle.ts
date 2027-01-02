import { Buffer } from "node:buffer";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { transformAsync } from "@babel/core";
import solid from "@solidjs/babel-plugin";
import { rolldown } from "rolldown";
import type { Plugin } from "rolldown";
import type { ArtifactManifest } from "@ballast/core";

export class ArtifactBundleError extends Error {
  readonly artifact: string;
  constructor(artifact: string, message: string) {
    super(`Artifact "${artifact}" failed to bundle: ${message}`);
    this.name = "ArtifactBundleError";
    this.artifact = artifact;
  }
}

export interface BuiltArtifact {
  readonly name: string;
  readonly entry: string;
  readonly directory: string;
  readonly htmlPath: string;
  readonly javascriptPath: string;
  readonly bytes: number;
}

const solidPlugin = (): Plugin => ({
  name: "ballast-solid-jsx",
  async transform(code, id) {
    if (!id.endsWith(".tsx") && !id.endsWith(".jsx")) return null;
    const result = await transformAsync(code, {
      filename: id,
      babelrc: false,
      configFile: false,
      sourceMaps: true,
      plugins: [[solid, { generate: "dom", hydratable: false, moduleName: "@solidjs/web" }]],
      parserOpts: { plugins: ["jsx", "typescript"] },
    });
    if (result?.code === null || result?.code === undefined) return null;
    return {
      code: result.code,
      map: result.map === null || result.map === undefined ? null : JSON.stringify(result.map),
    };
  },
});

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const requireFromRepo = createRequire(join(repoRoot, "package.json"));

const solidBrowserEntry = (
  requireSolid: ReturnType<typeof createRequire>,
  source: string,
): string | undefined => {
  const packageRoot = (name: string): string | undefined => {
    try {
      return dirname(dirname(requireSolid.resolve(name)));
    } catch {
      return undefined;
    }
  };
  const entries: Readonly<Record<string, () => string | undefined>> = {
    "solid-js": () => {
      const root = packageRoot("solid-js");
      return root === undefined ? undefined : join(root, "dist", "solid.js");
    },
    "@solidjs/web": () => {
      const root = packageRoot("@solidjs/web");
      return root === undefined ? undefined : join(root, "dist", "web.js");
    },
    "@solidjs/web/jsx-runtime": () => {
      const root = packageRoot("@solidjs/web");
      return root === undefined ? undefined : join(root, "dist", "web.js");
    },
    "@solidjs/web/jsx-dev-runtime": () => {
      const root = packageRoot("@solidjs/web");
      return root === undefined ? undefined : join(root, "dist", "web.dev.js");
    },
  };
  const resolveEntry = entries[source];
  if (resolveEntry === undefined) return undefined;
  const entry = resolveEntry();
  return entry !== undefined && existsSync(entry) ? entry : undefined;
};

export const resolverPlugin = (
  resolveDir: string | undefined,
  browser = false,
): Plugin => {
  const fallback =
    resolveDir === undefined
      ? requireFromRepo
      : createRequire(join(resolve(resolveDir), "package.json"));
  return {
    name: "ballast-artifact-resolve",
    async resolveId(source, importer) {
      if (source.startsWith("node:") || isBuiltin(source)) {
        return { id: source, external: true };
      }
      if (source.startsWith(".") || isAbsolute(source)) return null;
      // Node's require conditions pick the server builds. Artifact pages are
      // browser code, so resolve Solid's browser entries explicitly.
      if (browser) {
        const solid = solidBrowserEntry(fallback, source) ?? solidBrowserEntry(requireFromRepo, source);
        if (solid !== undefined) return solid;
      }
      if (importer !== undefined) {
        try {
          return createRequire(importer).resolve(source);
        } catch {
          // Fall through to the host's dependencies.
        }
      }
      try {
        return fallback.resolve(source);
      } catch {
        try {
          return requireFromRepo.resolve(source);
        } catch {
          return null;
        }
      }
    },
  };
};

export const artifactDirectory = (projectRoot: string, name: string): string =>
  join(projectRoot, ".ballast", "artifacts", encodeURIComponent(name));

const html = (): string => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Ballast artifact</title>
    <style>
      html, body, #root { margin: 0; min-height: 100%; background: transparent; }
      body { color: CanvasText; font-family: ui-sans-serif, system-ui, sans-serif; }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./bootstrap.js"></script>
  </body>
</html>
`;

/**
 * Kept in its own file because artifact pages run under a strict CSP with no
 * inline script.
 */
const bootstrap = (): string => `import mount from "./main.js";
window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  const data = event.data;
  if (data === null || typeof data !== "object" || data.type !== "ballast:color-scheme") return;
  if (data.scheme !== "light" && data.scheme !== "dark") return;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", data.scheme);
});
const root = document.getElementById("root") ?? document.body;
try {
  // createArtifact() mounts from module scope and returns a no-arg cleanup.
  // A legacy entry that still takes the root element is called with it.
  if (typeof mount === "function" && mount.length > 0) {
    const started = mount(root);
    if (started instanceof Promise) await started;
  }
} catch (cause) {
  console.error("Artifact mount failed", cause);
  root.textContent = "Artifact failed to start";
}
`;

const bundleOne = async (
  root: string,
  artifact: ArtifactManifest,
  resolveDir: string | undefined,
): Promise<BuiltArtifact> => {
  const absoluteEntry = resolve(root, artifact.entry);
  const inside = relative(root, absoluteEntry);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    throw new ArtifactBundleError(artifact.name, "entry escapes the project root");
  }
  if (!existsSync(absoluteEntry)) {
    throw new ArtifactBundleError(artifact.name, "entry does not exist: " + artifact.entry);
  }
  const directory = artifactDirectory(root, artifact.name);
  await mkdir(directory, { recursive: true });
  const javascriptPath = join(directory, "main.js");
  const bootstrapPath = join(directory, "bootstrap.js");
  const htmlPath = join(directory, "index.html");

  const bundle = await rolldown({
    input: absoluteEntry,
    platform: "browser",
    plugins: [resolverPlugin(resolveDir ?? root, true), solidPlugin()],
  });
  try {
    const result = await bundle.generate({
      format: "esm",
      codeSplitting: false,
      minify: false,
      sourcemap: true,
    });
    const chunk = result.output.find((item) => item.type === "chunk");
    if (chunk === undefined) {
      throw new ArtifactBundleError(artifact.name, "rolldown produced no output");
    }
    const map = chunk.map;
    const sourceMap =
      map === null || map === undefined
        ? undefined
        : typeof map === "string"
          ? map
          : JSON.stringify(map);
    if (sourceMap !== undefined) {
      await writeFile(javascriptPath + ".map", sourceMap, "utf8");
      await writeFile(
        javascriptPath,
        chunk.code + "\n//# sourceMappingURL=main.js.map\n",
        "utf8",
      );
    } else {
      await writeFile(javascriptPath, chunk.code, "utf8");
    }
    await writeFile(bootstrapPath, bootstrap(), "utf8");
    await writeFile(htmlPath, html(), "utf8");
    return {
      name: artifact.name,
      entry: artifact.entry,
      directory,
      htmlPath,
      javascriptPath,
      bytes: Buffer.byteLength(chunk.code),
    };
  } catch (cause) {
    if (cause instanceof ArtifactBundleError) throw cause;
    throw new ArtifactBundleError(
      artifact.name,
      cause instanceof Error ? cause.message : String(cause),
    );
  } finally {
    await bundle.close();
  }
};

export const bundleArtifacts = async (
  projectRoot: string,
  artifacts: ReadonlyArray<ArtifactManifest>,
  resolveDir: string | undefined,
): Promise<ReadonlyArray<BuiltArtifact>> => {
  const built: Array<BuiltArtifact> = [];
  for (const artifact of artifacts) {
    built.push(await bundleOne(projectRoot, artifact, resolveDir));
  }
  return built;
};
