import { Effect } from "effect";
import * as Ballast from "@ballast/core";
import { Zigbee } from "@ballast/zigbee";

export default Ballast.script(function* () {
  const zigbee = yield* Zigbee.Network("zigbee");
  const events = yield* Zigbee.Events.subscribe(zigbee, { id: "zigbee-events" });

  return events.forEach((event) => {
    if (event.type !== "message" || event.action === undefined) return Effect.void;
    return Effect.log(`${event.ieee} ${event.action}`);
  });
});
