import { OBSSocket } from "@sceneify/core";
import { Effect, Layer, Schema, Stream } from "effect";
import { connectReconnectingOBS, type ReconnectingOBSConnectionOptions } from "./socket.ts";
import { obsEventNames, obsRequestNames } from "./catalog.ts";
import {
  describePackage,
  resourceRuntimeKey,
  type PackageDescriptor,
  type ResourceDefinition,
} from "@ballast/core";
import { Runtime } from "@ballast/core";
import {
  makeSubscription,
  ScriptHost,
  type EventSubscription,
  type SubscriptionOptions,
} from "@ballast/core";

export const obsConnectionKind = "obs.connection";

export const OBSConfigSchema = Schema.Struct({
  url: Schema.String,
  password: Schema.optional(Schema.String),
});

export type OBSConfig = Schema.Schema.Type<typeof OBSConfigSchema>;

export interface OBSConnection {
  readonly id: string;
  /** Runtime-only effect that resolves the plain Sceneify OBS socket. */
  readonly handle: Effect.Effect<OBSSocket.OBSSocket, never, Runtime>;
  /** Alias of `handle`. Runtime-only effect that obtains this connection's live Sceneify OBS socket. */
  readonly client: Effect.Effect<OBSSocket.OBSSocket, never, Runtime>;
  /** Runtime-only layer that provides this connection's Sceneify OBS socket. */
  readonly layer: Layer.Layer<OBSSocket.OBSSocket, never, Runtime>;
}

export const makeOBSConnectionResource = (
  options?: ReconnectingOBSConnectionOptions,
): ResourceDefinition<OBSConfig, OBSSocket.OBSSocket> => ({
  kind: obsConnectionKind,
  config: OBSConfigSchema,
  connect: (config, context) =>
    connectReconnectingOBS(
      config.password === undefined
        ? { url: config.url }
        : { url: config.url, password: config.password },
      {
        ...options,
        onStatus: (status, detail) => context.reportStatus(status, detail),
      },
    ),
});

export const obsConnectionResource = makeOBSConnectionResource();

export const obsResources = [obsConnectionResource] as const;

export const ballastPackage: PackageDescriptor = {
  name: "@ballast/obs",
  description: "OBS WebSocket connection resource plus OBS event and request names.",
  resources: obsResources,
  subscriptions: obsEventNames.map((name) => ({ name, type: name, scopes: [] })),
  requests: obsRequestNames.map((name) => ({ name, scopes: [] })),
  exports: ["connection", ...obsEventNames],
};

export const obsPackage = describePackage(ballastPackage);

export interface OBSEvent<Type extends keyof OBSSocket.OBSEventTypes> {
  readonly type: Type;
  /** Subscribe to this OBS event with a stable subscription id. */
  readonly subscribe: (
    connection: OBSConnection,
    options: SubscriptionOptions,
  ) => Effect.Effect<EventSubscription<OBSSocket.OBSEventTypes[Type]>, never, ScriptHost>;
}

const makeOBSEvent = <Type extends keyof OBSSocket.OBSEventTypes>(
  type: Type,
): OBSEvent<Type> => ({
  type,
  subscribe: (connection, options) =>
    makeSubscription(
      options,
      (publish) =>
        Effect.gen(function* () {
          const socket = yield* connection.client;
          yield* socket.events(type).pipe(Stream.runForEach(publish));
        }),
      { "ballast.event.type": type, "ballast.integration": "obs" },
    ),
});

/** Declare an OBS connection generically; config is supplied separately and opens no socket during plan. */
export const connection = (
  id: string,
): Effect.Effect<OBSConnection, never, ScriptHost> =>
  Effect.gen(function* () {
    const host = yield* ScriptHost;
    yield* host.declare({ kind: obsConnectionKind, id }, obsConnectionResource);
    const key = resourceRuntimeKey<OBSSocket.OBSSocket>(id);
    const client = Runtime.pipe(Effect.flatMap((runtime) => runtime.get(key)));
    return {
      id,
      handle: client,
      client,
      layer: Layer.effect(OBSSocket.OBSSocket, client),
    };
  });

export const CurrentSceneCollectionChanging = makeOBSEvent("CurrentSceneCollectionChanging");
export const CurrentSceneCollectionChanged = makeOBSEvent("CurrentSceneCollectionChanged");
export const SceneCollectionListChanged = makeOBSEvent("SceneCollectionListChanged");
export const CurrentProfileChanging = makeOBSEvent("CurrentProfileChanging");
export const CurrentProfileChanged = makeOBSEvent("CurrentProfileChanged");
export const ProfileListChanged = makeOBSEvent("ProfileListChanged");
export const SourceFilterListReindexed = makeOBSEvent("SourceFilterListReindexed");
export const SourceFilterCreated = makeOBSEvent("SourceFilterCreated");
export const SourceFilterRemoved = makeOBSEvent("SourceFilterRemoved");
export const SourceFilterNameChanged = makeOBSEvent("SourceFilterNameChanged");
export const SourceFilterSettingsChanged = makeOBSEvent("SourceFilterSettingsChanged");
export const SourceFilterEnableStateChanged = makeOBSEvent("SourceFilterEnableStateChanged");
export const ExitStarted = makeOBSEvent("ExitStarted");
export const InputCreated = makeOBSEvent("InputCreated");
export const InputRemoved = makeOBSEvent("InputRemoved");
export const InputNameChanged = makeOBSEvent("InputNameChanged");
export const InputSettingsChanged = makeOBSEvent("InputSettingsChanged");
export const InputActiveStateChanged = makeOBSEvent("InputActiveStateChanged");
export const InputShowStateChanged = makeOBSEvent("InputShowStateChanged");
export const InputMuteStateChanged = makeOBSEvent("InputMuteStateChanged");
export const InputVolumeChanged = makeOBSEvent("InputVolumeChanged");
export const InputAudioBalanceChanged = makeOBSEvent("InputAudioBalanceChanged");
export const InputAudioSyncOffsetChanged = makeOBSEvent("InputAudioSyncOffsetChanged");
export const InputAudioTracksChanged = makeOBSEvent("InputAudioTracksChanged");
export const InputAudioMonitorTypeChanged = makeOBSEvent("InputAudioMonitorTypeChanged");
export const InputVolumeMeters = makeOBSEvent("InputVolumeMeters");
export const MediaInputPlaybackStarted = makeOBSEvent("MediaInputPlaybackStarted");
export const MediaInputPlaybackEnded = makeOBSEvent("MediaInputPlaybackEnded");
export const MediaInputActionTriggered = makeOBSEvent("MediaInputActionTriggered");
export const StreamStateChanged = makeOBSEvent("StreamStateChanged");
export const RecordStateChanged = makeOBSEvent("RecordStateChanged");
export const RecordFileChanged = makeOBSEvent("RecordFileChanged");
export const ReplayBufferStateChanged = makeOBSEvent("ReplayBufferStateChanged");
export const VirtualcamStateChanged = makeOBSEvent("VirtualcamStateChanged");
export const ReplayBufferSaved = makeOBSEvent("ReplayBufferSaved");
export const SceneItemCreated = makeOBSEvent("SceneItemCreated");
export const SceneItemRemoved = makeOBSEvent("SceneItemRemoved");
export const SceneItemListReindexed = makeOBSEvent("SceneItemListReindexed");
export const SceneItemEnableStateChanged = makeOBSEvent("SceneItemEnableStateChanged");
export const SceneItemLockStateChanged = makeOBSEvent("SceneItemLockStateChanged");
export const SceneItemSelected = makeOBSEvent("SceneItemSelected");
export const SceneItemTransformChanged = makeOBSEvent("SceneItemTransformChanged");
export const SceneCreated = makeOBSEvent("SceneCreated");
export const SceneRemoved = makeOBSEvent("SceneRemoved");
export const SceneNameChanged = makeOBSEvent("SceneNameChanged");
export const CurrentProgramSceneChanged = makeOBSEvent("CurrentProgramSceneChanged");
export const CurrentPreviewSceneChanged = makeOBSEvent("CurrentPreviewSceneChanged");
export const SceneListChanged = makeOBSEvent("SceneListChanged");
export const CurrentSceneTransitionChanged = makeOBSEvent("CurrentSceneTransitionChanged");
export const CurrentSceneTransitionDurationChanged = makeOBSEvent("CurrentSceneTransitionDurationChanged");
export const SceneTransitionStarted = makeOBSEvent("SceneTransitionStarted");
export const SceneTransitionEnded = makeOBSEvent("SceneTransitionEnded");
export const SceneTransitionVideoEnded = makeOBSEvent("SceneTransitionVideoEnded");
export const StudioModeStateChanged = makeOBSEvent("StudioModeStateChanged");
export const ScreenshotSaved = makeOBSEvent("ScreenshotSaved");
export const VendorEvent = makeOBSEvent("VendorEvent");
export const CustomEvent = makeOBSEvent("CustomEvent");
