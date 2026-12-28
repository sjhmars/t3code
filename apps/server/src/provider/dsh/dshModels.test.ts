import { describe, expect, it } from "vite-plus/test";
import { parseDshModelRoute } from "./dshModels.ts";

describe("parseDshModelRoute", () => {
  it("reads the route from the ACP model identifier", () => {
    expect(parseDshModelRoute('["deepseek-official","deepseek-v4-flash"]')).toBe(
      "deepseek-official",
    );
    expect(parseDshModelRoute('["deepseek-account","deepseek-v4-flash"]')).toBe("deepseek-account");
  });

  it("does not treat a substring as a route", () => {
    expect(parseDshModelRoute("my-deepseek-official-proxy")).toBeNull();
    expect(parseDshModelRoute("deepseek-v4-flash")).toBeNull();
  });

  it("rejects an incomplete model identifier", () => {
    expect(parseDshModelRoute("deepseek-official")).toBeNull();
    expect(parseDshModelRoute('["deepseek-official"]')).toBeNull();
    expect(parseDshModelRoute('["deepseek-official",""]')).toBeNull();
  });
});
