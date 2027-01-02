import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import {
  Cause,
  Effect,
  Exit,
  Fiber,
  Formatter,
  Logger,
  Queue,
  Path,
  References,
  Terminal,
} from "effect";
import {
  artifactPaneKey,
  ballastResourceAnnotation,
  ballastSubscriptionAnnotation,
  errorMessage,
  resourcePaneKey,
  stdoutPaneKey,
  subscriptionPaneKey,
  webSocketPaneKey,
  runScript,
  type ArtifactDeclarationInfo,
  type ArtifactRequestInfo,
  type ResourceDefinition,
  type ResourceStatus,
  type RunObserver,
  type RunScriptOptions,
  type ServerClientInfo,
  type SocketMessageInfo,
  type SubscriptionStatus,
  type WebSocketInfo,
  type WebSocketStatus,
} from "@ballast/core";

export type EntryTone = "info" | "warn" | "error" | "event" | "status" | "muted";
export type TuiRunStatus = "running" | "finished" | "failed";

export interface TuiEntry {
  readonly time: string;
  readonly tag: string;
  readonly tone: EntryTone;
  readonly text: string;
}

export interface TuiArtifactPane {
  readonly name: string;
  title: string | undefined;
  description: string | undefined;
  url: string | undefined;
  readonly entries: TuiEntry[];
}

export interface TuiResourcePane {
  readonly id: string;
  kind: string;
  status: ResourceStatus;
  error: string | undefined;
  serverAddress: string | undefined;
  serverClients: number;
  serverMessages: number;
  readonly entries: TuiEntry[];
}

export interface TuiSubscriptionPane {
  readonly id: string;
  display: string | undefined;
  type: string | undefined;
  status: SubscriptionStatus;
  error: string | undefined;
  readonly entries: TuiEntry[];
}

export interface TuiWebSocketPane {
  readonly id: string;
  url: string;
  protocols: ReadonlyArray<string>;
  status: WebSocketStatus;
  error: string | undefined;
  readonly entries: TuiEntry[];
}

export interface TuiState {
  readonly title: string;
  readonly artifacts: TuiArtifactPane[];
  readonly stdout: TuiEntry[];
  readonly resources: TuiResourcePane[];
  readonly webSockets: TuiWebSocketPane[];
  readonly subscriptions: TuiSubscriptionPane[];
  selectedKey: string;
  readonly scroll: Record<string, number>;
  runStatus: TuiRunStatus;
  runError: string | undefined;
}

export interface TuiSize {
  readonly columns: number;
  readonly rows: number;
}

const MAX_ENTRIES_PER_PANE = 5000;

export const sanitizeText = (text: string): string =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "") // oxlint-disable-line no-control-regex -- stripping terminal output requires control characters
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ""); // oxlint-disable-line no-control-regex -- stripping terminal output requires control characters

const formatClock = (date: Date): string => {
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return (
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes()) +
    ":" +
    pad(date.getSeconds()) +
    "." +
    pad(date.getMilliseconds(), 3)
  );
};

const nowClock = (): string => formatClock(new Date());

export const stringifyEvent = (value: unknown): string => {
  const seen = new WeakSet<object>();
  try {
    const json = JSON.stringify(
      value,
      (_key, item: unknown) => {
        if (typeof item === "bigint") return item.toString();
        if (typeof item === "object" && item !== null) {
          if (seen.has(item)) return "[Circular]";
          seen.add(item);
        }
        return item;
      },
      2,
    );
    return json ?? String(value);
  } catch {
    return String(value);
  }
};

const pushEntry = (entries: TuiEntry[], entry: TuiEntry): void => {
  entries.push({ ...entry, text: sanitizeText(entry.text) });
  if (entries.length > MAX_ENTRIES_PER_PANE) {
    entries.splice(0, entries.length - MAX_ENTRIES_PER_PANE);
  }
};

const outputCount = (entries: ReadonlyArray<TuiEntry>): number =>
  entries.reduce((count, entry) => (entry.tag === "STATUS" ? count : count + 1), 0);

const formatSocketMessage = (message: SocketMessageInfo): string => {
  const arrow = message.direction === "inbound" ? "←" : "→";
  const preview =
    message.preview === undefined ? "" : ` ${JSON.stringify(message.preview)}`;
  return `${arrow} ${message.kind} ${message.bytes}B${preview}`;
};

export class TuiModel {
  readonly state: TuiState;
  private readonly listeners: Array<() => void> = [];

  constructor(title: string) {
    this.state = {
      title,
      artifacts: [],
      stdout: [],
      resources: [],
      webSockets: [],
      subscriptions: [],
      selectedKey: stdoutPaneKey,
      scroll: {},
      runStatus: "running",
      runError: undefined,
    };
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  private findArtifact(name: string): TuiArtifactPane | undefined {
    return this.state.artifacts.find((artifact) => artifact.name === name);
  }

  private findResource(id: string): TuiResourcePane | undefined {
    return this.state.resources.find((resource) => resource.id === id);
  }

  private findSubscription(id: string): TuiSubscriptionPane | undefined {
    return this.state.subscriptions.find((subscription) => subscription.id === id);
  }

  private findWebSocket(id: string): TuiWebSocketPane | undefined {
    return this.state.webSockets.find((webSocket) => webSocket.id === id);
  }

  declareWebSockets(webSockets: ReadonlyArray<WebSocketInfo>): void {
    for (const info of webSockets) {
      const existing = this.findWebSocket(info.id);
      if (existing === undefined) {
        const pane: TuiWebSocketPane = {
          id: info.id,
          url: info.url,
          protocols: info.protocols ?? [],
          status: "connecting",
          error: undefined,
          entries: [],
        };
        pushEntry(pane.entries, {
          time: nowClock(),
          tag: "STATUS",
          tone: "warn",
          text: "connecting",
        });
        this.state.webSockets.push(pane);
      } else {
        existing.protocols = info.protocols ?? [];
      }
    }
    this.notify();
  }

  setWebSocketStatus(id: string, status: WebSocketStatus, detail?: string): void {
    let pane = this.findWebSocket(id);
    if (pane === undefined) {
      pane = {
        id,
        url: id.startsWith("ws:") ? id.slice("ws:".length) : id,
        protocols: [],
        status: "connecting",
        error: undefined,
        entries: [],
      };
      this.state.webSockets.push(pane);
    }
    if (pane.status === status && pane.error === detail) return;
    pane.status = status;
    pane.error = status === "failed" ? detail : undefined;
    const suffix = detail === undefined ? "" : ": " + detail;
    const text =
      status === "connecting"
        ? "connecting" + suffix
        : status === "connected"
          ? "connected" + suffix
          : status === "disconnected"
            ? "disconnected" + suffix
            : "failed" + suffix;
    const tone: EntryTone =
      status === "failed"
        ? "error"
        : status === "connected"
          ? "status"
          : status === "disconnected"
            ? "muted"
            : "warn";
    pushEntry(pane.entries, { time: nowClock(), tag: "STATUS", tone, text });
    this.notify();
  }

  addWebSocketMessage(id: string, message: SocketMessageInfo): void {
    let pane = this.findWebSocket(id);
    if (pane === undefined) {
      pane = {
        id,
        url: id.startsWith("ws:") ? id.slice("ws:".length) : id,
        protocols: [],
        status: "connected",
        error: undefined,
        entries: [],
      };
      this.state.webSockets.push(pane);
    }
    const prefix = message.connectionId === undefined ? "" : `#${message.connectionId} `;
    pushEntry(pane.entries, {
      time: nowClock(),
      tag: "MSG",
      tone: message.direction === "inbound" ? "event" : "info",
      text: prefix + formatSocketMessage(message),
    });
    this.notify();
  }

  setServerListening(id: string, address: string): void {
    const pane = this.findResource(id);
    if (pane === undefined) return;
    pane.serverAddress = address;
    this.notify();
  }

  addServerClientConnected(id: string, client: ServerClientInfo): void {
    const pane = this.findResource(id);
    if (pane === undefined) return;
    pane.serverClients += 1;
    const details = [client.remote, client.path].filter(
      (value): value is string => value !== undefined && value.length > 0,
    );
    pushEntry(pane.entries, {
      time: nowClock(),
      tag: "CLIENT",
      tone: "status",
      text: `+ ${client.id}${details.length > 0 ? ` (${details.join(", ")})` : ""}`,
    });
    this.notify();
  }

  addServerClientDisconnected(id: string, clientId: string): void {
    const pane = this.findResource(id);
    if (pane === undefined) return;
    pane.serverClients = Math.max(0, pane.serverClients - 1);
    pushEntry(pane.entries, {
      time: nowClock(),
      tag: "CLIENT",
      tone: "muted",
      text: `- ${clientId}`,
    });
    this.notify();
  }

  addServerMessage(id: string, message: SocketMessageInfo): void {
    const pane = this.findResource(id);
    if (pane === undefined) return;
    pane.serverMessages += 1;
    const prefix = message.connectionId === undefined ? "" : `[${message.connectionId}] `;
    pushEntry(pane.entries, {
      time: nowClock(),
      tag: "MSG",
      tone: message.direction === "inbound" ? "event" : "info",
      text: prefix + formatSocketMessage(message),
    });
    this.notify();
  }

  declareArtifacts(artifacts: ReadonlyArray<ArtifactDeclarationInfo>): void {
    for (const info of artifacts) {
      let pane = this.findArtifact(info.name);
      if (pane === undefined) {
        pane = {
          name: info.name,
          title: info.title,
          description: info.description,
          url: info.url,
          entries: [],
        };
        this.state.artifacts.push(pane);
      } else {
        pane.title = info.title;
        pane.description = info.description;
        pane.url = info.url;
      }
    }
    this.notify();
  }

  addArtifactRequest(request: ArtifactRequestInfo): void {
    const pane =
      request.artifact === undefined
        ? this.state.artifacts.length === 1
          ? this.state.artifacts[0]
          : undefined
        : this.findArtifact(request.artifact);
    if (pane === undefined) return;
    const payload =
      request.payload === undefined || request.payload === null
        ? ""
        : " " + JSON.stringify(request.payload);
    pushEntry(pane.entries, {
      time: nowClock(),
      tag: "API",
      tone: "info",
      text: `${request.procedure}${payload}`,
    });
    this.notify();
  }

  declareResources(resources: ReadonlyArray<{ readonly id: string; readonly kind: string }>): void {
    for (const info of resources) {
      const existing = this.findResource(info.id);
      if (existing === undefined) {
        this.state.resources.push({
          id: info.id,
          kind: info.kind,
          status: "pending",
          error: undefined,
          serverAddress: undefined,
          serverClients: 0,
          serverMessages: 0,
          entries: [],
        });
      } else {
        existing.kind = info.kind;
      }
    }
    this.notify();
  }

  declareSubscriptions(
    subscriptions: ReadonlyArray<{
      readonly id: string;
      readonly display?: string;
      readonly type?: string;
    }>,
  ): void {
    for (const info of subscriptions) {
      const existing = this.findSubscription(info.id);
      if (existing === undefined) {
        this.state.subscriptions.push({
          id: info.id,
          display: info.display,
          type: info.type,
          status: "pending",
          error: undefined,
          entries: [],
        });
      } else {
        existing.display = info.display;
        existing.type = info.type;
      }
    }
    this.notify();
  }

  setResourceStatus(id: string, status: ResourceStatus, error?: string): void {
    let pane = this.findResource(id);
    if (pane === undefined) {
      pane = {
        id,
        kind: "",
        status: "pending",
        error: undefined,
        serverAddress: undefined,
        serverClients: 0,
        serverMessages: 0,
        entries: [],
      };
      this.state.resources.push(pane);
    }
    if (pane.status === status && pane.error === error) return;
    const previousStatus = pane.status;
    pane.status = status;
    pane.error = status === "failed" ? error : undefined;
    if (status === "pending") return;
    const tone: EntryTone =
      status === "failed"
        ? "error"
        : status === "connected"
          ? "status"
          : status === "disconnected"
            ? "muted"
            : "warn";
    const suffix = error === undefined ? "" : ": " + error;
    const text =
      status === "connecting"
        ? "connecting" + suffix
        : status === "connected"
          ? (previousStatus === "reconnecting" ? "reconnected" : "connected") + suffix
          : status === "reconnecting"
            ? "reconnecting" + suffix
            : status === "disconnected"
              ? "disconnected" + suffix
              : "failed" + suffix;
    pushEntry(pane.entries, { time: nowClock(), tag: "STATUS", tone, text });
    this.notify();
  }

  setSubscriptionStatus(id: string, status: SubscriptionStatus, error?: string): void {
    let pane = this.findSubscription(id);
    if (pane === undefined) {
      pane = {
        id,
        display: undefined,
        type: undefined,
        status: "pending",
        error: undefined,
        entries: [],
      };
      this.state.subscriptions.push(pane);
    }
    if (pane.status === status && pane.error === error) return;
    pane.status = status;
    pane.error = error;
    if (status === "pending") return;
    const tone: EntryTone = status === "failed" ? "error" : "status";
    const text =
      status === "active"
        ? "listening"
        : "failed" + (error === undefined ? "" : ": " + error);
    pushEntry(pane.entries, { time: nowClock(), tag: "STATUS", tone, text });
    this.notify();
  }

  addSubscriptionEvent(id: string, event: unknown): void {
    let pane = this.findSubscription(id);
    if (pane === undefined) {
      pane = {
        id,
        display: undefined,
        type: undefined,
        status: "active",
        error: undefined,
        entries: [],
      };
      this.state.subscriptions.push(pane);
    }
    pushEntry(pane.entries, {
      time: nowClock(),
      tag: "EVENT",
      tone: "event",
      text: stringifyEvent(event),
    });
    this.notify();
  }

  addLog(paneKey: string, entry: TuiEntry): void {
    if (paneKey.startsWith("resource:")) {
      const pane = this.findResource(paneKey.slice("resource:".length));
      if (pane !== undefined) {
        pushEntry(pane.entries, entry);
        this.notify();
        return;
      }
    } else if (paneKey.startsWith("subscription:")) {
      const pane = this.findSubscription(paneKey.slice("subscription:".length));
      if (pane !== undefined) {
        pushEntry(pane.entries, entry);
        this.notify();
        return;
      }
    }
    pushEntry(this.state.stdout, entry);
    this.notify();
  }

  setRunStatus(status: TuiRunStatus, error?: string): void {
    if (this.state.runStatus !== "running") return;
    this.state.runStatus = status;
    this.state.runError = error;
    if (status === "failed" && error !== undefined) {
      pushEntry(this.state.stdout, {
        time: nowClock(),
        tag: "ERROR",
        tone: "error",
        text: error,
      });
    }
    this.notify();
  }

  selectableKeys(): string[] {
    return [
      stdoutPaneKey,
      ...this.state.artifacts.map((artifact) => artifactPaneKey(artifact.name)),
      ...this.state.resources.map((resource) => resourcePaneKey(resource.id)),
      ...this.state.webSockets.map((webSocket) => webSocketPaneKey(webSocket.id)),
      ...this.state.subscriptions.map((subscription) => subscriptionPaneKey(subscription.id)),
    ];
  }

  moveSelection(delta: number): void {
    const keys = this.selectableKeys();
    const current = Math.max(0, keys.indexOf(this.state.selectedKey));
    const next = Math.max(0, Math.min(keys.length - 1, current + delta));
    const key = keys[next];
    if (key !== undefined && key !== this.state.selectedKey) {
      this.state.selectedKey = key;
      this.notify();
    }
  }

  scrollSelected(delta: number, maxOffset: number): void {
    const key = this.state.selectedKey;
    const current = this.state.scroll[key] ?? 0;
    const next = Math.max(0, Math.min(Math.max(0, maxOffset), current + delta));
    if (next !== current) {
      this.state.scroll[key] = next;
      this.notify();
    }
  }

  clampSelectedScroll(maxOffset: number): void {
    const key = this.state.selectedKey;
    const current = this.state.scroll[key] ?? 0;
    if (current > maxOffset) this.state.scroll[key] = maxOffset;
  }
}

export const makeTuiObserver = (model: TuiModel): RunObserver => ({
  artifactsDeclared: (artifacts) => model.declareArtifacts(artifacts),
  artifactRequest: (request) => model.addArtifactRequest(request),
  resourcesDeclared: (resources) => model.declareResources(resources),
  subscriptionsDeclared: (subscriptions) => model.declareSubscriptions(subscriptions),
  resourceChanged: (id, status, error) => {
    if (error === undefined) model.setResourceStatus(id, status);
    else model.setResourceStatus(id, status, error);
  },
  subscriptionChanged: (id, status, error) => {
    if (error === undefined) model.setSubscriptionStatus(id, status);
    else model.setSubscriptionStatus(id, status, error);
  },
  subscriptionEvent: (id, event) => model.addSubscriptionEvent(id, event),
  webSocketsDeclared: (webSockets) => model.declareWebSockets(webSockets),
  webSocketChanged: (id, status, detail) => {
    if (detail === undefined) model.setWebSocketStatus(id, status);
    else model.setWebSocketStatus(id, status, detail);
  },
  webSocketMessage: (id, message) => model.addWebSocketMessage(id, message),
  serverListening: (id, address) => model.setServerListening(id, address),
  serverClientConnected: (id, client) => model.addServerClientConnected(id, client),
  serverClientDisconnected: (id, clientId) => model.addServerClientDisconnected(id, clientId),
  serverMessage: (id, message) => model.addServerMessage(id, message),
});

const logTone = (level: string): EntryTone => {
  switch (level) {
    case "WARN":
      return "warn";
    case "ERROR":
    case "FATAL":
      return "error";
    case "DEBUG":
    case "TRACE":
      return "muted";
    default:
      return "info";
  }
};

export interface TuiLogHook {
  readonly level: "debug" | "info" | "warning" | "error";
  readonly message: string;
  readonly unitName?: string;
}

const hookLevel = (level: string): TuiLogHook["level"] => {
  switch (level) {
    case "DEBUG":
      return "debug";
    case "WARN":
    case "WARNING":
      return "warning";
    case "ERROR":
    case "FATAL":
      return "error";
    default:
      return "info";
  }
};

export const makeTuiLogger = (
  model: TuiModel,
  onLog?: (line: TuiLogHook) => void,
): Logger.Logger<unknown, void> =>
  Logger.make<unknown, void>((options) => {
    const annotations = options.fiber.getRef(References.CurrentLogAnnotations);
    const resource = annotations[ballastResourceAnnotation];
    const subscription = annotations[ballastSubscriptionAnnotation];
    const paneKey =
      typeof resource === "string"
        ? resourcePaneKey(resource)
        : typeof subscription === "string"
          ? subscriptionPaneKey(subscription)
          : stdoutPaneKey;
    const level = String(options.logLevel).toUpperCase();
    const messages = Array.isArray(options.message) ? options.message : [options.message];
    const parts = messages.map((message) =>
      typeof message === "string" ? message : Formatter.format(message, { space: 2 }),
    );
    let text = parts.join(" ");
    if (options.cause.reasons.length > 0) {
      const cause = Cause.pretty(options.cause);
      text = text.length > 0 ? text + "\n" + cause : cause;
    }
    onLog?.({
      level: hookLevel(level),
      message: text,
      ...(typeof resource === "string"
        ? { unitName: resource }
        : typeof subscription === "string"
          ? { unitName: subscription }
          : {}),
    });
    model.addLog(paneKey, {
      time: formatClock(options.date),
      tag: level,
      tone: logTone(level),
      text,
    });
  });

const charWidth = (codePoint: number): number => {
  if (codePoint === 0) return 0;
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (codePoint >= 0x300 && codePoint <= 0x36f) return 0;
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff)
  ) {
    return 2;
  }
  return 1;
};

const stripTerminalEscapes = (text: string): string =>
  text
    .replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "") // oxlint-disable-line no-control-regex -- stripping terminal escape sequences
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ""); // oxlint-disable-line no-control-regex -- stripping terminal escape sequences

export const displayWidth = (text: string): number => {
  let width = 0;
  for (const char of stripTerminalEscapes(text)) {
    const codePoint = char.codePointAt(0);
    if (codePoint !== undefined) width += charWidth(codePoint);
  }
  return width;
};

const truncateWidth = (text: string, width: number): string => {
  if (width <= 0) return "";
  let used = 0;
  let out = "";
  for (const char of text) {
    const codePoint = char.codePointAt(0);
    const charW = codePoint === undefined ? 1 : charWidth(codePoint);
    if (used + charW > width) break;
    out += char;
    used += charW;
  }
  return out;
};

const fitText = (text: string, width: number): string => {
  if (width <= 0) return "";
  if (displayWidth(text) <= width) return text;
  if (width === 1) return "…";
  return truncateWidth(text, width - 1) + "…";
};

const padPlain = (text: string, width: number): string => {
  const fitted = truncateWidth(text, width);
  return fitted + " ".repeat(Math.max(0, width - displayWidth(fitted)));
};

const wrapText = (text: string, width: number): string[] => {
  const limit = Math.max(1, width);
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (paragraph.length === 0) {
      lines.push("");
      continue;
    }
    let current = "";
    let used = 0;
    for (const char of paragraph) {
      const codePoint = char.codePointAt(0);
      const charW = codePoint === undefined ? 1 : charWidth(codePoint);
      if (used + charW > limit && current.length > 0) {
        lines.push(current);
        current = "";
        used = 0;
      }
      current += char;
      used += charW;
    }
    lines.push(current);
  }
  return lines;
};

const ansi = (enabled: boolean, code: string, text: string): string =>
  enabled ? `\x1b[${code}m${text}\x1b[0m` : text;

const tagColor = (tone: EntryTone): string | undefined => {
  switch (tone) {
    case "error":
      return "31";
    case "warn":
      return "33";
    case "event":
      return "35";
    case "status":
      return "32";
    case "muted":
      return "90";
    default:
      return "36";
  }
};

const statusIcon = (status: string): string => {
  switch (status) {
    case "connected":
    case "active":
    case "listening":
      return "●";
    case "connecting":
      return "◐";
    case "reconnecting":
      return "↻";
    case "disconnected":
      return "◌";
    case "failed":
      return "✗";
    default:
      return "○";
  }
};

const styleStatus = (color: boolean, status: TuiRunStatus): string => {
  switch (status) {
    case "finished":
      return ansi(color, "32", "✓ finished");
    case "failed":
      return ansi(color, "31", "✗ failed");
    default:
      return ansi(color, "33", "● running");
  }
};

interface SidebarLine {
  readonly text: string;
  readonly key?: string;
  readonly dim?: boolean;
}

const buildSidebar = (state: TuiState): SidebarLine[] => {
  const lines: SidebarLine[] = [];
  lines.push({ text: "OUTPUT", dim: true });
  const stdoutCount = outputCount(state.stdout);
  lines.push({
    text:
      (state.selectedKey === stdoutPaneKey ? "▸ " : "  ") +
      "stdout" +
      (stdoutCount > 0 ? ` (${stdoutCount})` : ""),
    key: stdoutPaneKey,
  });

  lines.push({ text: "ARTIFACTS", dim: true });
  if (state.artifacts.length === 0) {
    lines.push({ text: "  (none)", dim: true });
  } else {
    for (const artifact of state.artifacts) {
      const key = artifactPaneKey(artifact.name);
      const label =
        artifact.title === undefined || artifact.title === artifact.name
          ? artifact.name
          : `${artifact.title} (${artifact.name})`;
      const count = outputCount(artifact.entries);
      lines.push({
        text:
          (state.selectedKey === key ? "▸ " : "  ") +
          "● " +
          label +
          (count > 0 ? ` (${count})` : ""),
        key,
      });
    }
  }

  lines.push({ text: "RESOURCES", dim: true });
  if (state.resources.length === 0) {
    lines.push({ text: "  (none)", dim: true });
  } else {
    for (const resource of state.resources) {
      const key = resourcePaneKey(resource.id);
      const count = outputCount(resource.entries);
      lines.push({
        text:
          (state.selectedKey === key ? "▸ " : "  ") +
          statusIcon(resource.status) +
          " " +
          resource.id +
          (count > 0 ? ` (${count})` : ""),
        key,
      });
    }
  }

  lines.push({ text: "WEBSOCKETS", dim: true });
  if (state.webSockets.length === 0) {
    lines.push({ text: "  (none)", dim: true });
  } else {
    for (const webSocket of state.webSockets) {
      const key = webSocketPaneKey(webSocket.id);
      const count = outputCount(webSocket.entries);
      lines.push({
        text:
          (state.selectedKey === key ? "▸ " : "  ") +
          statusIcon(webSocket.status) +
          " " +
          webSocket.url +
          (count > 0 ? ` (${count})` : ""),
        key,
      });
    }
  }

  lines.push({ text: "SUBSCRIPTIONS", dim: true });
  if (state.subscriptions.length === 0) {
    lines.push({ text: "  (none)", dim: true });
  } else {
    for (const subscription of state.subscriptions) {
      const key = subscriptionPaneKey(subscription.id);
      const count = outputCount(subscription.entries);
      const label = subscription.display ?? subscription.id;
      lines.push({
        text:
          (state.selectedKey === key ? "▸ " : "  ") +
          statusIcon(subscription.status) +
          " " +
          label +
          (count > 0 ? ` (${count})` : ""),
        key,
      });
    }
  }
  return lines;
};

interface RightPane {
  readonly header: string;
  readonly headerTone: EntryTone;
  readonly entries: ReadonlyArray<TuiEntry>;
  readonly empty: string;
  readonly link?: string;
}

const selectedRightPane = (state: TuiState): RightPane => {
  const selected = state.selectedKey;
  if (selected.startsWith("artifact:")) {
    const name = selected.slice("artifact:".length);
    const artifact = state.artifacts.find((item) => item.name === name);
    if (artifact === undefined) {
      return { header: name, headerTone: "muted", entries: [], empty: "(artifact not found)" };
    }
    const label =
      artifact.title === undefined || artifact.title === artifact.name
        ? artifact.name
        : `${artifact.title} (${artifact.name})`;
    return {
      header: `${label} · artifact`,
      headerTone: "status",
      entries: artifact.entries,
      empty: "(no URL)",
      ...(artifact.url === undefined ? {} : { link: artifact.url }),
    };
  }
  if (selected === stdoutPaneKey) {
    const count = outputCount(state.stdout);
    return {
      header: `stdout · ${count} ${count === 1 ? "line" : "lines"}`,
      headerTone: "info",
      entries: state.stdout,
      empty: state.runStatus === "running" ? "(waiting for output…)" : "(no output)",
    };
  }
  if (selected.startsWith("resource:")) {
    const id = selected.slice("resource:".length);
    const resource = state.resources.find((item) => item.id === id);
    if (resource === undefined) {
      return {
        header: id,
        headerTone: "muted",
        entries: [],
        empty: "(resource not found)",
      };
    }
    const status =
      resource.status +
      (resource.status === "failed" && resource.error !== undefined
        ? ` · ${resource.error}`
        : "");
    const server =
      resource.serverAddress === undefined
        ? ""
        : ` · ${resource.serverAddress} · ${resource.serverClients} ${resource.serverClients === 1 ? "client" : "clients"} · ${resource.serverMessages} ${resource.serverMessages === 1 ? "msg" : "msgs"}`;
    return {
      header: `${resource.id} (${resource.kind}) · ${status}${server}`,
      headerTone:
        resource.status === "failed"
          ? "error"
          : resource.status === "connecting" || resource.status === "reconnecting"
            ? "warn"
            : resource.status === "connected"
              ? "status"
              : "muted",
      entries: resource.entries,
      empty: resource.status === "connected" ? "(no logs)" : "(waiting…)",
    };
  }
  if (selected.startsWith("websocket:")) {
    const id = selected.slice("websocket:".length);
    const webSocket = state.webSockets.find((item) => item.id === id);
    if (webSocket === undefined) {
      return {
        header: id,
        headerTone: "muted",
        entries: [],
        empty: "(websocket not found)",
      };
    }
    const status =
      webSocket.status +
      (webSocket.status === "failed" && webSocket.error !== undefined
        ? ` · ${webSocket.error}`
        : "");
    const protocols =
      webSocket.protocols.length === 0 ? "" : ` · ${webSocket.protocols.join(", ")}`;
    const count = outputCount(webSocket.entries);
    return {
      header: `${webSocket.url}${protocols} · ${status} · ${count} ${count === 1 ? "msg" : "msgs"}`,
      headerTone:
        webSocket.status === "failed"
          ? "error"
          : webSocket.status === "connected"
            ? "status"
            : webSocket.status === "disconnected"
              ? "muted"
              : "warn",
      entries: webSocket.entries,
      empty: "(no messages yet)",
    };
  }
  const id = selected.slice("subscription:".length);
  const subscription = state.subscriptions.find((item) => item.id === id);
  if (subscription === undefined) {
    return {
      header: id,
      headerTone: "muted",
      entries: [],
      empty: "(subscription not found)",
    };
  }
  const label =
    subscription.display === undefined || subscription.display === subscription.id
      ? subscription.id
      : `${subscription.display} (${subscription.id})`;
  const headerParts = [label];
  if (subscription.type !== undefined) {
    headerParts.push(subscription.type);
    if (subscription.status !== "active") headerParts.push(subscription.status);
  } else {
    headerParts.push(subscription.status);
  }
  return {
    header: headerParts.join(" · "),
    headerTone:
      subscription.status === "failed"
        ? "error"
        : subscription.status === "active"
          ? "status"
          : "muted",
    entries: subscription.entries,
    empty: "(no events yet)",
  };
};

const headerColor = (tone: EntryTone): string | undefined => {
  switch (tone) {
    case "error":
      return "31";
    case "warn":
      return "33";
    case "status":
      return "32";
    case "muted":
      return "90";
    default:
      return "1";
  }
};

const sidebarWidthFor = (columns: number): number => {
  const desiredSidebar =
    columns >= 60
      ? Math.max(22, Math.min(34, Math.floor(columns * 0.3)))
      : columns >= 36
        ? Math.max(14, Math.floor(columns * 0.38))
        : Math.max(8, Math.floor(columns / 2) - 1);
  return Math.max(1, Math.min(Math.max(1, columns - 4), desiredSidebar));
};

export const renderTui = (
  state: TuiState,
  size: TuiSize,
  options: { readonly color?: boolean } = {},
): { readonly frame: string; readonly lines: ReadonlyArray<string>; readonly maxScroll: number } => {
  const color = options.color === true;
  const columns = size.columns > 0 ? size.columns : 80;
  const rows = size.rows > 0 ? size.rows : 24;
  const bodyRows = Math.max(1, rows - 2);
  const sidebarWidth = sidebarWidthFor(columns);
  const rightWidth = Math.max(1, columns - sidebarWidth - 1);

  const statusText =
    state.runStatus === "finished"
      ? "✓ finished"
      : state.runStatus === "failed"
        ? "✗ failed"
        : "● running";
  const titleBudget = Math.max(0, columns - displayWidth(statusText) - 1);
  const leftTitle = truncateWidth(` ballast run · ${state.title}`, titleBudget);
  const titleGap = " ".repeat(
    Math.max(1, columns - displayWidth(leftTitle) - displayWidth(statusText)),
  );
  const topLine = ansi(color, "1", leftTitle) + titleGap + styleStatus(color, state.runStatus);

  const sidebar = buildSidebar(state);
  const selectedSidebarIndex = Math.max(
    0,
    sidebar.findIndex((line) => line.key === state.selectedKey),
  );
  let sidebarStart = 0;
  if (sidebar.length > bodyRows) {
    sidebarStart = Math.max(
      0,
      Math.min(sidebar.length - bodyRows, selectedSidebarIndex - Math.floor(bodyRows / 2)),
    );
  }
  const visibleSidebar = sidebar.slice(sidebarStart, sidebarStart + bodyRows);

  const pane = selectedRightPane(state);
  const headerToneCode = headerColor(pane.headerTone);
  const headerStyled =
    headerToneCode === undefined
      ? fitText(pane.header, rightWidth)
      : ansi(color, headerToneCode, fitText(pane.header, rightWidth));

  const pinnedLines: string[] = [];
  const allContentLines: string[] = [];
  if (pane.link !== undefined) {
    const url = pane.link;
    for (const segment of wrapText(url, rightWidth)) {
      pinnedLines.push(
        `\x1b]8;;${url}\x1b\\` +
          ansi(color, "36;4", segment) +
          "\x1b]8;;\x1b\\",
      );
    }
  }
  for (const entry of pane.entries) {
    const desiredPrefix = `${entry.time} ${entry.tag} `;
    const prefixLimit = Math.max(
      0,
      Math.min(
        displayWidth(desiredPrefix),
        rightWidth - Math.min(12, Math.max(4, Math.floor(rightWidth / 2))),
      ),
    );
    const prefixPlain = truncateWidth(desiredPrefix, prefixLimit);
    const prefixWidth = displayWidth(prefixPlain);
    const contentWidth = Math.max(1, rightWidth - prefixWidth);
    let styledPrefix: string;
    if (prefixPlain === desiredPrefix) {
      const code = tagColor(entry.tone);
      styledPrefix =
        ansi(color, "90", entry.time + " ") +
        ansi(color, code ?? "36", entry.tag) +
        " ";
    } else {
      styledPrefix = ansi(color, "90", prefixPlain);
    }
    const wrapped = wrapText(entry.text, contentWidth);
    wrapped.forEach((segment, index) => {
      const textTone =
        entry.tone === "error" ? "31" : entry.tone === "warn" ? "33" : undefined;
      const styledText =
        textTone === undefined ? segment : ansi(color, textTone, segment);
      if (index === 0) {
        allContentLines.push(styledPrefix + styledText);
      } else {
        allContentLines.push(" ".repeat(prefixWidth) + styledText);
      }
    });
  }
  if (allContentLines.length === 0 && pinnedLines.length === 0) {
    allContentLines.push(ansi(color, "90", fitText(pane.empty, rightWidth)));
  }

  const contentHeight = Math.max(0, bodyRows - 1 - pinnedLines.length);
  const maxScroll = Math.max(0, allContentLines.length - Math.max(1, contentHeight));
  const requestedScroll = state.scroll[state.selectedKey] ?? 0;
  const scrollOffset = Math.max(0, Math.min(maxScroll, requestedScroll));
  const start = Math.max(0, allContentLines.length - contentHeight - scrollOffset);
  const visibleContent =
    contentHeight === 0 ? [] : allContentLines.slice(start, start + contentHeight);

  const bodyLines: string[] = [];
  for (let row = 0; row < bodyRows; row++) {
    const sideLine = visibleSidebar[row];
    const plainSide = sideLine === undefined ? "" : fitText(sideLine.text, sidebarWidth);
    const paddedSide = padPlain(plainSide, sidebarWidth);
    let styledSide: string;
    if (sideLine?.key === state.selectedKey) {
      styledSide = ansi(color, "7", paddedSide);
    } else if (sideLine?.dim === true) {
      styledSide = ansi(color, "90", paddedSide);
    } else {
      styledSide = paddedSide;
    }
    let right = "";
    if (row === 0) right = headerStyled;
    else if (row - 1 < pinnedLines.length) right = pinnedLines[row - 1] ?? "";
    else right = visibleContent[row - 1 - pinnedLines.length] ?? "";
    bodyLines.push(styledSide + ansi(color, "90", "│") + right);
  }

  const help = "↑/↓ select · Enter open · PgUp/PgDn scroll · End follow · q quit";
  const scrollText = scrollOffset > 0 ? `↑ ${scrollOffset} lines (End to follow)` : "";
  const helpBudget = Math.max(0, columns - displayWidth(scrollText) - 1);
  const leftHelp = truncateWidth(help, helpBudget);
  const helpGap = " ".repeat(
    Math.max(1, columns - displayWidth(leftHelp) - displayWidth(scrollText)),
  );
  const footerLine =
    ansi(color, "90", leftHelp) +
    helpGap +
    (scrollText.length > 0 ? ansi(color, "33", truncateWidth(scrollText, columns)) : "");

  const lines = [topLine, ...bodyLines, footerLine];
  const frame = "\x1b[H" + lines.map((line) => line + "\x1b[K").join("\r\n") + "\x1b[0m";
  return { frame, lines, maxScroll };
};

const openUrl = (url: string): void => {
  const command: readonly [string, ReadonlyArray<string>] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command[0], command[1], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Opening a browser is best effort.
  }
};

const interactiveRun = (
  scriptPath: string,
  resources: readonly ResourceDefinition<any, any>[],
  config: unknown,
  options: RunTuiOptions = {},
): Effect.Effect<void, unknown, Terminal.Terminal | Path.Path> =>
  Effect.scoped(
    Effect.gen(function* () {
      const terminal = yield* Terminal.Terminal;
      const color = process.env.NO_COLOR === undefined;
      const title = scriptPath.split(/[\\/]/).pop() ?? scriptPath;
      const model = new TuiModel(title);
      const signals = yield* Queue.sliding<void>(1);
      const notify = () => {
        Queue.offerUnsafe(signals, undefined);
      };
      model.onChange(notify);
      const observer = makeTuiObserver(model);
      options.bindArtifactRequests?.((request) => observer.artifactRequest?.(request));
      const logger = makeTuiLogger(model, options.onLog);

      const terminalColumns = yield* terminal.columns;
      const terminalRows = yield* terminal.rows;
      const sizeRef = yield* Effect.sync(() => ({
        current: {
          columns: terminalColumns > 0 ? terminalColumns : 80,
          rows: terminalRows > 0 ? terminalRows : 24,
        },
      }));
      const maxScrollRef = { current: 0 };

      yield* terminal.display("\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H\x1b[?1000h\x1b[?1006h");
      yield* Effect.addFinalizer(() =>
        terminal.display("\x1b[?1006l\x1b[?1000l\x1b[0m\x1b[?25h\x1b[?1049l").pipe(Effect.ignore),
      );

      const quittingRef = { current: false };
      const failureRef: { current: { readonly error: unknown } | undefined } = {
        current: undefined,
      };

      const draw = Effect.gen(function*() {
        const rendered = renderTui(model.state, sizeRef.current, { color });
        model.clampSelectedScroll(rendered.maxScroll);
        maxScrollRef.current = rendered.maxScroll;
        yield* terminal.display(rendered.frame).pipe(Effect.ignore);
      });

      const renderFiber = yield* Effect.forkChild(
        Effect.gen(function*() {
          yield* draw;
          while (true) {
            yield* Queue.take(signals);
            yield* draw;
          }
        }),
      );

      const sizeFiber = yield* Effect.forkChild(
        Effect.gen(function*() {
          const queue = yield* terminal.size;
          while (true) {
            const next = yield* Queue.take(queue).pipe(
              Effect.catchTag("Done", () => Effect.succeed(undefined)),
            );
            if (next === undefined) break;
            sizeRef.current = next;
            notify();
          }
        }),
      );

      const input = yield* terminal.readInput;
      const events = yield* Queue.unbounded<
        | {
            readonly kind: "input";
            readonly value: {
              readonly key: {
                readonly name: string;
                readonly ctrl: boolean;
                readonly meta: boolean;
                readonly shift: boolean;
              };
            };
          }
        | { readonly kind: "mouse"; readonly direction: "up" | "down"; readonly x: number }
        | { readonly kind: "done" }
      >();
      yield* Effect.forkChild(
        Effect.gen(function* () {
          while (true) {
            const next = yield* Queue.take(input).pipe(
              Effect.catchTag("Done", () => Effect.succeed(undefined)),
            );
            if (next === undefined) {
              yield* Queue.offer(events, { kind: "done" });
              break;
            }
            yield* Queue.offer(events, { kind: "input", value: next });
          }
        }),
      );
      let mouseBuffer = "";
      const onStdinData = (chunk: Buffer | string): void => {
        mouseBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let consumed = 0;
        for (const match of mouseBuffer.matchAll(/\x1b\[<(\d+);(\d+);(\d+)[Mm]/g)) { // oxlint-disable-line no-control-regex -- parsing SGR mouse scroll events
          if (match.index !== undefined) consumed = match.index + match[0].length;
          const code = Number(match[1]);
          if ((code & 64) !== 64) continue;
          const direction = (code & 1) === 0 ? "up" : "down";
          const x = Number(match[2]);
          Queue.offerUnsafe(events, { kind: "mouse", direction, x });
        }
        const rest = mouseBuffer.slice(consumed);
        const lastEscape = rest.lastIndexOf("\x1b");
        mouseBuffer = lastEscape === -1 ? "" : rest.slice(lastEscape);
      };
      yield* Effect.sync(() => {
        process.stdin.on("data", onStdinData);
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.stdin.off("data", onStdinData);
        }),
      );

      const runFiber = yield* Effect.forkChild(
        runScript(scriptPath, resources, config, { ...options, observer }).pipe(
          Effect.provide(Logger.layer([logger])),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (quittingRef.current) return;
              if (Exit.isSuccess(exit)) {
                model.setRunStatus("finished");
              } else if (!Cause.hasInterruptsOnly(exit.cause)) {
                const failure = Cause.prettyErrors(exit.cause)[0] ??
                  new Error(Cause.pretty(exit.cause));
                failureRef.current = { error: failure };
                model.setRunStatus("failed", errorMessage(failure));
              }
            }),
          ),
        ),
      );

      const pageSize = () => Math.max(1, sizeRef.current.rows - 4);
      while (true) {
        const event = yield* Queue.take(events);
        if (event.kind === "done") break;
        if (event.kind === "mouse") {
          if (event.x > sidebarWidthFor(sizeRef.current.columns) + 1) {
            model.scrollSelected(
              event.direction === "up" ? 3 : -3,
              maxScrollRef.current,
            );
          } else {
            model.moveSelection(event.direction === "up" ? -1 : 1);
          }
          notify();
          continue;
        }
        const key = event.value.key;
        if (
          key.name === "q" ||
          key.name === "escape" ||
          (key.ctrl && key.name === "c") ||
          (key.ctrl && key.name === "d")
        ) {
          break;
        }
        if (key.name === "enter" || key.name === "return") {
          const selected = model.state.selectedKey;
          if (selected.startsWith("artifact:")) {
            const name = selected.slice("artifact:".length);
            const artifact = model.state.artifacts.find((item) => item.name === name);
            if (artifact?.url !== undefined) openUrl(artifact.url);
          }
        } else if (key.name === "up" || key.name === "k") {
          model.moveSelection(-1);
        } else if (key.name === "down" || key.name === "j") {
          model.moveSelection(1);
        } else if (key.name === "tab") {
          model.moveSelection(key.shift ? -1 : 1);
        } else if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
          model.scrollSelected(pageSize(), maxScrollRef.current);
        } else if (key.name === "pagedown") {
          model.scrollSelected(-pageSize(), maxScrollRef.current);
        } else if (key.name === "home" || key.name === "g") {
          model.scrollSelected(maxScrollRef.current, maxScrollRef.current);
        } else if (key.name === "end" || key.name === "G") {
          model.scrollSelected(-maxScrollRef.current, maxScrollRef.current);
        } else {
          continue;
        }
        notify();
      }

      quittingRef.current = true;
      yield* Fiber.interrupt(runFiber);
      yield* Fiber.interrupt(renderFiber);
      yield* Fiber.interrupt(sizeFiber);

      const failure = failureRef.current;
      if (failure !== undefined) {
        return yield* Effect.fail(failure.error);
      }
    }),
  );

export interface RunTuiOptions extends Omit<RunScriptOptions, "observer"> {
  readonly onLog?: (line: TuiLogHook) => void;
  readonly bindArtifactRequests?: (
    listener: (request: ArtifactRequestInfo) => void,
  ) => void;
}

export const runTui = (
  scriptPath: string,
  resources: readonly ResourceDefinition<any, any>[],
  config: unknown,
  options: RunTuiOptions = {},
): Effect.Effect<void, unknown, Terminal.Terminal | Path.Path> =>
  interactiveRun(scriptPath, resources, config, options);
