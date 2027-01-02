import { describePackage, type PackageDescriptor } from "@ballast/core";

import { twitchCredential } from "./credential.ts";
import { subscriptions } from "./eventsub/subscriptions.ts";
import { requests } from "./helix/requests.ts";
import { twitchAccountResource } from "./resource.ts";

/** Twitch account resource plus its OAuth credential, EventSub topics and Helix requests. */
export const ballastPackage: PackageDescriptor = {
  name: "@ballast/twitch",
  description: "Twitch account resource with EventSub topics and typed Helix requests.",
  resources: [twitchAccountResource],
  credentials: [twitchCredential],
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

export const twitchPackage = describePackage(ballastPackage);
