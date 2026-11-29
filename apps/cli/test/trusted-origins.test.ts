import { describe, expect, test } from "vitest";
import {
  ServeConfigError,
  hostAllowed,
  originAllowed,
  parseTrustedOrigin,
  serviceLinks,
  serviceOrigin,
  serviceUrl,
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

describe("service links", () => {
  test("reachable origins come before loopback and each link carries the token", () => {
    const links = serviceLinks({
      url: "http://127.0.0.1:47832",
      token: "secret",
      trustedOrigins: ["http://brendan-box:47832", "http://brendan-box.tail0bfa9.ts.net:47832"],
    });
    expect(links).toEqual([
      "http://brendan-box:47832/?token=secret",
      "http://brendan-box.tail0bfa9.ts.net:47832/?token=secret",
      "http://127.0.0.1:47832/?token=secret",
    ]);
  });

  test("an origin the service already advertises is printed once", () => {
    expect(
      serviceLinks({
        url: "http://box:47832",
        token: "t",
        trustedOrigins: ["http://box:47832/"],
      }),
    ).toEqual(["http://box:47832/?token=t"]);
  });
});

describe("bound interface", () => {
  test("a non-loopback bind admits only its own address", () => {
    const origin = serviceOrigin("100.88.38.104", 47832);
    expect(origin).toBe("http://100.88.38.104:47832");

    expect(hostAllowed("100.88.38.104:47832", 47832, false, [origin])).toBe(true);
    expect(originAllowed(origin, 47832, false, [origin])).toBe(true);

    expect(hostAllowed("100.88.38.104:9999", 47832, false, [origin])).toBe(false);
    expect(hostAllowed("100.88.38.105:47832", 47832, false, [origin])).toBe(false);
    expect(originAllowed("http://evil.example", 47832, false, [origin])).toBe(false);
  });

  test("a wildcard bind advertises loopback and a v6 bind is bracketed", () => {
    expect(serviceUrl("0.0.0.0", 47832)).toBe("http://127.0.0.1:47832");
    expect(serviceUrl("::", 47832)).toBe("http://127.0.0.1:47832");
    expect(serviceUrl("fd7a:115c:a1e0::3801:2085", 47832)).toBe(
      "http://[fd7a:115c:a1e0::3801:2085]:47832",
    );
  });
});
