import { describePackage, type PackageDescriptor, type PackageInfo } from "@ballast/core";

import { subscriptions } from "./eventsub/subscriptions.ts";
import { requests } from "./helix/requests.ts";
import { twitchAccountResource } from "./resource.ts";

/** Twitch account resource plus the EventSub topics and Helix requests it supports. */
export const ballastPackage: PackageDescriptor = {
  name: "@ballast/twitch",
  description: "Twitch account resource with EventSub topics and typed Helix requests.",
  resources: [twitchAccountResource],
  subscriptions: Object.values(subscriptions).map((definition) => ({
    name: definition.name,
    type: definition.type,
    scopes: definition.scopes,
    docsUrl: definition.docsUrl,
  })),
  requests: Object.values(requests).map((request) => ({
    name: request.name,
    method: request.method,
    path: request.path,
    scopes: request.scopes,
    docsUrl: request.docsUrl,
  })),
  exports: [
    "Account",
    "Authorization",
    "EventSub",
    "Helix",
    "Protocol",
    ...Object.values(subscriptions).map((definition) => definition.name),
  ],
};

export const twitchPackage: PackageInfo = describePackage(ballastPackage);
