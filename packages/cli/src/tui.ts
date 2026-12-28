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
  ballastResourceAnnotation,
  ballastSubscriptionAnnotation,
  errorMessage,
  resourcePaneKey,
  stdoutPaneKey,
  subscriptionPaneKey,
  runScript,
  type ResourceDefinition,
  type ResourceStatus,
  type RunObserver,
  type SubscriptionStatus,
} from "@ballast/core";

export type EntryTone = "info" | "warn" | "error" | "event" | "status" | "muted";
export type TuiRunStatus = "running" | "finished" | "failed";

export interface TuiEntry {
  readonly time: string;
  readonly tag: string;
  readonly tone: EntryTone;
  readonly text: string;
}

export interface TuiResourcePane {
  readonly id: string;
  kind: string;
  status: ResourceStatus;
  error: string | undefined;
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

export interface TuiState {
  readonly title: string;
  readonly stdout: TuiEntry[];
  readonly resources: TuiResourcePane[];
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

export class TuiModel {
  readonly state: TuiState;
  private readonly listeners: Array<() => void> = [];

  constructor(title: string) {
    this.state = {
      title,
      stdout: [],
      resources: [],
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

  private findResource(id: string): TuiResourcePane | undefined {
    return this.state.resources.find((resource) => resource.id === id);
  }

  private findSubscription(id: string): TuiSubscriptionPane | undefined {
    return this.state.subscriptions.find((subscription) => subscription.id === id);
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
      ...this.state.resources.map((resource) => resourcePaneKey(resource.id)),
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

export const makeTuiLogger = (model: TuiModel): Logger.Logger<unknown, void> =>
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

export const displayWidth = (text: string): number => {
  let width = 0;
  for (const char of text) {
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
}

const selectedRightPane = (state: TuiState): RightPane => {
  const selected = state.selectedKey;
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
    return {
      header: `${resource.id} (${resource.kind}) · ${status}`,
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

export const renderTui = (
  state: TuiState,
  size: TuiSize,
  options: { readonly color?: boolean } = {},
): { readonly frame: string; readonly lines: ReadonlyArray<string>; readonly maxScroll: number } => {
  const color = options.color === true;
  const columns = size.columns > 0 ? size.columns : 80;
  const rows = size.rows > 0 ? size.rows : 24;
  const bodyRows = Math.max(1, rows - 2);
  const desiredSidebar =
    columns >= 60
      ? Math.max(22, Math.min(34, Math.floor(columns * 0.3)))
      : columns >= 36
        ? Math.max(14, Math.floor(columns * 0.38))
        : Math.max(8, Math.floor(columns / 2) - 1);
  const sidebarWidth = Math.max(1, Math.min(Math.max(1, columns - 4), desiredSidebar));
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

  const allContentLines: string[] = [];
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
  if (allContentLines.length === 0) {
    allContentLines.push(ansi(color, "90", fitText(pane.empty, rightWidth)));
  }

  const contentHeight = Math.max(1, bodyRows - 1);
  const maxScroll = Math.max(0, allContentLines.length - contentHeight);
  const requestedScroll = state.scroll[state.selectedKey] ?? 0;
  const scrollOffset = Math.max(0, Math.min(maxScroll, requestedScroll));
  const start = Math.max(0, allContentLines.length - contentHeight - scrollOffset);
  const visibleContent = allContentLines.slice(start, start + contentHeight);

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
    else right = visibleContent[row - 1] ?? "";
    bodyLines.push(styledSide + ansi(color, "90", "│") + right);
  }

  const help = "↑/↓ select · PgUp/PgDn scroll · End follow · q quit";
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

const interactiveRun = (
  scriptPath: string,
  resources: readonly ResourceDefinition<any, any>[],
  config: unknown,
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
      const logger = makeTuiLogger(model);

      const terminalColumns = yield* terminal.columns;
      const terminalRows = yield* terminal.rows;
      const sizeRef = yield* Effect.sync(() => ({
        current: {
          columns: terminalColumns > 0 ? terminalColumns : 80,
          rows: terminalRows > 0 ? terminalRows : 24,
        },
      }));
      const maxScrollRef = { current: 0 };

      yield* terminal.display("\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H");
      yield* Effect.addFinalizer(() =>
        terminal.display("\x1b[0m\x1b[?25h\x1b[?1049l").pipe(Effect.ignore),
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

      const runFiber = yield* Effect.forkChild(
        runScript(scriptPath, resources, config, { observer }).pipe(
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
        const next = yield* Queue.take(input).pipe(
          Effect.catchTag("Done", () => Effect.succeed(undefined)),
        );
        if (next === undefined) break;
        const key = next.key;
        if (
          key.name === "q" ||
          key.name === "escape" ||
          (key.ctrl && key.name === "c") ||
          (key.ctrl && key.name === "d")
        ) {
          break;
        }
        if (key.name === "up" || key.name === "k") {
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

export const runTui = (
  scriptPath: string,
  resources: readonly ResourceDefinition<any, any>[],
  config: unknown,
): Effect.Effect<void, unknown, Terminal.Terminal | Path.Path> =>
  interactiveRun(scriptPath, resources, config);
