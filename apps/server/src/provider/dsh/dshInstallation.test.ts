// oxlint-disable effecttsgo/node-builtin-import -- 安装测试检查隔离目录里的 staging 残留。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../../config.ts";
import { DshInstallation, layer as dshInstallationLayer } from "./dshInstallation.ts";
import { DSH_CLI_VERSION, DSH_NODE_VERSION } from "./dshManifest.ts";

const seedManagedInstall = (stateDir: string, version: string) => {
  const runtime = NodePath.join(stateDir, "tools", "dsh", "runtime", DSH_NODE_VERSION);
  const cli = NodePath.join(
    stateDir,
    "tools",
    "dsh",
    "cli",
    version,
    "node_modules",
    "@deepseek-ai",
    "dsh",
    "lib",
  );
  NodeFS.mkdirSync(runtime, { recursive: true });
  NodeFS.mkdirSync(cli, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(runtime, "node.exe"), "node");
  NodeFS.writeFileSync(NodePath.join(cli, "bin.js"), "cli");
};

describe("DshInstallation", () => {
  it.live("reuses one install task, cancels without leftover staging, and can retry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-dsh-install-" }),
      );
      const stateDir = path.join(baseDir, "userdata");
      seedManagedInstall(stateDir, DSH_CLI_VERSION);
      NodeFS.writeFileSync(
        NodePath.join(stateDir, "tools", "dsh", "active.json"),
        `${JSON.stringify({ nodeVersion: DSH_NODE_VERSION, dshVersion: DSH_CLI_VERSION, previousDshVersion: null })}\n`,
      );
      let requests = 0;
      let firstRequest = yield* Deferred.make<void>();
      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() =>
          Effect.sync(() => {
            requests += 1;
          }).pipe(
            Effect.andThen(Deferred.succeed(firstRequest, undefined)),
            Effect.andThen(Effect.never),
          ),
        ),
      );
      const layer = dshInstallationLayer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
        Layer.provide(http),
        Layer.provide(NodeServices.layer),
        Layer.provideMerge(Layer.succeed(HostProcess.Platform, "win32")),
        Layer.provideMerge(Layer.succeed(HostProcess.Architecture, "x64")),
      );
      yield* Effect.gen(function* () {
        const installation = yield* DshInstallation;
        const starts = yield* Effect.all(
          Array.from({ length: 4 }, () => installation.start),
          { concurrency: "unbounded" },
        );
        yield* Deferred.await(firstRequest);
        assert.equal(requests, 1);
        assert.equal(new Set(starts.map((state) => state.operationId)).size, 1);
        const cancelled = yield* installation.cancel(starts[0]?.operationId ?? "");
        assert.equal(cancelled.phase, "cancelled");
        const launch = yield* installation.resolve;
        assert.equal(launch.dshVersion, DSH_CLI_VERSION);
        const tools = NodePath.join(stateDir, "tools", "dsh");
        const leftovers = NodeFS.existsSync(tools)
          ? NodeFS.readdirSync(tools).filter((name) => name.startsWith("staging-"))
          : [];
        assert.deepEqual(leftovers, []);
        firstRequest = yield* Deferred.make<void>();
        const retried = yield* installation.start;
        yield* Deferred.await(firstRequest);
        assert.equal(requests, 2);
        assert.equal(retried.phase, "downloading");
        yield* installation.cancel(retried.operationId ?? "");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
