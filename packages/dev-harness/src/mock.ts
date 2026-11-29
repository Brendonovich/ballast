import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import type { CodingAgent, ProjectAgentSetup, ProjectOpenerInfo } from "@ballast/agent-protocol";
import { CODING_AGENTS, CODING_AGENT_CONFIG_FILES } from "@ballast/agent-protocol";
import type { ArtifactUrlSummary } from "@ballast/agent-protocol";
import type { CloudStatus } from "@ballast/agent-protocol";
import { cloudSignedOut } from "@ballast/agent-protocol";
import type { ConnectionSummary } from "@ballast/agent-protocol";
import type { ConnectionIntegration } from "@ballast/agent-protocol";
import type { AgentError, ParamValue } from "@ballast/agent-protocol";
import { agentError } from "@ballast/agent-protocol";
import type {
  EventHistoryEntry,
  EventHistorySubscription,
  EventRecord,
  LogEntry,
} from "@ballast/agent-protocol";
import type {
  ManifestDatabaseUnit,
  ManifestTopicUnit,
  ProjectConsentRequest,
  ProjectManifest,
  ProjectRequirement,
  ProjectSummary,
  SourceLocation,
  UnitSummary,
} from "@ballast/agent-protocol";
import { emptyProjectManifest } from "@ballast/agent-protocol";
import type {
  ConsentRequest,
  ManifestDiff,
  ParamView,
  ScriptDetail,
  ScriptManifest,
  ScriptSummary,
} from "@ballast/agent-protocol";
import { scriptView } from "@ballast/agent-protocol";
import type { HealthStatus, ServiceInfo } from "@ballast/agent-protocol";
import { AGENT_API_VERSION } from "@ballast/agent-protocol";
import type { ServiceEvent, ServiceSnapshot } from "@ballast/agent-protocol";
import type { ShareServersStatus } from "@ballast/agent-protocol";
import { AgentRpcs } from "@ballast/agent-protocol";

/**
 * A deterministic-ish in-memory agent used by tests and by the UI before the
 * real service exists. It implements the whole RPC group, mutates realistic
 * harness data and publishes the same state events the real service will.
 *
 * Start with `MockAgentLayer`; every call is connected through the real
 * Effect RPC machinery (see `RpcTest`).
 */

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const sourceSha256 = (content: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(content),
    );
    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  });

interface MockState {
  readonly info: ServiceInfo;
  readonly projects: ReadonlyMap<string, ProjectSummary>;
  readonly projectOrder: ReadonlyArray<string>;
  /** Keyed by `projectId + "\u0000" + scriptId`. */
  readonly scripts: ReadonlyMap<string, ScriptDetail>;
  readonly scriptOrder: ReadonlyArray<string>;
  readonly connections: ReadonlyMap<string, ConnectionSummary>;
  readonly connectionOrder: ReadonlyArray<string>;
  readonly consents: ReadonlyMap<string, ConsentRequest>;
  readonly consentOrder: ReadonlyArray<string>;
  readonly cloud: CloudStatus;
  readonly logs: ReadonlyArray<LogEntry>;
  readonly events: ReadonlyArray<EventRecord>;
  readonly nextLogSeq: number;
  readonly nextEventSeq: number;
  readonly nextProjectSeq: number;
  readonly artifactUrls: ReadonlyMap<string, ArtifactUrlSummary>;
  readonly artifactUrlOrder: ReadonlyArray<string>;
  readonly nextArtifactUrlSeq: number;
  /** Agents whose project config has the Ballast MCP server, by project id. */
  readonly agentConfigs: ReadonlyMap<string, ReadonlyArray<CodingAgent>>;
}

interface MockStoreService {
  readonly state: Ref.Ref<MockState>;
  /** Catalog reported by ListIntegrations; injected, the protocol owns no data. */
  readonly integrations: ReadonlyArray<ConnectionIntegration>;
  readonly changes: PubSub.PubSub<ServiceEvent>;
  readonly logEntries: PubSub.PubSub<LogEntry>;
  readonly eventRecords: PubSub.PubSub<EventRecord>;
}

class MockStore extends Context.Service<MockStore, MockStoreService>()(
  "ballast/agent-protocol/MockStore",
) {}

const base = Date.now() - 3 * HOUR;

const scriptKey = (projectId: string, scriptId: string): string =>
  `${projectId}\u0000${scriptId}`;

const mainProject: ProjectSummary = {
  id: "proj_main",
  name: "Main Channel",
  root: "/Users/streamer/Ballast/main",
  entry: "ballast.ts",
  enabled: true,
  status: "running",
  unitCount: 8,
  createdAt: base - 30 * 24 * HOUR,
  updatedAt: base + 2 * HOUR,
  issues: [
    {
      id: "unit-failed:redemption",
      kind: "unit-failed",
      severity: "error",
      title: "redemption failed",
      detail: "Twitch chat request failed before the redemption was redeemed",
      unit: "redemption",
      at: base + 2 * HOUR + 5 * MINUTE,
    },
    {
      id: "change-not-applied",
      kind: "change-not-applied",
      severity: "error",
      title: "Latest change not applied",
      detail: "ballast.ts:42:3 — Type 'string' is not assignable to type 'number'.",
      source: { file: "ballast.ts", line: 42, column: 3 },
      at: base + 2 * HOUR + 10 * MINUTE,
    },
    {
      id: "needs-consent",
      kind: "needs-consent",
      severity: "warning",
      title: "Consent required",
      detail: "Adds scopes: twitch:chat:read",
      at: base + 2 * HOUR + 15 * MINUTE,
    },
  ],
};

const altProject: ProjectSummary = {
  id: "proj_alt",
  name: "Second Channel",
  root: "/Users/streamer/Ballast/second",
  entry: "ballast.ts",
  enabled: false,
  status: "needs-user",
  unitCount: 3,
  createdAt: base - 12 * 24 * HOUR,
  updatedAt: base + 55 * MINUTE,
  issues: [
    {
      id: "connection-offline:obs/secondary",
      kind: "connection-offline",
      severity: "warning",
      title: "Second PC (secondary) offline",
      detail: "Connection obs/secondary is unconfigured",
      integration: "obs",
      slot: "secondary",
      connectionId: "obs/secondary",
      at: base + 54 * MINUTE,
    },
    {
      id: "needs-binding:obs/main",
      kind: "needs-binding",
      severity: "warning",
      title: "OBS (main) needs a connection",
      detail: "The Main Channel project is already using OBS main",
      integration: "obs",
      slot: "main",
      at: base + 54 * MINUTE + 30_000,
    },
    {
      id: "start-failed",
      kind: "start-failed",
      severity: "error",
      title: "Failed to start",
      detail: "Worker 2 exited before reporting ready",
      at: base + 55 * MINUTE,
    },
    {
      id: "worker-exited",
      kind: "worker-exited",
      severity: "error",
      title: "Worker exited",
      detail: "worker exited: exit code 1",
      at: base + 55 * MINUTE + 1_000,
    },
  ],
};

/** A project whose last worker exited; no auto-restart in the mock either. */
const failedProject: ProjectSummary = {
  id: "proj_failed",
  name: "Failed Channel",
  root: "/Users/streamer/Ballast/failed",
  entry: "ballast.ts",
  enabled: true,
  status: "failed",
  unitCount: 0,
  createdAt: base - 6 * 24 * HOUR,
  updatedAt: base + 40 * MINUTE,
  issues: [
    {
      id: "worker-exited",
      kind: "worker-exited",
      severity: "error",
      title: "Worker exited",
      detail: "worker exited: exit code 1",
      at: base + 40 * MINUTE,
    },
  ],
};

const param = (input: ParamView): ParamView => input;

/** The main project's entry. Unit sources point at the lines that declare them. */
const mainSourceLines: ReadonlyArray<string> = [
  'import * as Ballast from "@ballast/core";',
  'import * as OBS from "@ballast/module-obs";',
  'import * as Twitch from "@ballast/module-twitch";',
  'import { Effect } from "effect";',
  'import { DashboardApi } from "./src/api.ts";',
  "",
  'const db = Ballast.Database("main");',
  "",
  "export default Effect.gen(function* () {",
  '  const rewardTitle = yield* Ballast.Param.string("rewardTitle", {',
  '    title: "Reward title",',
  '    default: "Hydrate",',
  "  });",
  '  const scene = yield* Ballast.Param.enum("scene", {',
  '    title: "Scene",',
  '    options: OBS.options("main", "scenes"),',
  "  });",
  '  const holdSeconds = yield* Ballast.Param.number("holdSeconds", {',
  '    title: "Hold for (seconds)",',
  "    default: 5,",
  "  });",
  '  const thanks = yield* Ballast.Param.string("message", {',
  '    title: "Chat message",',
  '    default: "Thanks for the bits!",',
  "  });",
  '  const minBits = yield* Ballast.Param.number("minBits", { title: "Minimum bits", default: 100 });',
  "",
  '  const twitch = yield* Twitch.Connection("broadcaster");',
  '  const obs = yield* OBS.Connection("main");',
  '  const sceneSwitches = yield* Ballast.Store.counter("sceneSwitches", { initial: 0 });',
  "",
  '  yield* Ballast.Artifact("dashboard", {',
  '    title: "Stream dashboard",',
  '    entry: "./artifacts/dashboard/main.tsx",',
  "  });",
  '  yield* Ballast.Artifact("overlay", {',
  '    title: "Alert overlay",',
  '    entry: "./artifacts/overlay/main.ts",',
  "  });",
  "",
  "  yield* Ballast.Api.serve(DashboardApi, {",
  "    Snapshot: () => Effect.map(sceneSwitches.get, (count) => ({ sceneSwitches: count })),",
  "    ResetCounters: () => sceneSwitches.reset,",
  "  });",
  "",
  '  yield* Twitch.Redemption.subscribe("redemption", twitch, (event) =>',
  "    Effect.gen(function* () {",
  "      if (event.reward.title !== (yield* rewardTitle)) return;",
  "      yield* obs.setCurrentProgramScene(yield* scene);",
  "      yield* sceneSwitches.increment(1);",
  "      yield* db.insert({ kind: \"redemption\", user: event.user_login });",
  "      yield* Effect.log(`Redeemed ${event.reward.title}, holding ${yield* holdSeconds}s`);",
  "    }),",
  "  );",
  "",
  '  yield* Twitch.Cheer.subscribe("cheer", twitch, (event) =>',
  "    Effect.gen(function* () {",
  "      if (event.bits < (yield* minBits)) return;",
  "      yield* twitch.sendChatMessage(yield* thanks);",
  "    }),",
  "  );",
  "}) satisfies Ballast.Project;",
];

const mainSource = mainSourceLines.join("\n") + "\n";

/** The first line declaring `"name"`, as the planner would record it. */
const mainSourceOf = (name: string): SourceLocation | undefined => {
  const index = mainSourceLines.findIndex((line) => line.includes(`"${name}"`));
  const line = index === -1 ? undefined : mainSourceLines[index];
  if (line === undefined) return undefined;
  return { file: "ballast.ts", line: index + 1, column: line.search(/\S/) + 1 };
};

const sourceFor = (projectId: string, name: string): SourceLocation | undefined =>
  projectId === mainProject.id ? mainSourceOf(name) : undefined;

const withSource = (
  source: SourceLocation | undefined,
): { readonly source?: SourceLocation } => (source === undefined ? {} : { source });

const mockDatabases: Readonly<Record<string, ReadonlyArray<ManifestDatabaseUnit>>> = {
  [mainProject.id]: [{ name: "main", ...withSource(mainSourceOf("main")) }],
};

const redeemManifest: ScriptManifest = {
  params: [
    param({
      key: "rewardTitle",
      type: "string",
      title: "Reward title",
      default: "Hydrate",
      value: "Hydrate",
      required: true,
    }),
    param({
      key: "scene",
      type: "enum",
      title: "Scene",
      options: ["Starting Soon", "Game", "BRB", "Just Chatting"],
      optionsSource: { integration: "obs", slot: "main", source: "scenes" },
      value: "Game",
      required: true,
    }),
    param({
      key: "holdSeconds",
      type: "number",
      title: "Hold for (seconds)",
      description: "Switch back to the previous scene after this long. 0 keeps the scene.",
      default: 5,
      value: 5,
      required: false,
    }),
  ],
  connections: [
    {
      integration: "twitch",
      slot: "broadcaster",
      location: "either",
      connectionId: "twitch/broadcaster",
      connectionStatus: "connected",
    },
    {
      integration: "obs",
      slot: "main",
      location: "local",
      connectionId: "obs/main",
      connectionStatus: "connected",
    },
  ],
  topics: [
    {
      integration: "twitch",
      slot: "broadcaster",
      topic: "twitch/channel.channel_points_custom_reward_redemption.add",
      scopes: ["channel:read:redemptions"],
      onStale: "drop",
      maxAgeMs: 60_000,
      condition: { broadcaster_user_id: { slot: "broadcaster" } },
    },
  ],
  requests: [
    {
      integration: "obs",
      slot: "main",
      request: "obs/SetCurrentProgramScene",
      scopes: [],
    },
  ],
  unresolved: [],
  timers: [],
};

const cheerManifest: ScriptManifest = {
  params: [
    param({
      key: "message",
      type: "string",
      title: "Chat message",
      default: "Thanks for the bits!",
      value: "Thanks for the bits!",
      required: true,
    }),
    param({
      key: "minBits",
      type: "number",
      title: "Minimum bits",
      default: 100,
      required: false,
    }),
  ],
  connections: [
    {
      integration: "twitch",
      slot: "broadcaster",
      location: "either",
      connectionId: "twitch/broadcaster",
      connectionStatus: "connected",
    },
  ],
  topics: [
    {
      integration: "twitch",
      slot: "broadcaster",
      topic: "twitch/channel.cheer",
      scopes: ["bits:read"],
      onStale: "drop",
      maxAgeMs: 60_000,
      condition: { broadcaster_user_id: { slot: "broadcaster" } },
    },
  ],
  requests: [
    {
      integration: "twitch",
      slot: "broadcaster",
      request: "twitch/SendChatMessage",
      scopes: ["user:write:chat"],
    },
  ],
  unresolved: [],
  timers: [],
};

const tickManifest: ScriptManifest = {
  params: [
    param({
      key: "prefix",
      type: "string",
      title: "Prefix",
      default: ">",
      value: ">",
      required: false,
    }),
  ],
  connections: [
    {
      integration: "harness",
      slot: "main",
      location: "local",
      connectionId: "harness/main",
      connectionStatus: "connected",
    },
  ],
  topics: [
    {
      integration: "harness",
      slot: "main",
      topic: "harness/tick",
      scopes: ["harness:read"],
      onStale: "drop",
      maxAgeMs: 60_000,
    },
  ],
  requests: [
    {
      integration: "harness",
      slot: "main",
      request: "harness/*",
      scopes: [],
    },
  ],
  unresolved: [],
  timers: [],
};

const rotationManifest: ScriptManifest = {
  params: [
    param({
      key: "intervalSeconds",
      type: "number",
      title: "Rotate every (seconds)",
      default: 30,
      value: 30,
      required: true,
    }),
  ],
  connections: [
    {
      integration: "obs",
      slot: "main",
      location: "local",
      connectionId: "obs/main",
      connectionStatus: "connected",
    },
    {
      integration: "obs",
      slot: "secondary",
      location: "local",
      connectionId: "obs/secondary",
      connectionStatus: "unconfigured",
    },
  ],
  topics: [
    {
      integration: "obs",
      slot: "secondary",
      topic: "obs/CurrentProgramSceneChanged",
      scopes: [],
      onStale: "drop",
      maxAgeMs: 60_000,
    },
  ],
  requests: [
    {
      integration: "obs",
      slot: "secondary",
      request: "obs/SetCurrentProgramScene",
      scopes: [],
    },
  ],
  unresolved: [],
  timers: [],
};

const summary = (input: ScriptSummary): ScriptSummary => input;

const consentFor = (input: {
  readonly id: string;
  readonly projectId: string;
  readonly scriptId: string;
  readonly scriptName: string;
  readonly createdAt: number;
  readonly diff: ManifestDiff;
  readonly summary: string;
}): ConsentRequest => ({
  id: input.id,
  projectId: input.projectId,
  scriptId: input.scriptId,
  scriptName: input.scriptName,
  createdAt: input.createdAt,
  reason: "both",
  summary: input.summary,
  diff: input.diff,
});

const emptyDiff = (): ManifestDiff => ({
  requiresConsent: false,
  added: { connections: [], topics: [], requests: [], scopes: [], params: [] },
  removed: { connections: [], topics: [], requests: [], scopes: [], params: [] },
});

const cheerConsent = consentFor({
  id: "consent-cheer",
  projectId: mainProject.id,
  scriptId: "scripts/cheer-alert.ts",
  scriptName: "Cheer Alert",
  createdAt: base + 2 * HOUR + 12 * MINUTE,
  summary: "Adds cheer events (bits:read) and chat messages (user:write:chat)",
  diff: {
    ...emptyDiff(),
    requiresConsent: true,
    added: {
      connections: [],
      topics: cheerManifest.topics,
      requests: cheerManifest.requests,
      scopes: ["bits:read", "user:write:chat"],
      params: cheerManifest.params,
    },
  },
});

const initialScripts = (): ReadonlyMap<string, ScriptDetail> => {
  const entries: ReadonlyArray<ScriptDetail> = [
    {
      summary: summary({
        projectId: mainProject.id,
        id: "scripts/redeem-to-scene.ts",
        name: "Redeem to Scene",
        entry: "scripts/redeem-to-scene.ts",
        status: "running",
        enabled: true,
        generation: 3,
        updatedAt: base + 2 * HOUR,
      }),
      manifest: redeemManifest,
      appliedManifest: redeemManifest,
      appliedAt: base + 2 * HOUR,
      view: scriptView(),
    },
    {
      summary: summary({
        projectId: mainProject.id,
        id: "scripts/cheer-alert.ts",
        name: "Cheer Alert",
        entry: "scripts/cheer-alert.ts",
        status: "needs-consent",
        enabled: false,
        generation: 1,
        updatedAt: base + 2 * HOUR + 12 * MINUTE,
      }),
      manifest: cheerManifest,
      pendingConsent: cheerConsent,
      view: scriptView(),
    },
    {
      summary: summary({
        projectId: altProject.id,
        id: "scripts/tick-echo.ts",
        name: "Tick Echo",
        entry: "scripts/tick-echo.ts",
        status: "stopped",
        enabled: false,
        generation: 1,
        updatedAt: base + 30 * MINUTE,
      }),
      manifest: tickManifest,
      appliedManifest: tickManifest,
      appliedAt: base + 30 * MINUTE,
      view: scriptView(),
    },
    {
      summary: summary({
        projectId: altProject.id,
        id: "scripts/scene-rotation.ts",
        name: "Scene Rotation",
        entry: "scripts/scene-rotation.ts",
        status: "error",
        enabled: true,
        generation: 2,
        updatedAt: base + 55 * MINUTE,
        lastError: "OBS obs/secondary is not connected",
      }),
      manifest: rotationManifest,
      appliedManifest: rotationManifest,
      appliedAt: base + 55 * MINUTE,
      view: scriptView(),
    },
  ];
  return new Map(
    entries.map((entry) => [
      scriptKey(entry.summary.projectId, entry.summary.id),
      entry,
    ]),
  );
};

/** Demo field descriptors come from the injected catalog, never from the mock. */
const demoFields = (
  catalog: ReadonlyArray<ConnectionIntegration>,
  integration: string,
): ConnectionSummary["fields"] =>
  catalog.find((entry) => entry.integration === integration)?.fields ?? [];

const obsConnection = (catalog: ReadonlyArray<ConnectionIntegration>, input: {
  readonly slot: string;
  readonly label: string;
  readonly status: ConnectionSummary["status"];
  readonly url?: string;
  readonly passwordSet: boolean;
  readonly detail?: string;
}): ConnectionSummary => ({
  id: `obs/${input.slot}`,
  integration: "obs",
  title: "OBS Studio",
  label: input.label,
  location: "local",
  mode: "auto",
  status: input.status,
  fields: demoFields(catalog, "obs"),
  values: [
    {
      key: "url",
      ...(input.url === undefined ? {} : { value: input.url }),
      isSecret: false,
      isSet: input.url !== undefined,
    },
    { key: "password", isSecret: true, isSet: input.passwordSet },
  ],
  scopes: { granted: [], required: [], missing: [] },
  boundBy:
    input.slot === "main"
      ? [
          { projectId: mainProject.id, slot: "main" },
        ]
      : [{ projectId: altProject.id, slot: "secondary" }],
  ...(input.detail === undefined ? {} : { detail: input.detail }),
  ...(input.status === "connected" ? { lastConnectedAt: base + 2 * HOUR } : {}),
  requiresAuth: false,
});

const twitchConnection = (catalog: ReadonlyArray<ConnectionIntegration>, input: {
  readonly slot: string;
  readonly label: string;
  readonly mode: ConnectionSummary["mode"];
  readonly status: ConnectionSummary["status"];
  readonly login?: string;
  readonly displayName?: string;
  readonly granted: ReadonlyArray<string>;
  readonly required: ReadonlyArray<string>;
  readonly lastError?: string;
}): ConnectionSummary => {
  const missing = input.required.filter((scope) => !input.granted.includes(scope));
  return {
    id: `twitch/${input.slot}`,
    integration: "twitch",
    title: "Twitch",
    label: input.label,
    location: "either",
    mode: input.mode,
    status: input.status,
    fields: demoFields(catalog, "twitch"),
    values: [
      { key: "clientId", isSecret: false, isSet: input.mode === "local-app" },
      { key: "clientSecret", isSecret: true, isSet: input.mode === "local-app" },
      { key: "connection", isSecret: false, isSet: false },
    ],
    scopes: {
      granted: [...input.granted],
      required: [...input.required],
      missing,
    },
    boundBy:
      input.slot === "broadcaster"
        ? [
            { projectId: mainProject.id, slot: "broadcaster" },
          ]
        : [],
    ...(input.login === undefined
      ? {}
      : {
          account: {
            id: "44322889",
            login: input.login,
            ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
          },
        }),
    ...(input.lastError === undefined ? {} : { lastError: input.lastError }),
    ...(input.status === "connected" ? { lastConnectedAt: base + 2 * HOUR } : {}),
    requiresAuth: missing.length > 0 || input.status === "reauth-required",
  };
};

const initialConnections = (
  catalog: ReadonlyArray<ConnectionIntegration> = [],
): ReadonlyMap<string, ConnectionSummary> => {
  const entries: ReadonlyArray<ConnectionSummary> = [
    obsConnection(catalog, {
      slot: "main",
      label: "Main OBS",
      status: "connected",
      url: "ws://127.0.0.1:4455",
      passwordSet: true,
      detail: "OBS 31.0.2 · 4 scenes",
    }),
    obsConnection(catalog, {
      slot: "secondary",
      label: "Second PC",
      status: "unconfigured",
      passwordSet: false,
    }),
    twitchConnection(catalog, {
      slot: "broadcaster",
      label: "Broadcaster",
      mode: "cloud",
      status: "connected",
      login: "streamer",
      displayName: "Streamer",
      granted: ["channel:read:redemptions", "user:write:chat"],
      required: ["channel:read:redemptions", "user:write:chat"],
    }),
    twitchConnection(catalog, {
      slot: "bot",
      label: "Chat bot",
      mode: "local-app",
      status: "reauth-required",
      login: "streamer_bot",
      granted: ["chat:read"],
      required: ["user:write:chat"],
      lastError: "Missing scope user:write:chat",
    }),
    {
      id: "harness/main",
      integration: "harness",
      title: "Harness",
      label: "Development",
      location: "local",
      mode: "auto",
      status: "connected",
      fields: demoFields(catalog, "harness"),
      values: [],
      scopes: { granted: ["harness:read", "harness:write"], required: [], missing: [] },
      boundBy: [{ projectId: altProject.id, slot: "main" }],
      detail: "In-process test driver",
      lastConnectedAt: base,
      requiresAuth: false,
    },
  ];
  return new Map(entries.map((connection) => [connection.id, connection]));
};

const linkedCloud: CloudStatus = {
  state: "signed-in",
  cloudUrl: "https://cloud.ballast.stream",
  account: {
    id: "44322889",
    login: "streamer",
    displayName: "Streamer",
  },
  machine: {
    id: "machine_7f3c9a",
    name: "Studio PC",
    hostname: "studio-pc",
    platform: "darwin",
  },
  relay: { connected: true, lastEventAt: base + 2 * HOUR + 5 * MINUTE, pending: 0 },
  token: { expiresAt: base + 2 * HOUR + 10 * MINUTE, scopes: ["machine", "offline_access"] },
  signedInAt: base - 20 * HOUR,
};

const initialLogs = (): ReadonlyArray<LogEntry> => [
  {
    seq: 1,
    at: base + 2 * HOUR,
    level: "info",
    source: "worker",
    projectId: mainProject.id,
    scriptId: "scripts/redeem-to-scene.ts",
    message: "worker generation 3 started",
  },
  {
    seq: 2,
    at: base + 2 * HOUR + 1_000,
    level: "info",
    source: "connection",
    message: "OBS main connected",
    fields: { url: "ws://127.0.0.1:4455", scenes: 4 },
  },
  {
    seq: 3,
    at: base + 2 * HOUR + 2_000,
    level: "info",
    source: "cloud",
    projectId: mainProject.id,
    scriptId: "scripts/redeem-to-scene.ts",
    unitKind: "topic",
    unitName: "redemption",
    message: "subscription created",
    fields: {
      topic: "twitch/channel.channel_points_custom_reward_redemption.add",
      provider: "eventsub",
    },
  },
  {
    seq: 4,
    at: base + 2 * HOUR + 5 * MINUTE,
    level: "info",
    source: "worker",
    projectId: mainProject.id,
    scriptId: "scripts/redeem-to-scene.ts",
    unitKind: "topic",
    unitName: "redemption",
    message: 'Redeemed "Hydrate" — switching scene to Game',
    fields: { user: "pixel_pal", reward: "Hydrate" },
  },
  {
    seq: 5,
    at: base + 2 * HOUR + 12 * MINUTE,
    level: "warn",
    source: "agent",
    projectId: mainProject.id,
    scriptId: "scripts/cheer-alert.ts",
    unitKind: "topic",
    unitName: "cheer",
    message: "plan requires consent: bits:read, user:write:chat",
  },
  {
    seq: 6,
    at: base + 2 * HOUR + 20 * MINUTE,
    level: "warn",
    source: "connection",
    projectId: altProject.id,
    scriptId: "scripts/scene-rotation.ts",
    message: "obs/secondary is not configured",
  },
  {
    seq: 7,
    at: base + 2 * HOUR + 21 * MINUTE,
    level: "error",
    source: "worker",
    projectId: altProject.id,
    scriptId: "scripts/scene-rotation.ts",
    message: "OBS obs/secondary is not connected",
  },
];

/**
 * Durable subscription history for the mock's topics, newest first. Main
 * Channel's redemptions span more than one page; its cheers have history
 * turned off; Second Channel's ticks fit one page and its scene topic has
 * nothing recorded yet.
 */
interface MockHistory {
  readonly subscription: EventHistorySubscription;
  readonly entries: ReadonlyArray<EventHistoryEntry>;
}

const mockHistoryPolicy = { maxEntries: 1000, retentionMs: 7 * 24 * HOUR };

const mockRewards = ["Hydrate", "Scene: BRB", "Scene: Game", "Highlight my message", "Stretch"];
const mockViewers = [
  ["pixel_pal", "Pixel Pal"],
  ["generous_goblin", "Generous Goblin"],
  ["lofi_lurker", "lofi_lurker"],
  ["speedrun_sam", "SpeedrunSam"],
  ["cozy_corvid", "CozyCorvid"],
] as const;

const mockHistory = (): ReadonlyMap<string, ReadonlyArray<MockHistory>> => {
  const now = Date.now();
  const redemptions: Array<EventHistoryEntry> = [];
  for (let index = 0; index < 64; index += 1) {
    const at = now - 4 * MINUTE - index * 7 * MINUTE;
    const viewer = mockViewers[index % mockViewers.length] ?? mockViewers[0];
    const reward = mockRewards[index % mockRewards.length] ?? "Hydrate";
    redemptions.push({
      cursor: "redemption-" + String(64 - index),
      receivedAt: at,
      fingerprint: "mock",
      event: {
        id: "f1c2" + String(1000 + index),
        broadcaster_user_login: "streamer",
        user_login: viewer[0],
        user_name: viewer[1],
        user_input: index % 4 === 0 ? "gg!" : "",
        status: "unfulfilled",
        reward: { id: "reward-" + String(index % mockRewards.length), title: reward, cost: 100 * ((index % 5) + 1) },
        redeemed_at: new Date(at).toISOString(),
      },
    });
  }
  const ticks: Array<EventHistoryEntry> = [];
  for (let index = 0; index < 18; index += 1) {
    ticks.push({
      cursor: "tick-" + String(18 - index),
      receivedAt: now - 20_000 - index * 30_000,
      fingerprint: "mock",
      event: { n: 120 - index },
    });
  }
  return new Map([
    [
      mainProject.id,
      [
        {
          subscription: {
            name: "redemption",
            integration: "twitch",
            slot: "broadcaster",
            topic: "twitch/channel.channel_points_custom_reward_redemption.add",
            history: true,
            ...mockHistoryPolicy,
          },
          entries: redemptions,
        },
        {
          subscription: {
            name: "cheer",
            integration: "twitch",
            slot: "broadcaster",
            topic: "twitch/channel.cheer",
            history: false,
          },
          entries: [],
        },
      ],
    ],
    [
      altProject.id,
      [
        {
          subscription: {
            name: "tick",
            integration: "harness",
            slot: "main",
            topic: "harness/tick",
            history: true,
            ...mockHistoryPolicy,
          },
          entries: ticks,
        },
        {
          subscription: {
            name: "scene",
            integration: "obs",
            slot: "secondary",
            topic: "obs/CurrentProgramSceneChanged",
            history: true,
            ...mockHistoryPolicy,
          },
          entries: [],
        },
      ],
    ],
  ]);
};

const initialEvents = (): ReadonlyArray<EventRecord> => [
  {
    seq: 1,
    id: "twitch:msg-8f21",
    at: base + 2 * HOUR + 5 * MINUTE,
    direction: "inbound",
    integration: "twitch",
    topic: "twitch/channel.channel_points_custom_reward_redemption.add",
    connectionId: "twitch/broadcaster",
    projectId: mainProject.id,
    scriptId: "scripts/redeem-to-scene.ts",
    payload: {
      reward: { title: "Hydrate" },
      user: { login: "pixel_pal", display_name: "Pixel Pal" },
      redeemed_at: base + 2 * HOUR + 5 * MINUTE,
    },
    stale: false,
    dropped: false,
  },
  {
    seq: 2,
    id: "obs:req-1",
    at: base + 2 * HOUR + 5 * MINUTE + 120,
    direction: "outbound",
    integration: "obs",
    topic: "obs/SetCurrentProgramScene",
    connectionId: "obs/main",
    projectId: mainProject.id,
    scriptId: "scripts/redeem-to-scene.ts",
    request: "SetCurrentProgramScene",
    payload: { sceneName: "Game" },
  },
  {
    seq: 3,
    id: "twitch:msg-90ab",
    at: base + 2 * HOUR + 6 * MINUTE,
    direction: "inbound",
    integration: "twitch",
    topic: "twitch/channel.cheer",
    connectionId: "twitch/broadcaster",
    projectId: mainProject.id,
    scriptId: "scripts/cheer-alert.ts",
    payload: { bits: 500, user: { login: "generous_goblin" } },
    stale: false,
    dropped: true,
  },
  {
    seq: 4,
    id: "harness:tick-12",
    at: base + 2 * HOUR + 7 * MINUTE,
    direction: "inbound",
    integration: "harness",
    topic: "harness/tick",
    connectionId: "harness/main",
    projectId: altProject.id,
    scriptId: "scripts/tick-echo.ts",
    payload: { n: 12 },
    stale: false,
    dropped: false,
  },
];

const mainArtifactUrl: ArtifactUrlSummary = {
  id: "artifact_url_1",
  projectId: mainProject.id,
  artifact: "dashboard",
  transparent: false,
  createdAt: base + 10 * MINUTE,
  lastUsedAt: base + 20 * MINUTE,
  urlPreview: "http://127.0.0.1:49490/a/••••/dashboard/index.html",
  tokenFingerprint: "4c1f8d2a",
  url: "http://127.0.0.1:49490/a/mock-read-token/dashboard/index.html",
};

const initialState = (catalog: ReadonlyArray<ConnectionIntegration> = []): MockState => ({
  info: {
    name: "ballast-agent",
    version: "0.1.0-mock",
    apiVersion: AGENT_API_VERSION,
    pid: 4242,
    startedAt: base,
    defaultProjectId: mainProject.id,
    stateDir: "/Users/streamer/.local/state/ballast",
    dataDir: "/Users/streamer/.local/share/ballast",
    platform: "darwin",
    arch: "arm64",
    nodeVersion: "v24.13.0",
    capabilities: [
      "projects",
      "scripts",
      "connections",
      "cloud",
      "logs",
      "events",
      "consent",
      "graph-preview",
    ],
  },
  projects: new Map([
    [mainProject.id, mainProject],
    [altProject.id, altProject],
    [failedProject.id, failedProject],
  ]),
  projectOrder: [mainProject.id, altProject.id, failedProject.id],
  agentConfigs: new Map(),
  scripts: initialScripts(),
  scriptOrder: [
    scriptKey(mainProject.id, "scripts/redeem-to-scene.ts"),
    scriptKey(mainProject.id, "scripts/cheer-alert.ts"),
    scriptKey(altProject.id, "scripts/tick-echo.ts"),
    scriptKey(altProject.id, "scripts/scene-rotation.ts"),
  ],
  connections: initialConnections(catalog),
  connectionOrder: ["obs/main", "obs/secondary", "twitch/broadcaster", "twitch/bot", "harness/main"],
  consents: new Map([[cheerConsent.id, cheerConsent]]),
  consentOrder: [cheerConsent.id],
  cloud: linkedCloud,
  logs: initialLogs(),
  events: initialEvents(),
  nextLogSeq: 8,
  nextEventSeq: 5,
  nextProjectSeq: 3,
  artifactUrls: new Map([[mainArtifactUrl.id, mainArtifactUrl]]),
  artifactUrlOrder: [mainArtifactUrl.id],
  nextArtifactUrlSeq: 2,
});

const healthOf = (state: MockState): HealthStatus => {
  const connections = state.connectionOrder.flatMap((id) => {
    const connection = state.connections.get(id);
    return connection === undefined ? [] : [connection];
  });
  return {
    ok: true,
    uptimeMs: Math.max(0, Date.now() - state.info.startedAt),
    projects: {
      total: state.projectOrder.length,
      stopped: 0,
      starting: 0,
      running: 1,
      needsUser: 1,
      failed: 1,
      needsConsent: 1,
      error: 1,
    },
    connections: {
      total: connections.length,
      connected: connections.filter((connection) => connection.status === "connected").length,
      error: connections.filter((connection) => connection.status === "error").length,
    },
    cloud: state.cloud.state,
    lastLogSeq: state.logs.at(-1)?.seq ?? 0,
    lastEventSeq: state.events.at(-1)?.seq ?? 0,
  };
};

const snapshotOf = (state: MockState): ServiceSnapshot => ({
  info: state.info,
  health: healthOf(state),
  projects: state.projectOrder.flatMap((id) => {
    const project = state.projects.get(id);
    return project === undefined ? [] : [project];
  }),
  connections: state.connectionOrder.flatMap((id) => {
    const connection = state.connections.get(id);
    return connection === undefined ? [] : [connection];
  }),
  cloud: state.cloud,
});

const publish = (store: MockStoreService, events: ReadonlyArray<ServiceEvent>) =>
  Effect.forEach(events, (event) => PubSub.publish(store.changes, event), {
    discard: true,
  });

const appendLog = (
  store: MockStoreService,
  input: {
    readonly level: LogEntry["level"];
    readonly source: LogEntry["source"];
    readonly message: string;
    readonly projectId?: string;
    readonly scriptId?: string;
    readonly fields?: LogEntry["fields"];
  },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const state = yield* Ref.get(store.state);
    const entry: LogEntry = {
      seq: state.nextLogSeq,
      at: Date.now(),
      level: input.level,
      source: input.source,
      message: input.message,
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      ...(input.scriptId === undefined ? {} : { scriptId: input.scriptId }),
      ...(input.fields === undefined ? {} : { fields: input.fields }),
    };
    yield* Ref.set(store.state, {
      ...state,
      logs: [...state.logs.slice(-1_999), entry],
      nextLogSeq: state.nextLogSeq + 1,
    });
    yield* PubSub.publish(store.logEntries, entry);
  });

const fail = (error: AgentError): Effect.Effect<never, AgentError> => Effect.fail(error);

const projectScripts = (
  state: MockState,
  projectId: string,
): ReadonlyArray<ScriptDetail> =>
  state.scriptOrder.flatMap((key) => {
    const detail = state.scripts.get(key);
    return detail === undefined || detail.summary.projectId !== projectId
      ? []
      : [detail];
  });

/**
 * Unit names are declared in the project manifest, but a script manifest only
 * carries topics. This mirrors the names those declarations would get.
 */
const topicUnitNames: ReadonlyMap<string, string> = new Map([
  ["twitch/channel.channel_points_custom_reward_redemption.add", "redemption"],
  ["twitch/channel.cheer", "cheer"],
  ["harness/tick", "tick"],
  ["obs/CurrentProgramSceneChanged", "scene"],
]);

/**
 * The project sidebar renders project-level params, so the mock has to expose
 * the params its scripts declare. Units and the sidebar otherwise disagree.
 */
/** Tests may shorten the embed TTL through localStorage to observe refreshes. */
const mockArtifactTtl = (): number => {
  try {
    const storage: unknown = Reflect.get(globalThis, "localStorage");
    if (typeof storage !== "object" || storage === null) return 5 * MINUTE;
    const getItem: unknown = Reflect.get(storage, "getItem");
    if (typeof getItem !== "function") return 5 * MINUTE;
    const raw: unknown = Reflect.apply(getItem, storage, ["ballast.mockArtifactTtlMs"]);
    const value = typeof raw === "string" ? Number(raw) : Number.NaN;
    return Number.isFinite(value) && value >= 5_000 ? value : 5 * MINUTE;
  } catch {
    return 5 * MINUTE;
  }
};

const projectManifestOf = (
  state: MockState,
  project: ProjectSummary,
): ProjectManifest => {
  const params = new Map<string, ParamView>();
  const topics = new Map<string, ManifestTopicUnit>();
  for (const detail of projectScripts(state, project.id)) {
    for (const param of detail.manifest.params) {
      if (!params.has(param.key)) params.set(param.key, param);
    }
    for (const topic of detail.manifest.topics) {
      const name = topicUnitNames.get(topic.topic) ?? topic.topic;
      if (topics.has(name)) continue;
      topics.set(name, {
        name,
        integration: topic.integration,
        slot: topic.slot,
        topic: topic.topic,
        scopes: topic.scopes,
        onStale: topic.onStale,
        maxAgeMs: topic.maxAgeMs,
        ...(topic.condition === undefined ? {} : { condition: topic.condition }),
        ...withSource(sourceFor(project.id, name)),
      });
    }
  }
  const base = emptyProjectManifest(project.id, project.entry ?? "ballast.ts");
  if (project.id !== mainProject.id) {
    return {
      ...base,
      params: [...params.values()],
      topics: [...topics.values()],
    };
  }
  return {
    ...base,
    params: [...params.values()],
    topics: [...topics.values()],
    stores: [
      { name: "sceneSwitches", kind: "counter", initial: 0, ...withSource(mainSourceOf("sceneSwitches")) },
    ],
    api: {
      ...withSource(
        (() => {
          const index = mainSourceLines.findIndex((line) => line.includes("Ballast.Api.serve"));
          return index === -1 ? undefined : { file: "ballast.ts", line: index + 1, column: 3 };
        })(),
      ),
      procedures: [
        { name: "Snapshot", stream: false },
        { name: "ResetCounters", stream: false },
      ],
    },
  };
};

const MOCK_OPENERS: ReadonlyArray<ProjectOpenerInfo> = [
  { opener: "opencode-desktop", name: "OpenCode", kind: "agent", runsAgents: false, agent: "opencode" },
  { opener: "ghostty", name: "Ghostty", kind: "terminal", runsAgents: true },
  { opener: "terminal", name: "Terminal", kind: "terminal", runsAgents: true },
  { opener: "vscode", name: "VS Code", kind: "editor", runsAgents: false },
  { opener: "files", name: "Finder", kind: "files", runsAgents: false },
];

const mockAgentSetup = (state: MockState, project: ProjectSummary): ProjectAgentSetup => {
  const configured = state.agentConfigs.get(project.id) ?? [];
  return {
    projectId: project.id,
    root: project.root,
    launcher: {
      command: "/Users/streamer/.local/share/ballast/bin/ballast-mcp",
      args: [],
    },
    agents: CODING_AGENTS.map((agent) => ({
      agent,
      file: CODING_AGENT_CONFIG_FILES[agent],
      configured: configured.includes(agent),
    })),
  };
};

const requireProject = (
  state: MockState,
  projectId: string,
): Effect.Effect<ProjectSummary, AgentError> => {
  const project = state.projects.get(projectId);
  return project === undefined
    ? fail(agentError("not-found", `No project "${projectId}"`))
    : Effect.succeed(project);
};

const requireConnection = (
  state: MockState,
  id: string,
): Effect.Effect<ConnectionSummary, AgentError> => {
  const connection = state.connections.get(id);
  return connection === undefined
    ? fail(agentError("not-found", `No connection "${id}"`))
    : Effect.succeed(connection);
};

const replaceConnection = (
  state: MockState,
  connection: ConnectionSummary,
): MockState => {
  const connections = new Map(state.connections);
  connections.set(connection.id, connection);
  return { ...state, connections };
};

const connectionValues = (
  connection: ConnectionSummary,
  values: ReadonlyArray<{ readonly key: string; readonly value: string }>,
): ConnectionSummary => {
  const fields = new Map(connection.fields.map((field) => [field.key, field]));
  const next = new Map(connection.values.map((value) => [value.key, value]));
  for (const input of values) {
    const field = fields.get(input.key);
    if (field === undefined) continue;
    next.set(input.key, {
      key: input.key,
      isSecret: field.kind === "secret",
      isSet: input.value !== "",
      ...(field.kind === "secret" || input.value === "" ? {} : { value: input.value }),
    });
  }
  return { ...connection, values: [...next.values()] };
};

const validateConnection = (connection: ConnectionSummary): string | undefined => {
  if (connection.mode === "cloud") return undefined;
  for (const field of connection.fields) {
    if (!field.required) continue;
    const value = connection.values.find((entry) => entry.key === field.key);
    if (value === undefined || !value.isSet) return `Set ${field.label} first`;
  }
  return undefined;
};

export interface MockAgentOptions {
  /**
   * A first-run machine: no projects, connections, consents, logs or events
   * and no cloud link (`BALLAST_TEST_ONBOARDING` in the web dev server).
   */
  readonly fresh?: boolean;
  /** Integration descriptors for the demo catalog and demo connection fields. */
  readonly integrations?: ReadonlyArray<ConnectionIntegration>;
}

/** `initialState` with nothing a new install would not have yet. */
const freshState = (): MockState => ({
  ...initialState(),
  projects: new Map(),
  projectOrder: [],
  scripts: new Map(),
  scriptOrder: [],
  connections: new Map(),
  connectionOrder: [],
  consents: new Map(),
  consentOrder: [],
  cloud: cloudSignedOut(),
  logs: [],
  events: [],
  artifactUrls: new Map(),
  artifactUrlOrder: [],
});

export const makeMockAgentStoreLive = (options: MockAgentOptions = {}) =>
  Layer.effect(
    MockStore,
    Effect.gen(function* () {
      const integrations = options.integrations ?? [];
      const state = yield* Ref.make(
        options.fresh === true ? freshState() : initialState(integrations),
      );
      const changes = yield* PubSub.unbounded<ServiceEvent>();
      const logEntries = yield* PubSub.unbounded<LogEntry>();
      const eventRecords = yield* PubSub.unbounded<EventRecord>();
      return MockStore.of({ state, changes, logEntries, eventRecords, integrations });
    }),
  );

export const MockAgentStoreLive = makeMockAgentStoreLive();

const handlers = Effect.gen(function* () {
  const store = yield* MockStore;
  const history = mockHistory();

  const allProjects = (state: MockState): ReadonlyArray<ProjectSummary> =>
    state.projectOrder.flatMap((id) => {
      const project = state.projects.get(id);
      return project === undefined ? [] : [project];
    });

  const mockShareServer = "https://cloud.ballast.stream";
  const shareServers = yield* Ref.make<ShareServersStatus>({
    defaultServer: mockShareServer,
    servers: [{ url: mockShareServer, default: true, viaCloud: true, projects: 0 }],
  });
  const requireShareSignIn = (server: string) =>
    Effect.flatMap(Ref.get(shareServers), (status) =>
      status.servers.some((entry) => entry.url === server && entry.user !== undefined)
        ? Effect.void
        : fail(agentError("unauthorized", "Sign in to " + server + " to share projects")),
    );

  const mockDeploy = (projectId: string, create: boolean) =>
    Effect.gen(function* () {
      const state = yield* Ref.get(store.state);
      const project = yield* requireProject(state, projectId);
      const share = project.share;
      if (share?._tag === "subscribed")
        return yield* fail(agentError("invalid", "A subscribed project is read-only and cannot be shared"));
      if (share === undefined && !create)
        return yield* fail(agentError("invalid", "Share the project first"));
      const server = share?.server ?? mockShareServer;
      yield* requireShareSignIn(server);
      const now = Date.now();
      const sha = (state.nextProjectSeq * 7919 + now).toString(16).padStart(40, "0").slice(-40);
      const shared = {
        _tag: "shared" as const,
        server,
        shareId: share?.shareId ?? "shr_mock_" + projectId,
        shareCode: share?.shareCode ?? "MOCK-SHAR-E" + projectId.length,
        sha,
        deployedAt: now,
      };
      const next: ProjectSummary = { ...project, share: shared };
      const projects = new Map(state.projects);
      projects.set(projectId, next);
      yield* Ref.set(store.state, { ...state, projects });
      yield* publish(store, [{ _tag: "project", project: next }]);
      return {
        projectId,
        shareId: shared.shareId,
        shareCode: shared.shareCode,
        sha,
        deployed: true,
        server,
        files: 1,
        bytes: 0,
      };
    });

  const requirementsOf = (
    state: MockState,
    projectId: string,
  ): ReadonlyArray<ProjectRequirement> => {
    const requirements: Array<ProjectRequirement> = [];
    for (const detail of projectScripts(state, projectId)) {
      for (const connection of detail.manifest.connections) {
        const instances = [...state.connections.values()].filter(
          (instance) => instance.integration === connection.integration,
        );
        const bound = instances.find((instance) =>
          instance.boundBy.some(
            (ref) => ref.projectId === projectId && ref.slot === connection.slot,
          ),
        );
        requirements.push({
          integration: connection.integration,
          slot: connection.slot,
          location: connection.location,
          ...(bound === undefined ? {} : { boundInstanceId: bound.id }),
          ...(bound === undefined && instances.length === 1 && instances[0] !== undefined
            ? { proposedInstanceId: instances[0].id }
            : {}),
        });
      }
    }
    return requirements;
  };

  const projectDetailOf = (state: MockState, project: ProjectSummary) => ({
    summary: project,
    manifest: projectManifestOf(state, project),
    requirements: requirementsOf(state, project.id),
    units: unitsOf(state, project.id),
    issues: project.issues,
  });

  const unitsOf = (
    state: MockState,
    projectId: string,
  ): ReadonlyArray<UnitSummary> => {
    const project = state.projects.get(projectId);
    const failureFor = (name: string) =>
      project?.issues.find(
        (issue) => issue.kind === "unit-failed" && issue.unit === name,
      );
    return projectScripts(state, projectId).flatMap((detail) => {
      const status = detail.summary.status === "running" ? "active" : "waiting";
      return [
        ...detail.manifest.topics.map(
          (topic): UnitSummary => {
            const name = topicUnitNames.get(topic.topic) ?? topic.topic;
            const failed = failureFor(name);
            return {
              kind: "topic",
              name,
              status: failed === undefined ? status : "failed",
              ...(failed?.detail === undefined ? {} : { lastError: failed.detail }),
              ...withSource(sourceFor(projectId, name)),
            };
          },
        ),
        ...detail.manifest.timers.map(
          (timer): UnitSummary => {
            const failed = failureFor(timer.name);
            return {
              kind: "timer",
              name: timer.name,
              status: failed === undefined ? status : "failed",
              ...(failed?.detail === undefined ? {} : { lastError: failed.detail }),
            };
          },
        ),
        ...detail.manifest.params.map(
          (param): UnitSummary => ({
            kind: "param",
            name: param.key,
            status: "active",
            ...withSource(sourceFor(projectId, param.key)),
          }),
        ),
      ];
    }).concat(
      (mockDatabases[projectId] ?? []).map(
        (database): UnitSummary => ({
          kind: "database",
          name: database.name,
          status: state.projects.get(projectId)?.status === "running" ? "active" : "waiting",
          ...(database.source === undefined ? {} : { source: database.source }),
        }),
      ),
    );
  };

  return {
    GetServiceInfo: () => Effect.map(Ref.get(store.state), (state) => state.info),
    GetHealth: () => Effect.map(Ref.get(store.state), healthOf),
    ShutdownService: () => Effect.void,
    ReportShellPermission: () => Effect.void,

    ListProjects: () =>
      Effect.map(Ref.get(store.state), (state) => ({
        projects: allProjects(state),
      })),

    GetProject: ({ projectId }: { readonly projectId: string }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const project = yield* requireProject(state, projectId);
        return {
          summary: project,
          manifest: projectManifestOf(state, project),
          requirements: requirementsOf(state, project.id),
          units: unitsOf(state, project.id),
          issues: project.issues,
        };
      }),

    PlanProject: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, projectId);
          return {
            summary: project,
            manifest: projectManifestOf(state, project),
            requirements: requirementsOf(state, project.id),
            units: unitsOf(state, project.id),
            issues: project.issues,
          };
        }),
      ),

    StartProject: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, projectId);
          const next = { ...project, enabled: true, status: "running" as const };
          const projects = new Map(state.projects);
          projects.set(projectId, next);
          yield* Ref.set(store.state, { ...state, projects });
          return {
            summary: next,
            manifest: projectManifestOf(state, next),
            requirements: requirementsOf(state, project.id),
            units: unitsOf(state, project.id),
            issues: next.issues,
          };
        }),
      ),

    StopProject: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, projectId);
          const next = { ...project, enabled: false, status: "stopped" as const };
          const projects = new Map(state.projects);
          projects.set(projectId, next);
          yield* Ref.set(store.state, { ...state, projects });
          return {
            summary: next,
            manifest: projectManifestOf(state, next),
            requirements: requirementsOf(state, project.id),
            units: unitsOf(state, project.id),
            issues: next.issues,
          };
        }),
      ),

    ShareProject: (request: { readonly projectId: string; readonly message?: string }) =>
      mockDeploy(request.projectId, true),

    DeployProject: (request: { readonly projectId: string; readonly message?: string }) =>
      mockDeploy(request.projectId, false),

    GetShareServers: () => Ref.get(shareServers),

    BeginShareSignIn: (request: { readonly server?: string }) =>
      Effect.gen(function* () {
        const server = request.server ?? mockShareServer;
        const status = yield* Ref.updateAndGet(shareServers, (current) => ({
          ...current,
          servers: [
            ...current.servers.filter((entry) => entry.url !== server),
            {
              url: server,
              default: server === current.defaultServer,
              ...(server === mockShareServer ? { viaCloud: true } : {}),
              projects: 0,
              user: { id: "usr_mock", issuer: "https://account.anoma.ly", name: "Streamer", username: "streamer" },
              signedInAt: Date.now(),
            },
          ],
        }));
        yield* publish(store, [{ _tag: "share-servers", status, signIn: { server, ok: true } }]);
        return {
          server,
          userCode: "ABCD-EFGH",
          verificationUri: server + "/oauth2/device",
          verificationUriComplete: server + "/oauth2/device?user_code=ABCD-EFGH",
          expiresAt: Date.now() + 10 * MINUTE,
          interval: 2,
        };
      }),

    SignOutShareServer: ({ server }: { readonly server: string }) =>
      Effect.gen(function* () {
        const status = yield* Ref.updateAndGet(shareServers, (current) => ({
          ...current,
          servers: current.servers.map((entry) => {
            if (entry.url !== server) return entry;
            const { user: _user, signedInAt: _at, ...rest } = entry;
            return rest;
          }),
        }));
        yield* publish(store, [{ _tag: "share-servers", status }]);
        return status;
      }),

    SetDefaultShareServer: (request: { readonly server?: string }) =>
      Effect.gen(function* () {
        const server = request.server ?? mockShareServer;
        const status = yield* Ref.updateAndGet(shareServers, (current) => ({
          defaultServer: server,
          servers: [
            ...current.servers.filter((entry) => entry.url !== server).map((entry) => ({ ...entry, default: false })),
            {
              ...(current.servers.find((entry) => entry.url === server) ?? {
                url: server,
                ...(server === mockShareServer ? { viaCloud: true } : {}),
                projects: 0,
              }),
              default: true,
            },
          ],
        }));
        yield* publish(store, [{ _tag: "share-servers", status }]);
        return status;
      }),

    SubscribeProject: (request: {
      readonly shareCode: string;
      readonly server?: string;
      readonly directory?: string;
      readonly name?: string;
    }) =>
      Effect.gen(function* () {
        const server = request.server ?? mockShareServer;
        const state = yield* Ref.get(store.state);
        const now = Date.now();
        const id = `proj_${state.nextProjectSeq}`;
        const name = request.name ?? "Shared project";
        const project: ProjectSummary = {
          id,
          name,
          root: request.directory ?? `/Users/streamer/ballast-projects/${id}`,
          entry: "ballast.ts",
          enabled: false,
          status: "stopped",
          unitCount: 0,
          createdAt: now,
          updatedAt: now,
          issues: [],
          share: {
            _tag: "subscribed",
            server,
            shareId: "shr_mock_" + request.shareCode.replaceAll("-", "").toLowerCase(),
            shareCode: request.shareCode,
            installedSha: "0".repeat(40),
            installedAt: now,
          },
        };
        const projects = new Map(state.projects);
        projects.set(id, project);
        const next = {
          ...state,
          projects,
          projectOrder: [...state.projectOrder, id],
          nextProjectSeq: state.nextProjectSeq + 1,
        };
        yield* Ref.set(store.state, next);
        yield* publish(store, [{ _tag: "project", project }]);
        return {
          summary: project,
          manifest: projectManifestOf(next, project),
          requirements: requirementsOf(next, id),
          units: unitsOf(next, id),
          issues: project.issues,
        };
      }),

    UnsubscribeProject: ({ projectId }: { readonly projectId: string }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const existing = yield* requireProject(state, projectId);
        const { share: _share, ...project } = existing;
        const projects = new Map(state.projects);
        projects.set(projectId, project);
        const next = { ...state, projects };
        yield* Ref.set(store.state, next);
        yield* publish(store, [{ _tag: "project", project }]);
        return {
          summary: project,
          manifest: projectManifestOf(next, project),
          requirements: requirementsOf(next, projectId),
          units: unitsOf(next, projectId),
          issues: project.issues,
        };
      }),

    CheckProjectUpdate: ({ projectId }: { readonly projectId: string }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const project = yield* requireProject(state, projectId);
        const share = project.share;
        if (share?._tag !== "subscribed")
          return yield* fail(agentError("invalid", "The project is not a subscription"));
        // A fresh mock subscription (installed at the zero sha) finds one
        // newer deploy; once it is applied, the copy is up to date.
        if (share.available !== undefined || share.installedSha !== "0".repeat(40))
          return {
            projectId,
            installedSha: share.installedSha,
            ...(share.available === undefined ? {} : { available: share.available }),
          };
        const available = { sha: "1".repeat(40), message: "Mock deploy", deployedAt: Date.now() };
        const next: ProjectSummary = { ...project, share: { ...share, available } };
        const projects = new Map(state.projects);
        projects.set(projectId, next);
        yield* Ref.set(store.state, { ...state, projects });
        yield* publish(store, [{ _tag: "project", project: next }]);
        return { projectId, installedSha: share.installedSha, available };
      }),

    ApplyProjectUpdate: ({ projectId }: { readonly projectId: string }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const project = yield* requireProject(state, projectId);
        const share = project.share;
        if (share?._tag !== "subscribed" || share.available === undefined)
          return yield* fail(agentError("invalid", "No update is available for this project"));
        const next: ProjectSummary = {
          ...project,
          share: {
            _tag: "subscribed",
            server: share.server,
            shareId: share.shareId,
            shareCode: share.shareCode,
            installedSha: share.available.sha,
            installedAt: Date.now(),
          },
        };
        const projects = new Map(state.projects);
        projects.set(projectId, next);
        yield* Ref.set(store.state, { ...state, projects });
        yield* publish(store, [{ _tag: "project", project: next }]);
        return {
          projectId,
          fromSha: share.installedSha,
          toSha: share.available.sha,
          changed: ["ballast.ts"],
          deleted: [],
          bytes: 0,
          overwritten: [],
          restarted: project.status === "running",
        };
      }),

    RestartProject: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, projectId);
          return {
            summary: project,
            manifest: projectManifestOf(state, project),
            requirements: requirementsOf(state, project.id),
            units: unitsOf(state, project.id),
            issues: project.issues,
          };
        }),
      ),

    SetProjectParam: (request: { readonly projectId: string; readonly key: string; readonly value: ParamValue }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, request.projectId);
          return {
            summary: project,
            manifest: projectManifestOf(state, project),
            requirements: requirementsOf(state, project.id),
            units: unitsOf(state, project.id),
            issues: project.issues,
          };
        }),
      ),

    SetProjectEnabled: (request: { readonly projectId: string; readonly enabled: boolean }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, request.projectId);
          const next = {
            ...project,
            enabled: request.enabled,
            status: request.enabled ? ("running" as const) : ("stopped" as const),
          };
          const projects = new Map(state.projects);
          projects.set(request.projectId, next);
          yield* Ref.set(store.state, { ...state, projects });
          return {
            summary: next,
            manifest: projectManifestOf(state, next),
            requirements: requirementsOf(state, project.id),
            units: unitsOf(state, project.id),
            issues: next.issues,
          };
        }),
      ),

    ListProjectFiles: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, projectId);
          const entry = project.entry ?? "ballast.ts";
          return { entry, files: [{ path: entry, kind: "file" as const }] };
        }),
      ),

    ReadProjectFile: (request: { readonly projectId: string; readonly path: string }) =>
      Effect.gen(function* () {
        const content =
          request.projectId === mainProject.id && request.path === "ballast.ts"
            ? mainSource
            : `// mock source for ${request.path}\n`;
        return {
          path: request.path,
          content,
          sha256: yield* sourceSha256(content),
          updatedAt: Date.now(),
          language: "typescript" as const,
        };
      }),

    GetProjectSource: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, projectId);
          const path = project.entry ?? "ballast.ts";
          const content =
            project.id === mainProject.id && path === "ballast.ts"
              ? mainSource
              : `// mock source for ${path}\n`;
          return {
            path,
            content,
            sha256: yield* sourceSha256(content),
            updatedAt: Date.now(),
            language: "typescript" as const,
          };
        }),
      ),

    ListProjectConsents: ({ projectId }: { readonly projectId?: string }) =>
      Effect.map(Ref.get(store.state), (state) => ({
        consents: [...state.consents.values()]
          .filter((consent) => projectId === undefined || consent.projectId === projectId)
          .map(
            (consent): ProjectConsentRequest => ({
              id: consent.id,
              projectId: consent.projectId,
              projectName:
                state.projects.get(consent.projectId)?.name ?? consent.projectId,
              createdAt: consent.createdAt,
              reason: consent.reason,
              summary: consent.summary,
              diff: consent.diff,
              bindings: [],
            }),
          ),
      })),

    ApproveProjectConsent: ({ consentId }: { readonly consentId: string }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const consent = state.consents.get(consentId);
        if (consent === undefined) {
          return yield* fail(agentError("not-found", `No pending consent "${consentId}"`));
        }
        const project = yield* requireProject(state, consent.projectId);
        return {
          summary: project,
          manifest: projectManifestOf(state, project),
          requirements: requirementsOf(state, project.id),
          units: unitsOf(state, project.id),
          issues: project.issues,
              };
      }),

    RejectProjectConsent: (request: { readonly consentId: string; readonly reason?: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const consent = state.consents.get(request.consentId);
          if (consent === undefined) {
            return yield* fail(agentError("not-found", `No pending consent "${request.consentId}"`));
          }
          const project = yield* requireProject(state, consent.projectId);
          return {
            summary: project,
            manifest: projectManifestOf(state, project),
            requirements: requirementsOf(state, project.id),
            units: unitsOf(state, project.id),
            issues: project.issues,
                  };
        }),
      ),

    CreateProject: (request: {
      readonly name: string;
      readonly directory?: string;
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const now = Date.now();
        const id = `proj_${state.nextProjectSeq}`;
        const directory =
          request.directory ?? `/Users/streamer/ballast-projects/${request.name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-")}`;
        const project: ProjectSummary = {
          id,
          name: request.name,
          root: directory,
          entry: "ballast.ts",
          enabled: false,
          status: "stopped",
          unitCount: 0,
          createdAt: now,
          updatedAt: now,
          issues: [],
        };
        const projects = new Map(state.projects);
        projects.set(id, project);
        yield* Ref.set(store.state, {
          ...state,
          projects,
          projectOrder: [...state.projectOrder, id],
          nextProjectSeq: state.nextProjectSeq + 1,
        });
        return {
          summary: project,
          manifest: projectManifestOf(state, project),
          requirements: [],
          units: [],
          issues: project.issues,
        };
      }),

    GetProjectAgentSetup: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.map(requireProject(state, projectId), (project) => mockAgentSetup(state, project)),
      ),

    WriteProjectAgentConfigs: (request: {
      readonly projectId: string;
      readonly agents: ReadonlyArray<CodingAgent>;
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const project = yield* requireProject(state, request.projectId);
        const current = state.agentConfigs.get(project.id) ?? [];
        const agentConfigs = new Map(state.agentConfigs);
        agentConfigs.set(project.id, [...new Set([...current, ...request.agents])]);
        const next = { ...state, agentConfigs };
        yield* Ref.set(store.state, next);
        return mockAgentSetup(next, project);
      }),

    ListProjectOpeners: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.map(requireProject(state, projectId), (project) => ({
          projectId: project.id,
          openers: MOCK_OPENERS,
          configuredAgents: state.agentConfigs.get(project.id) ?? [],
        })),
      ),

    OpenProject: (request: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.asVoid(requireProject(state, request.projectId)),
      ),

    CheckProject: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, projectId);
          return {
            summary: project,
            ok: true,
            manifest: projectManifestOf(state, project),
            appliedManifest: projectManifestOf(state, project),
            units: unitsOf(state, projectId),
            changes: [],
            requiresConsent: false,
            requirements: requirementsOf(state, projectId),
            missingConnections: requirementsOf(state, projectId).filter(
              (requirement) => requirement.boundInstanceId === undefined,
            ),
            missingScopes: [],
            availableConnections: [...state.connections.values()],
            diagnostics: [],
          };
        }),
      ),

    ListProjectDependencies: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.map(requireProject(state, projectId), (project) => ({
          projectId: project.id,
          status: "ready" as const,
          dependencies: [],
        })),
      ),

    InstallProjectDependencies: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.map(requireProject(state, projectId), (project) => ({
          projectId: project.id,
          status: "ready" as const,
          dependencies: [],
        })),
      ),

    AddProjectDependency: (request: {
      readonly projectId: string;
      readonly package: string;
      readonly spec?: string;
    }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.map(requireProject(state, request.projectId), (project) => ({
          projectId: project.id,
          status: "ready" as const,
          dependencies: [],
        })),
      ),

    RemoveProjectDependency: (request: { readonly projectId: string; readonly name: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.map(requireProject(state, request.projectId), (project) => ({
          projectId: project.id,
          status: "ready" as const,
          dependencies: [],
        })),
      ),

    AddProject: (request: {
      readonly path: string;
      readonly name?: string;
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const root = request.path.trim().replace(/[\\/]+$/, "");
        if (root === "") {
          return yield* fail(agentError("invalid", "A project path is required"));
        }
        if (!root.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(root)) {
          return yield* fail(
            agentError("invalid", `Project path "${request.path}" must be absolute`),
          );
        }
        if (allProjects(state).some((project) => project.root === root)) {
          return yield* fail(
            agentError("conflict", `A project already watches "${root}"`),
          );
        }
        const now = Date.now();
        const folder = root.split(/[\\/]/).at(-1) ?? "Project";
        const project: ProjectSummary = {
          id: `proj_${state.nextProjectSeq}`,
          name: request.name?.trim() || folder,
          root,
          entry: "ballast.ts",
          enabled: false,
          status: "stopped",
          unitCount: 0,
          createdAt: now,
          updatedAt: now,
          issues: [],
        };
        const projects = new Map(state.projects);
        projects.set(project.id, project);
        const nextState: MockState = {
          ...state,
          projects,
          projectOrder: [...state.projectOrder, project.id],
          nextProjectSeq: state.nextProjectSeq + 1,
          info: {
            ...state.info,
            defaultProjectId: state.info.defaultProjectId ?? project.id,
          },
        };
        yield* Ref.set(store.state, nextState);
        yield* appendLog(store, {
          level: "info",
          source: "agent",
          message: `project "${project.name}" added`,
          fields: { projectId: project.id, root: project.root },
        });
        yield* publish(store, [
          { _tag: "project", project },
          { _tag: "health", health: healthOf(nextState) },
        ]);
        return {
          summary: project,
          manifest: projectManifestOf(state, project),
          requirements: requirementsOf(state, project.id),
          units: unitsOf(state, project.id),
          issues: project.issues,
        };
      }),

    RemoveProject: ({ projectId }: { readonly projectId: string }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const project = yield* requireProject(state, projectId);
        const removed = projectScripts(state, projectId);
        const scripts = new Map(state.scripts);
        for (const detail of removed) {
          scripts.delete(scriptKey(detail.summary.projectId, detail.summary.id));
        }
        const projects = new Map(state.projects);
        projects.delete(projectId);
        const consents = new Map(
          [...state.consents].filter(([, consent]) => consent.projectId !== projectId),
        );
        const connections = new Map(
          [...state.connections].map(([id, connection]) => [
            id,
            {
              ...connection,
              boundBy: connection.boundBy.filter((ref) => ref.projectId !== projectId),
            },
          ]),
        );
        const nextDefault = state.projectOrder.find((id) => id !== projectId);
        const nextState: MockState = {
          ...state,
          projects,
          projectOrder: state.projectOrder.filter((id) => id !== projectId),
          scripts,
          scriptOrder: state.scriptOrder.filter(
            (key) => !removed.some((detail) => scriptKey(detail.summary.projectId, detail.summary.id) === key),
          ),
          consents,
          consentOrder: state.consentOrder.filter((id) => consents.has(id)),
          connections,
          info:
            state.info.defaultProjectId === projectId && nextDefault !== undefined
              ? { ...state.info, defaultProjectId: nextDefault }
              : state.info,
        };
        yield* Ref.set(store.state, nextState);
        yield* appendLog(store, {
          level: "info",
          source: "agent",
          message: `project "${project.name}" removed`,
          fields: { projectId },
        });
        yield* publish(store, [
          { _tag: "project-removed", projectId },
          { _tag: "health", health: healthOf(nextState) },
        ]);
        return undefined;
      }),

    ListArtifacts: ({ projectId }: { readonly projectId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, projectId);
          if (project.id !== mainProject.id) return { artifacts: [] };
          return {
            artifacts: [
              {
                name: "dashboard",
                title: "Stream dashboard",
                entry: "artifacts/dashboard/main.tsx",
                ...withSource(mainSourceOf("dashboard")),
                fingerprint: "mock-dashboard-v1",
                status: "ready" as const,
                stableUrl:
                  "http://127.0.0.1:49490/a/mock-read-token/dashboard/index.html",
              },
              {
                name: "overlay",
                title: "Alert overlay",
                entry: "artifacts/overlay/main.ts",
                ...withSource(mainSourceOf("overlay")),
                fingerprint: "mock-overlay-v1",
                status: "error" as const,
                error: "artifacts/overlay/main.ts:9:14: Expected a closing tag",
              },
            ],
          };
        }),
      ),

    GetArtifactView: ({
      projectId,
      artifact,
    }: {
      readonly projectId: string;
      readonly artifact: string;
    }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          const project = yield* requireProject(state, projectId);
          if (project.id !== mainProject.id || artifact !== "dashboard") {
            return yield* fail(agentError("not-found", "No artifact " + artifact));
          }
          const token = "mock-embed-" + Math.random().toString(36).slice(2);
          return {
            url: "",
            pageUrl: "mock-artifact.html?token=" + encodeURIComponent(token),
            token,
            expiresAt: Date.now() + mockArtifactTtl(),
          };
        }),
      ),

    RenewArtifactView: ({ token }: { readonly token: string }) =>
      Effect.succeed({
        token,
        expiresAt: Date.now() + mockArtifactTtl(),
      }),

    CreateArtifactUrl: (request: {
      readonly projectId: string;
      readonly artifact: string;
      readonly transparent: boolean;
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const project = yield* requireProject(state, request.projectId);
        if (request.artifact !== "dashboard") {
          return yield* fail(agentError("not-found", "No artifact " + request.artifact));
        }
        const id = "artifact_url_" + state.nextArtifactUrlSeq;
        const url: ArtifactUrlSummary = {
          id,
          projectId: project.id,
          artifact: request.artifact,
          transparent: request.transparent,
          createdAt: Date.now(),
          urlPreview:
            "http://127.0.0.1:49490/a/••••/dashboard/index.html",
          tokenFingerprint: "mock-" + id,
          url: "http://127.0.0.1:49490/a/mock-read-token/dashboard/index.html",
        };
        yield* Ref.set(store.state, {
          ...state,
          artifactUrls: new Map(state.artifactUrls).set(id, url),
          artifactUrlOrder: [...state.artifactUrlOrder, id],
          nextArtifactUrlSeq: state.nextArtifactUrlSeq + 1,
        });
        return {
          url,
          copyUrl:
            "http://127.0.0.1:49490/a/mock-read-token/dashboard/index.html" +
            (request.transparent ? "?background=transparent" : ""),
        };
      }),

    ListArtifactUrls: (request: {
      readonly projectId?: string;
      readonly artifact?: string;
    }) =>
      Effect.map(Ref.get(store.state), (state) => ({
        urls: state.artifactUrlOrder.flatMap((id) => {
          const url = state.artifactUrls.get(id);
          if (url === undefined) return [];
          if (request.projectId !== undefined && url.projectId !== request.projectId) return [];
          if (request.artifact !== undefined && url.artifact !== request.artifact) return [];
          return [url];
        }),
      })),

    RevokeArtifactUrl: ({ id }: { readonly id: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        Effect.gen(function* () {
          if (!state.artifactUrls.has(id)) {
            return yield* fail(agentError("not-found", "No artifact URL " + id));
          }
          yield* Ref.set(store.state, {
            ...state,
            artifactUrls: new Map(
              [...state.artifactUrls].filter(([candidate]) => candidate !== id),
            ),
            artifactUrlOrder: state.artifactUrlOrder.filter((candidate) => candidate !== id),
          });
        }),
      ),

    ListTimers: () => Effect.succeed({ timers: [] }),
    CancelTimer: () => Effect.succeed({ cancelled: false }),

    ListIntegrations: () =>
      Effect.succeed({ integrations: store.integrations }),

    ListConnections: () =>
      Effect.map(Ref.get(store.state), (state) => ({
        connections: state.connectionOrder.flatMap((id) => {
          const connection = state.connections.get(id);
          return connection === undefined ? [] : [connection];
        }),
      })),

    CreateConnection: (request: {
      readonly integration: string;
      readonly label: string;
      readonly config: Readonly<Record<string, string>>;
      readonly mode?: ConnectionSummary["mode"];
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const template = [...state.connections.values()].find(
          (connection) => connection.integration === request.integration,
        );
        if (template === undefined) {
          return yield* fail(agentError("invalid", `Unknown integration "${request.integration}"`));
        }
        const id = `conn_mock_${state.connections.size + 1}`;
        const values = template.fields.map((field) => ({
          key: field.key,
          isSecret: field.kind === "secret",
          isSet: request.config[field.key] !== undefined,
          ...(field.kind === "secret" || request.config[field.key] === undefined
            ? {}
            : { value: request.config[field.key] }),
        }));
        const connection: ConnectionSummary = {
          ...template,
          id,
          label: request.label,
          mode: request.mode ?? "auto",
          status: "disconnected",
          values,
          boundBy: [],
        };
        const connections = new Map(state.connections);
        connections.set(id, connection);
        yield* Ref.set(store.state, { ...state, connections });
        return connection;
      }),

    UpdateConnection: (request: {
      readonly id: string;
      readonly label?: string;
      readonly config?: Readonly<Record<string, string>>;
      readonly mode?: ConnectionSummary["mode"];
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const connection = yield* requireConnection(state, request.id);
        const values = connection.values.map((value) => {
          const next = request.config?.[value.key];
          if (next === undefined) return value;
          return value.isSecret
            ? { ...value, isSet: next !== "" }
            : { ...value, value: next, isSet: next !== "" };
        });
        const next: ConnectionSummary = {
          ...connection,
          label: request.label ?? connection.label,
          mode: request.mode ?? connection.mode,
          values,
        };
        yield* Ref.set(store.state, replaceConnection(state, next));
        return next;
      }),

    DeleteConnection: ({ id }: { readonly id: string }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const connection = yield* requireConnection(state, id);
        if (connection.boundBy.length > 0) {
          return yield* fail(
            agentError(
              "conflict",
              `Connection "${connection.label}" is bound to a project slot; unbind it first`,
            ),
          );
        }
        const connections = new Map(state.connections);
        connections.delete(id);
        yield* Ref.set(store.state, { ...state, connections });
      }),

    SetProjectBinding: (request: {
      readonly projectId: string;
      readonly integration: string;
      readonly slot: string;
      readonly instanceId: string | null;
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const project = yield* requireProject(state, request.projectId);
        const connections = new Map(
          [...state.connections].map(([id, connection]) => [
            id,
            {
              ...connection,
              boundBy: connection.boundBy.filter(
                (ref) => !(ref.projectId === request.projectId && ref.slot === request.slot),
              ),
            },
          ]),
        );
        if (request.instanceId !== null) {
          const connection = connections.get(request.instanceId);
          if (connection === undefined) {
            return yield* fail(agentError("not-found", `No connection "${request.instanceId}"`));
          }
          if (connection.integration !== request.integration) {
            return yield* fail(agentError("invalid", "Connection integration does not match"));
          }
          connections.set(request.instanceId, {
            ...connection,
            boundBy: [...connection.boundBy, { projectId: request.projectId, slot: request.slot }],
          });
        }
        const nextState = { ...state, connections };
        yield* Ref.set(store.state, nextState);
        return projectDetailOf(nextState, project);
      }),

    GetConnection: ({ connectionId }: { readonly connectionId: string }) =>
      Effect.flatMap(Ref.get(store.state), (state) =>
        requireConnection(state, connectionId),
      ),

    ConfigureConnection: (request: {
      readonly connectionId: string;
      readonly values: ReadonlyArray<{ readonly key: string; readonly value: string }>;
      readonly mode?: ConnectionSummary["mode"];
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const connection = yield* requireConnection(state, request.connectionId);
        const unknown = request.values.find(
          (value) => !connection.fields.some((field) => field.key === value.key),
        );
        if (unknown !== undefined) {
          return yield* fail(
            agentError(
              "invalid",
              `${connection.title} has no setting "${unknown.key}"; expected ${connection.fields
                .map((field) => field.key)
                .join(", ")}`,
            ),
          );
        }
        const configured = connectionValues(connection, request.values);
        const next: ConnectionSummary = {
          ...configured,
          ...(request.mode === undefined ? {} : { mode: request.mode }),
          status:
            configured.status === "unconfigured" ? "disconnected" : configured.status,
        };
        yield* Ref.set(store.state, replaceConnection(state, next));
        yield* publish(store, [{ _tag: "connection", connection: next }]);
        return next;
      }),

    ConnectConnection: ({ connectionId }: { readonly connectionId: string }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const connection = yield* requireConnection(state, connectionId);
        const invalid = validateConnection(connection);
        if (invalid !== undefined) {
          return yield* fail(
            agentError("invalid", `Cannot connect ${connection.title}: ${invalid}`),
          );
        }
        const now = Date.now();
        const needsAuth = connection.scopes.missing.length > 0;
        const next: ConnectionSummary = {
          ...connection,
          status: needsAuth ? "reauth-required" : "connected",
          lastConnectedAt: now,
          requiresAuth: needsAuth,
          ...(needsAuth
            ? {
                lastError: `Missing scopes: ${connection.scopes.missing.join(", ")}`,
              }
            : { detail: connection.detail ?? "Connected" }),
        };
        yield* Ref.set(store.state, replaceConnection(state, next));
        yield* appendLog(store, {
          level: needsAuth ? "warn" : "info",
          source: "connection",
          message: needsAuth
            ? `${next.title} ${next.label} needs authorization: ${connection.scopes.missing.join(", ")}`
            : `${next.title} ${next.label} connected`,
        });
        yield* publish(store, [
          { _tag: "connection", connection: next },
          { _tag: "health", health: healthOf(yield* Ref.get(store.state)) },
        ]);
        return next;
      }),

    DisconnectConnection: ({ connectionId }: { readonly connectionId: string }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const connection = yield* requireConnection(state, connectionId);
        const next: ConnectionSummary = {
          ...connection,
          status: "disconnected",
          requiresAuth: connection.scopes.missing.length > 0,
        };
        yield* Ref.set(store.state, replaceConnection(state, next));
        yield* appendLog(store, {
          level: "info",
          source: "connection",
          message: `${next.title} ${next.label} disconnected`,
        });
        yield* publish(store, [
          { _tag: "connection", connection: next },
          { _tag: "health", health: healthOf(yield* Ref.get(store.state)) },
        ]);
        return next;
      }),

    StartConnectionAuth: (request: {
      readonly connectionId: string;
      readonly mode?: ConnectionSummary["mode"];
      readonly scopes?: ReadonlyArray<string>;
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const connection = yield* requireConnection(state, request.connectionId);
        if (connection.integration === "obs") {
          return {
            _tag: "none" as const,
            message:
              "OBS uses a WebSocket URL and password. Set them in Connections, then connect.",
          };
        }
        if (connection.integration === "harness") {
          return {
            _tag: "none" as const,
            message: "The harness integration has no authentication.",
          };
        }
        return {
          _tag: "browser" as const,
          url: `https://cloud.ballast.stream/oauth/twitch?connection=${encodeURIComponent(
            connection.id,
          )}`,
          expiresAt: Date.now() + 10 * MINUTE,
        };
      }),

    GetCloudStatus: () => Effect.map(Ref.get(store.state), (state) => state.cloud),

    ListCloudAccounts: () =>
      Effect.map(Ref.get(store.state), (state) => ({
        accounts: state.connectionOrder.flatMap((id) => {
          const connection = state.connections.get(id);
          if (connection === undefined || connection.integration !== "twitch") return [];
          return [
            {
              id: connection.id,
              login: connection.account?.login ?? connection.label,
              displayName: connection.account?.displayName ?? connection.label,
              ...(connection.account?.avatarUrl === undefined
                ? {}
                : { avatarUrl: connection.account.avatarUrl }),
              scopes: [...connection.scopes.granted],
              needsReauth: connection.status === "reauth-required",
            },
          ];
        }),
      })),

    BeginCloudTwitchAuth: (request: { readonly scopes?: ReadonlyArray<string> }) =>
      Effect.succeed({
        _tag: "browser" as const,
        url:
          "https://cloud.ballast.stream/oauth/twitch?scopes=" +
          encodeURIComponent((request.scopes ?? []).join(",")),
        expiresAt: Date.now() + 10 * MINUTE,
      }),

    BeginCloudLogin: ({ machineName }: { readonly machineName: string }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        // The real service polls the cloud; the mock signs in immediately so
        // the web UI has something to show.
        const cloud: CloudStatus = {
          state: "signed-in",
          cloudUrl: "https://cloud.ballast.stream",
          account: {
            id: "usr_mock",
            login: "ada",
            displayName: "Ada Lovelace",
          },
          machine: {
            id: "machine_7f3c9a",
            name: machineName,
            hostname: "studio-pc",
            platform: "darwin",
          },
          relay: { connected: true, pending: 0 },
          token: { expiresAt: Date.now() + 15 * 60_000, scopes: ["machine", "offline_access"] },
          signedInAt: Date.now(),
        };
        yield* Ref.set(store.state, { ...state, cloud });
        yield* appendLog(store, {
          level: "info",
          source: "cloud",
          message: `paired as ${cloud.account?.login ?? "unknown"}`,
        });
        yield* publish(store, [{ _tag: "cloud", cloud }]);
        return {
          userCode: "ABCD-EFGH",
          verificationUri: "https://cloud.ballast.stream/oauth2/device",
          verificationUriComplete: "https://cloud.ballast.stream/oauth2/device?user_code=ABCD-EFGH",
          expiresAt: Date.now() + 10 * MINUTE,
          interval: 2,
        };
      }),

    SignOutCloud: () =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        const cloud = cloudSignedOut();
        yield* Ref.set(store.state, { ...state, cloud });
        yield* appendLog(store, {
          level: "info",
          source: "cloud",
          message: "signed out of the cloud",
        });
        yield* publish(store, [{ _tag: "cloud", cloud }]);
        return cloud;
      }),

    StreamLogs: (request: {
      readonly projectId?: string;
      readonly scriptId?: string;
      readonly afterSeq?: number;
      readonly levels?: ReadonlyArray<LogEntry["level"]>;
      readonly limit?: number;
    }) =>
      Stream.unwrap(
        Effect.map(Ref.get(store.state), (state) => {
          const matches = (entry: LogEntry): boolean =>
            (request.projectId === undefined || entry.projectId === request.projectId) &&
            (request.scriptId === undefined || entry.scriptId === request.scriptId) &&
            (request.levels === undefined || request.levels.includes(entry.level));
          const buffered = state.logs.filter(
            (entry) => entry.seq > (request.afterSeq ?? 0) && matches(entry),
          );
          const replay =
            request.limit === undefined ? buffered : buffered.slice(-request.limit);
          return Stream.concat(
            Stream.fromIterable(replay),
            Stream.fromPubSub(store.logEntries).pipe(Stream.filter(matches)),
          );
        }),
      ),

    StreamEvents: (request: {
      readonly projectId?: string;
      readonly scriptId?: string;
      readonly integration?: string;
      readonly topic?: string;
      readonly afterSeq?: number;
      readonly limit?: number;
    }) =>
      Stream.unwrap(
        Effect.map(Ref.get(store.state), (state) => {
          const matches = (record: EventRecord): boolean =>
            (request.projectId === undefined || record.projectId === request.projectId) &&
            (request.scriptId === undefined || record.scriptId === request.scriptId) &&
            (request.integration === undefined ||
              record.integration === request.integration) &&
            (request.topic === undefined || record.topic === request.topic);
          const buffered = state.events.filter(
            (record) => record.seq > (request.afterSeq ?? 0) && matches(record),
          );
          const replay =
            request.limit === undefined ? buffered : buffered.slice(-request.limit);
          return Stream.concat(
            Stream.fromIterable(replay),
            Stream.fromPubSub(store.eventRecords).pipe(Stream.filter(matches)),
          );
        }),
      ),

    QueryEventHistory: (request: {
      readonly projectId: string;
      readonly subscription: string;
      readonly limit?: number;
      readonly before?: string;
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        if (!state.projects.has(request.projectId)) {
          return yield* fail(agentError("not-found", "No project " + request.projectId));
        }
        const found = history
          .get(request.projectId)
          ?.find((entry) => entry.subscription.name === request.subscription);
        const rows =
          found === undefined || !found.subscription.history ? [] : found.entries;
        const start =
          request.before === undefined
            ? 0
            : rows.findIndex((row) => row.cursor === request.before) + 1;
        const limit = Math.max(1, Math.min(Math.trunc(request.limit ?? 50), 500));
        const page = rows.slice(start, start + limit);
        const next = page[page.length - 1];
        return {
          entries: page,
          ...(start + limit >= rows.length || next === undefined
            ? {}
            : { nextCursor: next.cursor }),
        };
      }),

    ListEventHistorySubscriptions: (request: {
      readonly projectId: string;
      readonly subscription?: string;
    }) =>
      Effect.gen(function* () {
        const state = yield* Ref.get(store.state);
        if (!state.projects.has(request.projectId)) {
          return yield* fail(agentError("not-found", "No project " + request.projectId));
        }
        return {
          subscriptions: (history.get(request.projectId) ?? [])
            .map((entry) => entry.subscription)
            .filter(
              (subscription) =>
                request.subscription === undefined || subscription.name === request.subscription,
            ),
        };
      }),

    WatchService: () =>
      Stream.unwrap(
        Effect.map(Ref.get(store.state), (state) =>
          Stream.concat(
            Stream.fromIterable<ServiceEvent>([
              { _tag: "snapshot", snapshot: snapshotOf(state) },
            ]),
            Stream.fromPubSub(store.changes),
          ),
        ),
      ),
  };
});
export const MockAgentRpcs = AgentRpcs.toLayer(handlers);

export const makeMockAgentLayer = (options: MockAgentOptions = {}) =>
  MockAgentRpcs.pipe(Layer.provide(makeMockAgentStoreLive(options)));

export const MockAgentLayer = makeMockAgentLayer();
