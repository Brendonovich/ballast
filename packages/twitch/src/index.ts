export * as Authorization from "./authorization.ts";
export * from "./credential.ts";
export * as EventSub from "./eventsub/index.ts";
export * as Helix from "./helix/index.ts";
export * as Protocol from "./protocol/index.ts";
export * from "./resource.ts";
export * from "./script/account.ts";
export * from "./script/topics.ts";
export { twitchPackage } from "./catalog.ts";

import { twitchAccountResource } from "./resource.ts";

export const twitchResources = [twitchAccountResource] as const;
