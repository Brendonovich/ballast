import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import { Zigbee } from "@ballast/zigbee";

export default Ballast.script(function* () {
  const zigbee = yield* Zigbee.Network("zigbee");
  const remote = yield* Zigbee.Device("remote", { network: zigbee });
  const events = yield* Zigbee.Events.subscribe(remote, { id: "remote-events" });

  return events.forEach((event) => {
    if (event.type !== "message" || event.action === undefined) return Effect.void;
    return Effect.log(`${event.ieee} ${event.action}`);
  });
});
