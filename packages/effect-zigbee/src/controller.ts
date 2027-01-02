import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Controller } from "zigbee-herdsman";
import type { AdapterTypes, Models } from "zigbee-herdsman";
import { setupZigbeeDevice } from "./setup.ts";
import type {
  ZigbeeController,
  ZigbeeDeviceRecord,
  ZigbeeNetworkConfig,
  ZigbeeSetupResult,
} from "./types.ts";

const defaultPanId = 0x1a62;
const defaultChannel = 11;

const mapDevice = (device: Models.Device): ZigbeeDeviceRecord => ({
  ieeeAddr: device.ieeeAddr,
  meta: device.meta,
  ...(device.modelID === undefined ? {} : { modelID: device.modelID }),
  ...(device.manufacturerName === undefined
    ? {}
    : { manufacturerName: device.manufacturerName }),
  ...(device.type === undefined ? {} : { type: device.type }),
  ...(device.networkAddress === undefined
    ? {}
    : { networkAddress: device.networkAddress }),
  ...(device.powerSource === undefined ? {} : { powerSource: device.powerSource }),
  ...(device.softwareBuildID === undefined
    ? {}
    : { softwareBuildID: device.softwareBuildID }),
  ...(device.applicationVersion === undefined
    ? {}
    : { applicationVersion: device.applicationVersion }),
  ...(device.lastSeen === undefined ? {} : { lastSeen: device.lastSeen }),
});

/**
 * Default coordinator controller. Uses zigbee-herdsman's adapter discovery for
 * serial mdns/USB paths when port and/or adapter are omitted.
 */
export const createZigbeeController = (
  config: ZigbeeNetworkConfig,
): ZigbeeController => {
  const directory = config.databaseDirectory;
  mkdirSync(directory, { recursive: true });

  const transport: AdapterTypes.TransportOptions = {
    ...(config.port === undefined ? {} : { path: config.port }),
    ...(config.adapter === undefined ? {} : { adapter: config.adapter }),
    ...(config.baudRate === undefined ? {} : { baudRate: config.baudRate }),
    ...(config.rtscts === undefined ? {} : { rtscts: config.rtscts }),
  };
  const network: AdapterTypes.NetworkOptions = {
    panID: config.panId ?? defaultPanId,
    channelList: [config.channel ?? defaultChannel],
    ...(config.extendedPanId === undefined
      ? {}
      : { extendedPanID: [...config.extendedPanId] }),
    ...(config.networkKey === undefined ? {} : { networkKey: [...config.networkKey] }),
    ...(config.networkKeyDistribute === undefined
      ? {}
      : { networkKeyDistribute: config.networkKeyDistribute }),
  };
  const adapter: AdapterTypes.AdapterOptions = {
    disableLED: config.disableLed ?? false,
    ...(config.transmitPower === undefined
      ? {}
      : { transmitPower: config.transmitPower }),
  };

  const controller = new Controller({
    network,
    transport,
    databasePath: join(directory, "database.db"),
    databaseBackupPath: join(directory, "database.db.backup"),
    backupPath: join(directory, "coordinator_backup.json"),
    adapter,
    acceptJoiningDeviceHandler: async () => true,
  });

  const coordinatorEndpoint = () =>
    controller.getDevicesByType("Coordinator")[0]?.getEndpoint(1);

  const setupDevice = (
    device: unknown,
    options: { readonly configure?: boolean } = {},
  ): Promise<ZigbeeSetupResult> =>
    setupZigbeeDevice(device, {
      configure: options.configure ?? false,
      coordinatorEndpoint: coordinatorEndpoint(),
    });

  return {
    start: () => controller.start(),
    stop: () => controller.stop(),
    permitJoin: (seconds) => controller.permitJoin(seconds),
    getDevices: () => controller.getDevices().map(mapDevice),
    setupDevices: async () => {
      const results: Array<ZigbeeSetupResult> = [];
      for (const device of controller.getDevices()) {
        if (device.type === "Coordinator") continue;
        results.push(await setupDevice(device));
      }
      return results;
    },
    setupDevice,
    configureDevice: async (ieee) => {
      const devices =
        ieee === undefined
          ? controller.getDevices().filter((device) => device.type !== "Coordinator")
          : [controller.getDeviceByIeeeAddr(ieee)].filter(
              (device): device is Models.Device => device !== undefined,
            );
      const results: Array<ZigbeeSetupResult> = [];
      for (const device of devices) {
        results.push(await setupDevice(device, { configure: true }));
      }
      return results;
    },
    on: (event, listener) => {
      controller.on(event as never, listener as never);
      return controller;
    },
    off: (event, listener) => {
      controller.off(event as never, listener as never);
      return controller;
    },
  };
};
