// oxlint-disable effecttsgo/node-builtin-import -- 测试需要真实子进程读取登录入口。
import * as NodeChildProcess from "node:child_process";
import { describe, expect, it } from "vite-plus/test";
import { parseTrustedLoginUrl } from "./dshAuth.ts";

describe("dsh login subprocess", () => {
  it("reads a loopback login URL before the child exits", async () => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        "console.log('dsh web: http://127.0.0.1:34567/?token=secret-token'); setInterval(() => {}, 1000);",
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    const url = await new Promise<string | null>((resolve, reject) => {
      child.stdout.setEncoding("utf8");
      let buffer = "";
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        const line = buffer.split(/\r?\n/).find((item) => item.trim() !== "");
        if (line === undefined) return;
        resolve(parseTrustedLoginUrl(line));
      });
      child.on("error", reject);
      child.on("exit", () => {
        if (buffer.trim() === "") reject(new Error("login URL was not printed"));
      });
    });
    child.kill();
    expect(url).toBe("http://127.0.0.1:34567/?token=secret-token");
  });
});
