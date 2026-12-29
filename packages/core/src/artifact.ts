import * as Effect from "effect/Effect";
import { captureSource } from "./source.ts";
import { ScriptHost } from "./script.ts";

export interface ArtifactOptions {
  readonly title?: string;
  readonly description?: string;
  /** Project-relative browser entry, for example "./artifacts/dashboard/main.tsx". */
  readonly entry: string;
  /** Prefer a transparent page background for browser-source overlays. */
  readonly transparent?: boolean;
}

/**
 * The stable artifact origin and capability the host provides to init. It is
 * available before any I/O, so init can build a URL and pass it to another
 * declaration, such as an OBS browser source.
 */
export interface ArtifactHost {
  /** For example "http://127.0.0.1:47831". */
  readonly origin: string;
  readonly stableToken: string;
}

interface ArtifactHostGlobal {
  __BALLAST_ARTIFACT_HOST__: ArtifactHost | undefined;
}

const artifactHostGlobal = (): ArtifactHostGlobal => globalThis as unknown as ArtifactHostGlobal;

/** Read the active artifact host, if this process was started by the runner. */
export const currentArtifactHost = (): ArtifactHost | undefined =>
  artifactHostGlobal().__BALLAST_ARTIFACT_HOST__;

/** Replace the active artifact host and return the previous value. */
export const swapArtifactHost = (host: ArtifactHost | undefined): ArtifactHost | undefined => {
  const state = artifactHostGlobal();
  const previous = state.__BALLAST_ARTIFACT_HOST__;
  state.__BALLAST_ARTIFACT_HOST__ = host;
  return previous;
};

/**
 * A declared artifact. `url` is always a string so it can be passed straight
 * to a schema-typed declaration from another integration.
 *
 * - With an artifact host, it is the stable page URL.
 * - During standalone `ballast plan`, it is a clearly marked placeholder and
 *   the first read records a manifest `unresolved` entry.
 * - During `ballast run` without a host, reading it throws
 *   `ArtifactUrlUnavailableError`.
 */
export interface ArtifactHandle {
  readonly name: string;
  readonly title?: string;
  readonly url: string;
  readonly transparent: boolean;
}

export class ArtifactDeclarationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactDeclarationError";
  }
}

/** No artifact gateway was available when the artifact URL was read at runtime. */
export class ArtifactUrlUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactUrlUnavailableError";
  }
}

const validate = (name: string, entry: string): void => {
  if (name.trim().length === 0) {
    throw new ArtifactDeclarationError("Artifact names must be non-empty");
  }
  if (entry.trim().length === 0) {
    throw new ArtifactDeclarationError(`Artifact "${name}" entry must be non-empty`);
  }
};

/** The gateway path is /a/<token>/<artifact>/index.html. */
export const artifactPageUrl = (
  host: ArtifactHost,
  artifact: string,
  transparent: boolean,
): string =>
  host.origin +
  "/a/" +
  encodeURIComponent(host.stableToken) +
  "/" +
  encodeURIComponent(artifact) +
  "/index.html" +
  (transparent ? "?background=transparent" : "");

export const unresolvedArtifactUrl = (artifact: string, transparent: boolean): string =>
  "http://127.0.0.1:0/unresolved/artifacts/" +
  encodeURIComponent(artifact) +
  "/index.html" +
  (transparent ? "?background=transparent" : "");

const unavailableMessage = (name: string): string =>
  `Artifact "${name}" has no URL. Artifact URLs are provided by a running Ballast artifact host (the "ballast run" runner or a service), so run the project through it instead of an isolated script evaluation, and keep BALLAST_ARTIFACT_PORT at a stable port.`;

/**
 * Declare a browser artifact. Plan records its name, entry and source; the
 * runner builds it and the artifact host serves it. The returned handle
 * exposes `url` as a plain string so init can pass it straight to another
 * declaration without I/O.
 */
export const Artifact = (
  name: string,
  options: ArtifactOptions,
): Effect.Effect<ArtifactHandle, never, ScriptHost> => {
  validate(name, options.entry);
  const source = captureSource(2);
  const transparent = options.transparent === true;
  return Effect.gen(function* () {
    const hostService = yield* ScriptHost;
    const phase = hostService.phase;
    yield* hostService.declareArtifact({
      name,
      entry: options.entry,
      ...(source === undefined ? {} : { source }),
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(options.description === undefined ? {} : { description: options.description }),
      ...(transparent ? { transparent: true } : {}),
    });
    const host = currentArtifactHost();
    const resolved = host === undefined ? undefined : artifactPageUrl(host, name, transparent);
    let reported = false;
    return {
      name,
      ...(options.title === undefined ? {} : { title: options.title }),
      transparent,
      get url(): string {
        if (resolved !== undefined) return resolved;
        if (phase === "runtime") {
          throw new ArtifactUrlUnavailableError(unavailableMessage(name));
        }
        if (!reported) {
          reported = true;
          Effect.runSync(
            hostService.unresolved({
              path: "artifact:" + name,
              reason:
                `Artifact "${name}" has no URL while planning, so its .url is the placeholder ${unresolvedArtifactUrl(name, transparent)}. Run the project through the local Ballast runner, which provides a stable artifact URL.`,
            }),
          );
        }
        return unresolvedArtifactUrl(name, transparent);
      },
    };
  });
};
