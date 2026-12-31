import assert from "node:assert/strict";
import test from "node:test";
import { setupZigbeeDevice } from "../packages/effect-zigbee/src/index.ts";

const makeDevice = () => {
  const customClusters: Array<{ name: string; id: number | string | undefined }> = [];
  const bound: Array<{ cluster: string; target: unknown }> = [];
  const endpoint = new Proxy(
    {
      ID: 1,
      getInputClusters: () => [{ name: "genOnOff" }, { name: "genPowerCfg" }],
      getOutputClusters: () => [{ name: "genLevelCtrl" }, { name: "genScenes" }],
      bind: async (cluster: string, target: unknown) => {
        bound.push({ cluster, target });
      },
    },
    {
      get(target, property, receiver) {
        if (property in target) return Reflect.get(target, property, receiver);
        if (typeof property === "string") {
          return async () => undefined;
        }
        return undefined;
      },
    },
  );
  const device = {
    ieeeAddr: "0xbc33acfffe1edb9b",
    modelID: "TRADFRI remote control",
    manufacturerName: "IKEA of Sweden",
    type: "EndDevice",
    softwareBuildID: "24.4.5",
    meta: {},
    endpoints: [endpoint],
    addCustomCluster: (name: string, definition: { ID?: number | string }) => {
      customClusters.push({ name, id: definition.ID });
    },
    getEndpoint: (id: number) => (id === 1 ? endpoint : undefined),
    getInputClusters: () => [{ name: "genOnOff" }, { name: "genPowerCfg" }],
    getOutputClusters: () => [{ name: "genLevelCtrl" }, { name: "genScenes" }],
    definition: undefined as unknown,
  };
  return { device, customClusters, bound };
};

test("setup runs converter onEvent start and registers IKEA custom clusters", async () => {
  const { device, customClusters } = makeDevice();
  const result = await setupZigbeeDevice(device);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.notEqual(device.definition, undefined);
  assert.ok(customClusters.some((entry) => entry.name === "manuSpecificIkeaUnknown" && entry.id === 0xfc7c));
  assert.ok(customClusters.some((entry) => entry.name === "genScenes"));
});

test("configure runs definition configure and explicit cluster bindings", async () => {
  const { device, bound } = makeDevice();
  const coordinatorEndpoint = { ID: 1, kind: "coordinator" };
  await setupZigbeeDevice(device, {
    configure: true,
    coordinatorEndpoint,
  });
  assert.ok(bound.some((entry) => entry.cluster === "genOnOff" && entry.target === coordinatorEndpoint));
  assert.ok(bound.some((entry) => entry.cluster === "genLevelCtrl" && entry.target === coordinatorEndpoint));
  assert.ok(bound.some((entry) => entry.cluster === "genScenes" && entry.target === coordinatorEndpoint));
  assert.ok(bound.some((entry) => entry.cluster === "genPowerCfg" && entry.target === coordinatorEndpoint));
});
