import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import { Zigbee, type ZigbeeDeviceInfo, type ZigbeeEvent } from "../packages/zigbee/src/index.ts";

export const zigbeeFixtureState: {
  exercise: boolean;
  ready: boolean;
  events: Array<ZigbeeEvent>;
  devices: ReadonlyArray<ZigbeeDeviceInfo>;
  permitJoinCalls: Array<number>;
  handleDevices: number;
} = {
  exercise: true,
  ready: false,
  events: [],
  devices: [],
  permitJoinCalls: [],
  handleDevices: 0,
};

export default Ballast.script(function* () {
  const zigbee = yield* Zigbee.Network("zigbee");
  const subscription = yield* Zigbee.Events.subscribe(zigbee, { id: "zigbee-events" });

  return Effect.all(
    [
      subscription.forEach((event) => {
        zigbeeFixtureState.events.push(event);
        return Effect.void;
      }),
      Effect.gen(function* () {
        if (zigbeeFixtureState.exercise) {
          zigbeeFixtureState.devices = yield* zigbee.devices();
          yield* zigbee.permitJoin(30);
          zigbeeFixtureState.permitJoinCalls.push(30);
          const plain = yield* zigbee.handle;
          zigbeeFixtureState.handleDevices = (yield* plain.devices()).length;
          yield* plain.permitJoin(15);
          zigbeeFixtureState.permitJoinCalls.push(15);
        }
        zigbeeFixtureState.ready = true;
        yield* Effect.never;
      }),
    ],
    { concurrency: "unbounded" },
  );
});
