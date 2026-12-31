import type {
  ZigbeeController,
  ZigbeeControllerEventMap,
  ZigbeeDeviceRecord,
  ZigbeeMessagePayload,
  ZigbeeSetupResult,
} from "../packages/effect-zigbee/src/index.ts";

type Listener = (...args: ReadonlyArray<unknown>) => void;

export interface FakeZigbeeControllerOptions {
  readonly devices?: ReadonlyArray<ZigbeeDeviceRecord>;
  readonly start?: (attempt: number) => Promise<unknown>;
  readonly onStart?: (controller: FakeZigbeeController) => void;
  readonly permitJoin?: (seconds: number) => Promise<void>;
}

export class FakeZigbeeController implements ZigbeeController {
  devices: Array<ZigbeeDeviceRecord>;
  readonly permitJoinCalls: Array<number> = [];
  startCalls = 0;
  stopCalls = 0;
  setupDevicesCalls = 0;
  readonly setupDeviceCalls: Array<{ readonly device: unknown; readonly configure: boolean | undefined }> = [];
  readonly configureDeviceCalls: Array<string | undefined> = [];
  private readonly listeners = new Map<keyof ZigbeeControllerEventMap, Set<Listener>>();
  private readonly startImpl: ((attempt: number) => Promise<unknown>) | undefined;
  private readonly onStart: ((controller: FakeZigbeeController) => void) | undefined;
  private readonly permitJoinImpl: ((seconds: number) => Promise<void>) | undefined;

  constructor(options: FakeZigbeeControllerOptions = {}) {
    this.devices = [...(options.devices ?? [])];
    this.startImpl = options.start;
    this.onStart = options.onStart;
    this.permitJoinImpl = options.permitJoin;
  }

  start(): Promise<unknown> {
    this.startCalls += 1;
    this.onStart?.(this);
    return this.startImpl === undefined
      ? Promise.resolve("resumed")
      : this.startImpl(this.startCalls);
  }

  stop(): Promise<void> {
    this.stopCalls += 1;
    return Promise.resolve();
  }

  permitJoin(seconds: number): Promise<void> {
    this.permitJoinCalls.push(seconds);
    return this.permitJoinImpl === undefined
      ? Promise.resolve()
      : this.permitJoinImpl(seconds);
  }

  getDevices(): ReadonlyArray<ZigbeeDeviceRecord> {
    return this.devices;
  }

  setupDevices(): Promise<ReadonlyArray<ZigbeeSetupResult>> {
    this.setupDevicesCalls += 1;
    return Promise.resolve([]);
  }

  setupDevice(
    device: unknown,
    options?: { readonly configure?: boolean },
  ): Promise<ZigbeeSetupResult> {
    this.setupDeviceCalls.push({ device, configure: options?.configure });
    return Promise.resolve({ ieee: "0xbc33acfffe1edb9b", ok: true, errors: [] });
  }

  configureDevice(ieee?: string): Promise<ReadonlyArray<ZigbeeSetupResult>> {
    this.configureDeviceCalls.push(ieee);
    return Promise.resolve([]);
  }

  on<K extends keyof ZigbeeControllerEventMap>(
    event: K,
    listener: ZigbeeControllerEventMap[K],
  ): this {
    const listeners = this.listeners.get(event) ?? new Set<Listener>();
    listeners.add(listener as unknown as Listener);
    this.listeners.set(event, listeners);
    return this;
  }

  off<K extends keyof ZigbeeControllerEventMap>(
    event: K,
    listener: ZigbeeControllerEventMap[K],
  ): this {
    this.listeners.get(event)?.delete(listener as unknown as Listener);
    return this;
  }

  emit<K extends keyof ZigbeeControllerEventMap>(
    event: K,
    ...args: Parameters<ZigbeeControllerEventMap[K]>
  ): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...(args as ReadonlyArray<unknown>));
    }
  }
}

export const ikeaRemoteDevice: ZigbeeDeviceRecord = {
  ieeeAddr: "0xbc33acfffe1edb9b",
  modelID: "TRADFRI remote control",
  manufacturerName: "IKEA of Sweden",
  type: "EndDevice",
  meta: {},
};

let transactionSequence = 0;

export const makeZigbeeMessage = (input: {
  readonly type: string;
  readonly cluster: string | number;
  readonly data?: unknown;
  readonly device?: ZigbeeDeviceRecord;
  readonly endpointId?: number;
  readonly meta?: unknown;
}): ZigbeeMessagePayload => ({
  type: input.type,
  cluster: input.cluster,
  data: input.data ?? {},
  device: input.device ?? ikeaRemoteDevice,
  endpoint: { ID: input.endpointId ?? 1 },
  meta: input.meta ?? {
    zclTransactionSequenceNumber: ++transactionSequence,
  },
  linkquality: 100,
  groupID: 0,
});
