import { describe, expect, test } from "vitest";
import {
  ServeConfigError,
  hostAllowed,
  originAllowed,
  parseTrustedOrigin,
} from "../src/service/config.ts";

describe("trusted reverse-proxy origins", () => {
  test("a trusted origin admits its own host and origin but nothing else", () => {
    const origin = parseTrustedOrigin("https://box.tailnet.ts.net:8446", "test");
    expect(origin).toBe("https://box.tailnet.ts.net:8446");

    expect(hostAllowed("box.tailnet.ts.net:8446", 1234, false, [origin])).toBe(true);
    expect(originAllowed("https://box.tailnet.ts.net:8446", 1234, false, [origin])).toBe(true);

    expect(hostAllowed("evil.example:8446", 1234, false, [origin])).toBe(false);
    expect(hostAllowed("127.0.0.1:8446", 1234, false, [origin])).toBe(false);
    expect(originAllowed("https://evil.example", 1234, false, [origin])).toBe(false);
  });

  test("a default-port origin matches the bare host a proxy sends", () => {
    const origin = parseTrustedOrigin("https://box.tailnet.ts.net/", "test");
    expect(origin).toBe("https://box.tailnet.ts.net");
    expect(hostAllowed("box.tailnet.ts.net", 1234, false, [origin])).toBe(true);
  });

  test("a trusted origin must be a bare http(s) origin", () => {
    for (const value of [
      "box.tailnet.ts.net",
      "https://box.tailnet.ts.net/path",
      "https://box.tailnet.ts.net?x=1",
      "https://user:pass@box.tailnet.ts.net",
      "ftp://box.tailnet.ts.net",
    ]) {
      expect(() => parseTrustedOrigin(value, "BALLAST_TRUSTED_ORIGINS")).toThrow(ServeConfigError);
    }
  });
});
