import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ArtifactHost } from "@ballast/core";

/**
 * The artifact gateway's default port. A fixed port is what makes a copied
 * Browser-source URL outlive a service restart. Set BALLAST_ARTIFACT_PORT to override
 * (0 asks the OS for a free port, which is only useful in tests).
 */
export const DEFAULT_ARTIFACT_PORT = 47831;

/** 0600 state next to the other project state; never committed. */
export const ARTIFACT_SECRET_FILE = "artifact-secret";

const TOKEN_PREFIX = "a1";
const TOKEN_MESSAGE = "ballast-artifact-v1:";

export interface ArtifactOrigin {
  readonly port: number;
  readonly origin: string;
  /** False for an ephemeral port: URLs would change on restart. */
  readonly stable: boolean;
}

const readPort = (env: Readonly<Record<string, string | undefined>>): number => {
  const raw = env["BALLAST_ARTIFACT_PORT"];
  if (raw === undefined || raw === "") return DEFAULT_ARTIFACT_PORT;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 65_535
    ? value
    : DEFAULT_ARTIFACT_PORT;
};

export const artifactOriginFromEnv = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): ArtifactOrigin => {
  const port = readPort(env);
  return { port, origin: "http://127.0.0.1:" + String(port), stable: port !== 0 };
};

const secretPath = (projectRoot: string): string =>
  join(projectRoot, ".ballast", ARTIFACT_SECRET_FILE);

const isHex64 = (value: string): boolean => /^[0-9a-f]{64}$/.test(value);

/**
 * Read the project's artifact secret, creating it once with `wx` so two
 * concurrent first runs cannot disagree. The secret never leaves the machine.
 */
export const ensureArtifactSecret = async (projectRoot: string): Promise<string> => {
  const path = secretPath(projectRoot);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const existing = (await readFile(path, "utf8")).trim();
    if (isHex64(existing)) return existing;
  } catch {
    // create below
  }
  const created = randomBytes(32).toString("hex");
  try {
    await writeFile(path, created + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    return created;
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      cause.code === "EEXIST"
    ) {
      const existing = (await readFile(path, "utf8")).trim();
      if (isHex64(existing)) return existing;
    }
    throw cause;
  }
};

export const artifactStableToken = (secret: string, projectId: string): string => {
  const mac = createHmac("sha256", secret).update(TOKEN_MESSAGE + projectId).digest("hex");
  return TOKEN_PREFIX + "." + projectId + "." + mac;
};

export interface ParsedStableToken {
  readonly projectId: string;
}

/** The network facts the gateway and its CSP depend on. */
export interface ArtifactGatewayNetwork {
  readonly host?: string | undefined;
  readonly trustedOrigins?: ReadonlyArray<string> | undefined;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Artifacts are exposed on every interface once the service is, rather than on
 * one address: a browser on this machine still loads the 127.0.0.1 URLs that
 * browser sources copy, and a remote browser reaches the same gateway through
 * the interface it already used for the app.
 */
export const artifactGatewayBindHost = (host: string | undefined): string => {
  if (host === undefined || LOOPBACK_HOSTS.has(host)) return "127.0.0.1";
  // An IPv6 wildcard keeps its family; everything else listens on every
  // interface so loopback browser sources still work.
  return host === "::" || host === "[::]" ? "::" : "0.0.0.0";
};

const hostFromOrigin = (origin: string): string | undefined => {
  try {
    return new URL(origin).hostname;
  } catch {
    return undefined;
  }
};

/**
 * CSP for a built artifact: it runs its own bundle, opens its own WebSocket and
 * may be framed by the app page, which is loopback, the desktop shell, the
 * interface the service bound, or a configured reverse-proxy origin.
 */
export const artifactContentSecurityPolicy = (
  listening: number,
  network: ArtifactGatewayNetwork = {},
): string => {
  const hosts = new Set<string>(["127.0.0.1", "localhost"]);
  // A wildcard bind has no single address to name; loopback and the configured
  // origins still describe every browser that can reach it.
  const bound = network.host;
  if (bound !== undefined && bound !== "0.0.0.0" && bound !== "::" && bound !== "[::]") {
    hosts.add(bound);
  }
  const frameAncestors = [...hosts].map((host) => "http://" + host + ":*");
  for (const origin of network.trustedOrigins ?? []) {
    frameAncestors.push(origin);
    const host = hostFromOrigin(origin);
    if (host !== undefined && host !== "") {
      hosts.add(host);
      frameAncestors.push("http://" + host + ":*");
    }
  }
  frameAncestors.push("ballast://app");
  const connect = [
    ...[...hosts].map((host) => "ws://" + host + ":" + String(listening)),
    "'self'",
  ];
  return (
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src " +
    connect.join(" ") +
    "; frame-ancestors " +
    frameAncestors.join(" ") +
    "; base-uri 'none'; form-action 'none'"
  );
};

/** Parse the self-describing stable token, without verifying it. */
export const parseArtifactStableToken = (token: string): ParsedStableToken | undefined => {
  if (token.length > 256) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const [prefix, projectId, mac] = parts;
  if (prefix !== TOKEN_PREFIX) return undefined;
  if (projectId === undefined || projectId === "") return undefined;
  if (mac === undefined || mac.length !== 64) return undefined;
  return { projectId };
};

export const verifyArtifactStableToken = (token: string, secret: string): boolean => {
  const parsed = parseArtifactStableToken(token);
  if (parsed === undefined) return false;
  const expected = artifactStableToken(secret, parsed.projectId);
  const actual = Buffer.from(token, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
};

/** /a/<token>/<artifact>/index.html — the one path shape the gateway serves. */
export const artifactPagePath = (
  token: string,
  artifact: string,
  transparent = false,
): string =>
  "/a/" +
  encodeURIComponent(token) +
  "/" +
  encodeURIComponent(artifact) +
  "/index.html" +
  (transparent ? "?background=transparent" : "");

export const artifactPageUrl = (
  origin: string,
  token: string,
  artifact: string,
  transparent = false,
): string => origin + artifactPagePath(token, artifact, transparent);

/** The constant a plan/runtime bundle folds in for `Ballast.Artifact`. */
export const artifactHostFor = async (
  origin: ArtifactOrigin,
  project: { readonly id: string; readonly root: string },
): Promise<ArtifactHost | undefined> => {
  if (!origin.stable) return undefined;
  const secret = await ensureArtifactSecret(project.root);
  return {
    origin: origin.origin,
    stableToken: artifactStableToken(secret, project.id),
  };
};
