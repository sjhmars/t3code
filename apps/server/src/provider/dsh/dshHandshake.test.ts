import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { parseDshHandshakeResponse, runDshAcpHandshake } from "./dshHandshake.ts";

const fixtureSource = (mode: string) => `#!/usr/bin/env node
import * as NodeReadline from "node:readline";
const mode = ${JSON.stringify(mode)};
const rl = NodeReadline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const request = JSON.parse(line);
  if (mode === "error") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "nope" } }) + "\\n");
    return;
  }
  if (mode === "bad-id") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 99, result: { protocolVersion: 1 } }) + "\\n");
    return;
  }
  if (mode === "no-version") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1 } }) + "\\n");
});
`;

describe("dshHandshake", () => {
  it("accepts a matching initialize result and rejects error or mismatched replies", () => {
    expectParse('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}', true);
    expectParse('{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"nope"}}', false);
    expectParse('{"jsonrpc":"2.0","id":2,"result":{"protocolVersion":1}}', false);
    expectParse('{"jsonrpc":"2.0","id":1,"result":{}}', false);
  });

  it.live("runs the production handshake against a self-contained protocol fixture", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dsh-handshake-" });
      const ok = path.join(root, "ok.mjs");
      const error = path.join(root, "error.mjs");
      yield* fs.writeFileString(ok, fixtureSource("ok"));
      yield* fs.writeFileString(error, fixtureSource("error"));
      const env = { PATH: path.dirname(process.execPath) };
      const version = yield* runDshAcpHandshake({
        nodePath: process.execPath,
        cliEntry: ok,
        cwd: root,
        env,
      });
      assert.equal(version, 1);
      const failed = yield* runDshAcpHandshake({
        nodePath: process.execPath,
        cliEntry: error,
        cwd: root,
        env,
      }).pipe(Effect.exit);
      assert.equal(Exit.isFailure(failed), true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const expectParse = (line: string, ok: boolean) => {
  assert.equal(parseDshHandshakeResponse(line, 1).ok, ok);
};
