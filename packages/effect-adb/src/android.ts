export interface ForegroundApp {
  readonly packageName: string;
  readonly component: string;
  readonly activity?: string;
}

export type MediaPlaybackState =
  | "playing"
  | "paused"
  | "stopped"
  | "buffering"
  | "idle"
  | "unknown";

export interface MediaSession {
  readonly packageName?: string;
  readonly state: MediaPlaybackState;
  readonly active?: boolean;
  readonly description?: string;
}

const normalizeNewlines = (value: string): string => value.replace(/\r\n?/g, "\n");

const componentPattern =
  /([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([^\s}]+)/;

const focusPatterns: ReadonlyArray<RegExp> = [
  /(?:mResumedActivity|topResumedActivity|mFocusedApp)\s*[:=]\s*ActivityRecord\{[^}]*?\s+([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([^\s}]+)/,
  /mCurrentFocus\s*[:=]\s*Window\{[^}]*?\s+([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([^\s}]+)/,
  /(?:mResumedActivity|topResumedActivity|mFocusedApp|mCurrentFocus)[^\n]*?\s*([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([^\s}]+)/,
];

/**
 * Parse the foreground package/activity from `dumpsys activity activities` or
 * `dumpsys window` output. Returns undefined when no focused component is present.
 */
export const parseForegroundApp = (output: string): ForegroundApp | undefined => {
  const text = normalizeNewlines(output);
  for (const pattern of focusPatterns) {
    const match = pattern.exec(text);
    if (match === null) continue;
    const packageName = match[1];
    const activity = match[2];
    if (packageName === undefined || activity === undefined) continue;
    return {
      packageName,
      component: `${packageName}/${activity}`,
      activity,
    };
  }
  const component = componentPattern.exec(text);
  if (component !== null && component[1] !== undefined && component[2] !== undefined) {
    return {
      packageName: component[1],
      component: `${component[1]}/${component[2]}`,
      activity: component[2],
    };
  }
  return undefined;
};

const playbackStateFromCode = (code: string): MediaPlaybackState => {
  switch (code) {
    case "PLAYING":
    case "3":
      return "playing";
    case "PAUSED":
    case "2":
      return "paused";
    case "STOPPED":
    case "1":
      return "stopped";
    case "BUFFERING":
    case "6":
      return "buffering";
    case "NONE":
    case "IDLE":
    case "0":
      return "idle";
    default:
      return "unknown";
  }
};

const playbackStatePattern =
  /PlaybackState\s*\{\s*state=(?:(PLAYING|PAUSED|STOPPED|BUFFERING|NONE|IDLE|ERROR|CONNECTING|FAST_FORWARD|REWIND|SKIPPING_TO_PREVIOUS|SKIPPING_TO_NEXT|SKIPPING_TO_QUEUE_ITEM)\s*\((\d+)\)|(\w+)\s*\((\d+)\)|(PLAYING|PAUSED|STOPPED|BUFFERING|NONE|IDLE))?/;

const parsePlaybackState = (line: string): MediaPlaybackState | undefined => {
  const match = playbackStatePattern.exec(line);
  if (match === null) return undefined;
  const code = match[1] ?? match[3] ?? match[5];
  if (code === undefined) return undefined;
  return playbackStateFromCode(code);
};

interface MutableSession {
  packageName?: string;
  state?: MediaPlaybackState;
  active?: boolean;
  description?: string;
}

const packageHeaderPattern =
  /^\s{2,}([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)(?:\s*\([^)]*\))?\s*$/;

/**
 * Parse media sessions from `dumpsys media_session` output. Multiple Android
 * versions format session blocks differently, so this parser tracks sessions by
 * record headers, package headers and package= lines.
 */
export const parseMediaSessions = (output: string): ReadonlyArray<MediaSession> => {
  const text = normalizeNewlines(output);
  const sessions: Array<MutableSession> = [];
  const startSession = (): MutableSession => {
    const session: MutableSession = {};
    sessions.push(session);
    return session;
  };
  let current: MutableSession | undefined;
  for (const line of text.split("\n")) {
    let started = false;
    if (line.includes("MediaSessionRecord{")) {
      current = startSession();
      started = true;
    } else {
      const header = packageHeaderPattern.exec(line);
      if (header !== null && header[1] !== undefined) {
        current = startSession();
        current.packageName = header[1];
        started = true;
      }
    }
    const packageMatch = /\bpackage=([^\s,}]+)/.exec(line);
    if (packageMatch !== null && packageMatch[1] !== undefined) {
      if (current === undefined) {
        current = startSession();
      } else if (
        current.state !== undefined &&
        current.packageName !== undefined &&
        current.packageName !== packageMatch[1]
      ) {
        current = startSession();
      }
      if (!started) {
        current.packageName = packageMatch[1];
      }
    }
    if (current === undefined) continue;
    if (current.packageName === undefined && packageMatch?.[1] !== undefined) {
      current.packageName = packageMatch[1];
    }
    const activeMatch = /\bactive=(true|false)\b/.exec(line);
    if (activeMatch !== null && activeMatch[1] !== undefined) {
      current.active = activeMatch[1] === "true";
    }
    const state = parsePlaybackState(line);
    if (state !== undefined) current.state = state;
    const descriptionMatch = /\bdescription=(.+)$/.exec(line);
    if (descriptionMatch !== null && descriptionMatch[1] !== undefined) {
      const description = descriptionMatch[1].trim();
      if (description.length > 0) current.description = description;
    }
  }
  const result: Array<MediaSession> = [];
  for (const session of sessions) {
    if (session.packageName === undefined && session.state === undefined) continue;
    const entry: {
      packageName?: string;
      state: MediaPlaybackState;
      active?: boolean;
      description?: string;
    } = {
      state: session.state ?? "unknown",
    };
    if (session.packageName !== undefined) entry.packageName = session.packageName;
    if (session.active !== undefined) entry.active = session.active;
    if (session.description !== undefined) entry.description = session.description;
    result.push(entry);
  }
  return result;
};

export interface SelectMediaSessionOptions {
  readonly packageName?: string;
}

/** Pick the most relevant session, preferring active playing/paused sessions. */
export const selectMediaSession = (
  sessions: ReadonlyArray<MediaSession>,
  options: SelectMediaSessionOptions = {},
): MediaSession | undefined => {
  const candidates =
    options.packageName === undefined
      ? sessions
      : sessions.filter((session) => session.packageName === options.packageName);
  if (candidates.length === 0) return undefined;
  for (const state of ["playing", "buffering", "paused"] as const) {
    const active = candidates.find(
      (session) => session.active === true && session.state === state,
    );
    if (active !== undefined) return active;
  }
  for (const state of ["playing", "buffering", "paused"] as const) {
    const match = candidates.find((session) => session.state === state);
    if (match !== undefined) return match;
  }
  return candidates.find((session) => session.active === true) ?? candidates[0];
};
