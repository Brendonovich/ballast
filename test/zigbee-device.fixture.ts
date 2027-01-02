import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import {
  Zigbee,
  type ZigbeeDeviceInfo,
  type ZigbeeEvent,
} from "../packages/zigbee/src/index.ts";

export const zigbeeDeviceFixtureState: {
  ready: boolean;
  info: ZigbeeDeviceInfo | undefined;
  handleInfo: ZigbeeDeviceInfo | undefined;
  events: Array<ZigbeeEvent>;
} = {
  ready: false,
  info: undefined,
  handleInfo: undefined,
  events: [],
};

export default Ballast.script(function* () {
  const zigbee = yield* Zigbee.Network("zigbee");
  const remote = yield* Zigbee.Device("remote", { network: zigbee });
  const events = yield* Zigbee.Events.subscribe(remote, { id: "remote-events" });

  return Effect.all(
    [
      events.forEach((event) => {
        zigbeeDeviceFixtureState.events.push(event);
        return Effect.void;
      }),
      Effect.gen(function* () {
        zigbeeDeviceFixtureState.info = yield* remote.info();
        const plain = yield* remote.handle;
        zigbeeDeviceFixtureState.handleInfo = yield* plain.info();
        zigbeeDeviceFixtureState.ready = true;
        yield* Effect.never;
      }),
    ],
    { concurrency: "unbounded" },
  );
});
