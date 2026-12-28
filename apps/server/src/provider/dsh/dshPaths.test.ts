// oxlint-disable effecttsgo/node-builtin-import -- 测试需要真实路径或子进程。
import { describe, expect, it } from "vite-plus/test";
import * as NodePath from "node:path";
import { isPathInside, isSafeDshInstanceId } from "./dshPaths.ts";

const path = {
  resolve: (...parts: string[]) => NodePath.win32.resolve(...parts),
  relative: (from: string, to: string) => NodePath.win32.relative(from, to),
  isAbsolute: (value: string) => NodePath.win32.isAbsolute(value),
} as never;

describe("dshPaths", () => {
  it("accepts safe instance ids and rejects traversal", () => {
    expect(isSafeDshInstanceId("dsh-work")).toBe(true);
    expect(isSafeDshInstanceId("../escape")).toBe(false);
    expect(isSafeDshInstanceId("a/b")).toBe(false);
  });

  it("does not treat the managed root as inside itself", () => {
    expect(isPathInside(path, "C:\\t3\\providers\\dsh", "C:\\t3\\providers\\dsh")).toBe(false);
    expect(isPathInside(path, "C:\\t3\\providers\\dsh", "C:\\t3\\providers\\dsh\\work")).toBe(true);
    expect(isPathInside(path, "C:\\t3\\providers\\dsh", "C:\\t3\\providers\\other")).toBe(false);
  });
});
