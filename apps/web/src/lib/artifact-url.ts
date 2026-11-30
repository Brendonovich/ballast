/** The parts of `window.location` an artifact frame URL depends on. */
export interface ArtifactFrameLocation {
  readonly protocol: string;
  readonly hostname: string;
  readonly href: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * The gateway mints artifact URLs at loopback, because a copied browser-source
 * URL has to keep working on this machine. A browser viewing the app from
 * somewhere else has to embed the artifact through the host it loaded the app
 * from, on the gateway's port: the page and the WebSocket it opens would both
 * otherwise point at the viewer's own loopback.
 *
 * Non-HTTP app origins (the desktop shell's `ballast://app`) and loopback keep
 * the URL the gateway minted.
 */
export const artifactFrameUrl = (
  pageUrl: string,
  location: ArtifactFrameLocation,
): string => {
  const url = new URL(pageUrl, location.href);
  const http = location.protocol === "http:" || location.protocol === "https:";
  if (!http || location.hostname === "" || LOOPBACK_HOSTS.has(location.hostname)) {
    return url.toString();
  }
  url.hostname = location.hostname;
  return url.toString();
};
