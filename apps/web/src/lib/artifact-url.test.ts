import { describe, expect, test } from "vitest";
import type { ArtifactFrameLocation } from "./artifact-url.ts";
import { artifactFrameUrl } from "./artifact-url.ts";

const minted = "http://127.0.0.1:47831/a/a1.proj.token/chat/index.html";

const at = (
  protocol: string,
  hostname: string,
  href: string,
): ArtifactFrameLocation => ({ protocol, hostname, href });

describe("artifact frame urls", () => {
  test("a remote app host embeds through the host it was loaded from", () => {
    expect(
      artifactFrameUrl(minted, at("http:", "brendan-box", "http://brendan-box:47832/")),
    ).toBe("http://brendan-box:47831/a/a1.proj.token/chat/index.html");
  });

  test("a bound address and a tailnet name keep their port and path", () => {
    expect(
      artifactFrameUrl(
        "http://127.0.0.1:47999/a/tok/chat/index.html",
        at(
          "http:",
          "brendan-box.tail0bfa9.ts.net",
          "http://brendan-box.tail0bfa9.ts.net:47832/",
        ),
      ),
    ).toBe("http://brendan-box.tail0bfa9.ts.net:47999/a/tok/chat/index.html");
  });

  test("loopback and the desktop shell keep the minted url", () => {
    for (const location of [
      at("http:", "127.0.0.1", "http://127.0.0.1:47832/"),
      at("http:", "localhost", "http://localhost:47832/"),
      at("ballast:", "app", "ballast://app/"),
    ]) {
      expect(artifactFrameUrl(minted, location)).toBe(minted);
    }
  });
});
