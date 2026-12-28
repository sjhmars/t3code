import { describe, expect, it } from "vite-plus/test";
import { parseTrustedLoginUrl } from "./dshAuth.ts";

describe("parseTrustedLoginUrl", () => {
  it("accepts the official loopback login line", () => {
    expect(parseTrustedLoginUrl("dsh web: http://127.0.0.1:54321/?token=secret")).toBe(
      "http://127.0.0.1:54321/?token=secret",
    );
  });

  it("rejects a non-loopback login URL", () => {
    expect(parseTrustedLoginUrl("dsh web: http://example.com:54321/?token=secret")).toBeNull();
    expect(parseTrustedLoginUrl("http://192.168.1.8:54321/?token=secret")).toBeNull();
  });
});
