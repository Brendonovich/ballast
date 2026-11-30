/**
 * Cloud-mode Twitch demo: a mock Ballast cloud with one cursor-replayable
 * relay stream. No Twitch account or network access is involved.
 *
 *   node --experimental-strip-types apps/cli/scripts/twitch-cloud-mock.ts [--data-dir <dir>]
 *
 * Then run the printed `ballast run` command. Every redemption published with
 * `curl "<cloud>/demo/redeem?title=Hydrate"` is kept in the stream log, so it
 * is replayed after a reconnect or agent restart from the persisted cursor.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockCloudServer } from "../test/support/mock-cloud.ts";

const args = process.argv.slice(2);
let dataDir: string | undefined;
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === "--data-dir") {
    dataDir = args[index + 1];
    if (dataDir === undefined) throw new Error("--data-dir requires a value");
    index++;
  } else {
    throw new Error(`Unknown option "${arg}"`);
  }
}

const resolvedDataDir =
  dataDir ?? (await mkdtemp(join(tmpdir(), "ballast-twitch-relay-demo-")));

const cloud = await startMockCloudServer();

const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const fixture = fileURLToPath(new URL("../test/fixtures/twitch-relay.ts", import.meta.url));
const env = "BALLAST_DATA_DIR=" + resolvedDataDir;

console.log("[twitch-cloud-mock] cloud: " + cloud.url);
console.log("[twitch-cloud-mock] state: " + resolvedDataDir);
console.log("");
console.log("[twitch-cloud-mock] pair this data dir with the mock cloud:");
console.log(
  "  " +
    env +
    " node --experimental-strip-types --no-warnings=ExperimentalWarning " +
    bin +
    " pair --cloud " +
    cloud.url,
);
console.log("");
console.log("[twitch-cloud-mock] run the relay fixture:");
console.log(
  "  " +
    env +
    " node --experimental-strip-types --no-warnings=ExperimentalWarning " +
    bin +
    " run " +
    fixture +
    " --connection-mode cloud",
);
console.log("");
console.log("[twitch-cloud-mock] publish a redemption:");
console.log('  curl "' + cloud.url + '/demo/redeem?title=Hydrate"');
console.log("");

let stopping = false;
const stop = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  await cloud.close();
  process.exit(0);
};

process.on("SIGINT", () => {
  void stop();
});
process.on("SIGTERM", () => {
  void stop();
});

await new Promise<void>(() => undefined);
