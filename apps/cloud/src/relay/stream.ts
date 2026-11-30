import type { RelayStreamRef } from "@ballast/cloud-protocol";

const decode = (value: string): string | undefined => {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
};

/**
 * Parse the relay paths clients use:
 *
 *   /relay/twitch/<connectionId>
 *   /relay/hooks/<hookId>
 *
 * The Worker uses it to resolve the stream a socket may read; the stream DO
 * uses it to label its hello frame.
 */
export const parseRelayStreamPath = (
  pathname: string,
): RelayStreamRef | undefined => {
  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 3 || segments[0] !== "relay") return undefined;
  const encoded = segments[2];
  if (encoded === undefined) return undefined;
  const id = decode(encoded);
  if (id === undefined || id.length === 0) return undefined;
  if (segments[1] === "twitch") return { _tag: "twitch", connectionId: id };
  if (segments[1] === "hooks") return { _tag: "hook", hookId: id };
  return undefined;
};

const cursor = (value: string | null): number | null => {
  if (value === null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

/** The client's cursor, or null when the socket starts live. */
export const parseAfter = (url: URL): number | null =>
  cursor(url.searchParams.get("after"));

/** True when a present cursor is not a non-negative safe integer. */
export const invalidAfter = (url: URL): boolean =>
  url.searchParams.has("after") && parseAfter(url) === null;
