import type { Effect, Stream } from "effect";
import type { ZigbeeError } from "./errors.ts";

export const zigbeeAdapters = [
  "deconz",
  "ember",
  "zstack",
  "zboss",
  "zigate",
  "ezsp",
  "zoh",
] as const;

export type ZigbeeAdapter = (typeof zigbeeAdapters)[number];

export interface ZigbeeNetworkConfig {
  /** Serial path (COM8, /dev/serial/by-id/...), tcp://host:port, or mdns://service. Omit to auto-detect USB. */
  readonly port?: string | undefined;
  /** Coordinator adapter family; omit to auto-detect USB adapters or resolve from mdns. Required for tcp://. */
  readonly adapter?: ZigbeeAdapter | undefined;
  /** Persistent directory for herdsman's device database and coordinator backup. */
  readonly databaseDirectory: string;
  readonly baudRate?: number | undefined;
  readonly rtscts?: boolean | undefined;
  readonly channel?: number | undefined;
  readonly panId?: number | undefined;
  readonly extendedPanId?: ReadonlyArray<number> | undefined;
  readonly networkKey?: ReadonlyArray<number> | undefined;
  readonly networkKeyDistribute?: boolean | undefined;
  readonly disableLed?: boolean | undefined;
  readonly transmitPower?: number | undefined;
  /** Delay between coordinator reconnect attempts. Defaults to 3000ms. */
  readonly reconnectDelayMs?: number | undefined;
}

export interface ZigbeeDeviceRecord {
  readonly ieeeAddr: string;
  readonly modelID?: string | undefined;
  readonly manufacturerName?: string | undefined;
  readonly type?: string | undefined;
  readonly networkAddress?: number | undefined;
  readonly powerSource?: string | undefined;
  readonly softwareBuildID?: string | undefined;
  readonly applicationVersion?: number | undefined;
  readonly lastSeen?: number | undefined;
  readonly meta?: Readonly<Record<string, unknown>> | undefined;
}

export interface ZigbeeEndpointRecord {
  readonly ID: number;
}

export interface ZigbeeMessagePayload {
  readonly type: string;
  readonly device: ZigbeeDeviceRecord;
  readonly endpoint: ZigbeeEndpointRecord;
  readonly linkquality?: number | undefined;
  readonly groupID?: number | undefined;
  readonly cluster: string | number;
  readonly data: unknown;
  readonly meta?: unknown;
}

export interface ZigbeeDeviceJoinedPayload {
  readonly device: ZigbeeDeviceRecord;
}

export interface ZigbeeDeviceInterviewPayload {
  readonly status: "started" | "successful" | "failed";
  readonly device: ZigbeeDeviceRecord;
}

export interface ZigbeeDeviceAnnouncePayload {
  readonly device: ZigbeeDeviceRecord;
}

export interface ZigbeeDeviceLeavePayload {
  readonly ieeeAddr: string;
}

export interface ZigbeePermitJoinChangedPayload {
  readonly permitted: boolean;
  readonly time?: number | undefined;
}

export interface ZigbeeControllerEventMap {
  message: (payload: ZigbeeMessagePayload) => void;
  deviceJoined: (payload: ZigbeeDeviceJoinedPayload) => void;
  deviceInterview: (payload: ZigbeeDeviceInterviewPayload) => void;
  deviceAnnounce: (payload: ZigbeeDeviceAnnouncePayload) => void;
  deviceLeave: (payload: ZigbeeDeviceLeavePayload) => void;
  deviceNetworkAddressChanged: (payload: ZigbeeDeviceAnnouncePayload) => void;
  permitJoinChanged: (payload: ZigbeePermitJoinChangedPayload) => void;
  adapterDisconnected: () => void;
}

/** Minimal controller surface consumed by the network driver; the default implementation wraps zigbee-herdsman. */
export interface ZigbeeSetupResult {
  readonly ieee: string;
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
}

export interface ZigbeeController {
  start(): Promise<unknown>;
  stop(): Promise<void>;
  permitJoin(seconds: number): Promise<void>;
  getDevices(): ReadonlyArray<ZigbeeDeviceRecord>;
  /** Optional startup setup for all loaded devices (definition onEvent hooks). */
  setupDevices?: () => Promise<ReadonlyArray<ZigbeeSetupResult>>;
  /** Optional setup/configure hook for a single device, e.g. after interview. */
  setupDevice?: (
    device: unknown,
    options?: { readonly configure?: boolean },
  ) => Promise<ZigbeeSetupResult>;
  /** Optional configure/bind operation for one or all devices. */
  configureDevice?: (ieee?: string) => Promise<ReadonlyArray<ZigbeeSetupResult>>;
  on<K extends keyof ZigbeeControllerEventMap>(
    event: K,
    listener: ZigbeeControllerEventMap[K],
  ): unknown;
  off<K extends keyof ZigbeeControllerEventMap>(
    event: K,
    listener: ZigbeeControllerEventMap[K],
  ): unknown;
}

export type ZigbeeEventType =
  | "message"
  | "deviceJoined"
  | "deviceInterview"
  | "deviceAnnounce"
  | "deviceLeave"
  | "deviceNetworkAddressChanged"
  | "permitJoinChanged"
  | "adapterDisconnected";

export interface ZigbeeEvent {
  readonly type: ZigbeeEventType;
  readonly ieee?: string | undefined;
  readonly friendlyName?: string | undefined;
  readonly modelId?: string | undefined;
  readonly manufacturerName?: string | undefined;
  readonly action?: string | undefined;
  readonly endpoint?: number | undefined;
  readonly cluster?: string | number | undefined;
  readonly messageType?: string | undefined;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
  readonly rawData?: unknown;
  readonly status?: "started" | "successful" | "failed" | undefined;
  readonly permitted?: boolean | undefined;
  readonly timeout?: number | undefined;
}

export interface ZigbeeDeviceInfo {
  readonly ieee: string;
  readonly networkAddress?: number | undefined;
  readonly friendlyName?: string | undefined;
  readonly modelId?: string | undefined;
  readonly manufacturerName?: string | undefined;
  readonly type?: string | undefined;
  readonly powerSource?: string | undefined;
  readonly softwareBuildId?: string | undefined;
  readonly applicationVersion?: number | undefined;
  readonly lastSeen?: number | undefined;
  readonly battery?: number | undefined;
}

export type ZigbeeConnectionStatus = "connected" | "reconnecting" | "disconnected";

export interface ZigbeeNetworkApi {
  /** Decoded coordinator and device events. Never fails; survives reconnects. */
  readonly events: Stream.Stream<ZigbeeEvent, never>;
  /** List devices currently joined to the coordinator network. */
  readonly devices: () => Effect.Effect<ReadonlyArray<ZigbeeDeviceInfo>, ZigbeeError>;
  /** Open the network for joining for the given number of seconds. */
  readonly permitJoin: (seconds: number) => Effect.Effect<void, ZigbeeError>;
  /** Run definition startup/setup for all devices, or configure/bind one device by IEEE. */
  readonly configure: (
    ieee?: string,
  ) => Effect.Effect<ReadonlyArray<ZigbeeSetupResult>, ZigbeeError>;
}

export interface ZigbeeConnectOptions {
  readonly createController?: (config: ZigbeeNetworkConfig) => ZigbeeController;
  readonly onStatus?: (
    status: ZigbeeConnectionStatus,
    detail?: string,
  ) => void;
}

