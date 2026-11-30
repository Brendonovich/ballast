import { describe, expect, test } from "vitest";
import {
  artifactContentSecurityPolicy,
  artifactGatewayBindHost,
} from "../src/artifact-url.ts";

describe("artifact gateway network", () => {
  test("follows the service interface, staying on loopback by default", () => {
    expect(artifactGatewayBindHost(undefined)).toBe("127.0.0.1");
    expect(artifactGatewayBindHost("127.0.0.1")).toBe("127.0.0.1");
    expect(artifactGatewayBindHost("localhost")).toBe("127.0.0.1");
    expect(artifactGatewayBindHost("100.88.38.104")).toBe("0.0.0.0");
    expect(artifactGatewayBindHost("0.0.0.0")).toBe("0.0.0.0");
    expect(artifactGatewayBindHost("::")).toBe("::");
  });

  test("a trusted origin may frame an artifact and reach its socket", () => {
    const csp = artifactContentSecurityPolicy(47831, {
      trustedOrigins: ["http://brendan-box:47832"],
    });
    expect(csp).toContain("connect-src ws://127.0.0.1:47831");
    expect(csp).toContain("ws://brendan-box:47831");
    expect(csp).toContain("frame-ancestors http://127.0.0.1:*");
    expect(csp).toContain("http://brendan-box:47832");
    expect(csp).toMatch(/frame-ancestors [^;]*ballast:\/\/app/);
  });

  test("a bound interface is admitted for the app page on that address", () => {
    const csp = artifactContentSecurityPolicy(47831, { host: "100.88.38.104" });
    expect(csp).toContain("http://100.88.38.104:*");
    expect(csp).toContain("ws://100.88.38.104:47831");
    // A wildcard bind has no address of its own to name.
    expect(artifactContentSecurityPolicy(47831, { host: "0.0.0.0" })).not.toContain(
      "http://0.0.0.0",
    );
  });
});
