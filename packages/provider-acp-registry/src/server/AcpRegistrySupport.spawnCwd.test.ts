import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";

const decodeAcpRegistrySettings = Schema.decodeSync(AcpRegistrySettings);

const layer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("spawnCwd tests must not fetch the registry")),
  ),
);

describe("AcpRegistrySupport spawnCwd", () => {
  it.effect("keeps the caller cwd when spawnCwd is missing and uses a managed cwd when set", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cacheDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-spawncwd-" });
      const commandPath = (yield* HostProcess.Environment).NODE ?? process.execPath;
      const resolver = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
        cacheDir,
        toolsDir: `${cacheDir}/tools`,
        registryUrl: "https://registry.test/registry.json",
      });
      const decoded = decodeAcpRegistrySettings({
        source: "local",
        commandPath,
        commandArgs: ["--profile", "acp"],
      });
      const { spawnCwd: _missing, ...withoutSpawnCwd } = decoded;
      const ordinary = yield* resolver.resolve(withoutSpawnCwd as typeof decoded, cacheDir);
      expect(ordinary.spawn.cwd).toBe(cacheDir);
      expect(ordinary.spawn.command.toLowerCase()).toContain("node");
      const managed = decodeAcpRegistrySettings({
        source: "local",
        commandPath,
        commandArgs: ["--profile", "acp"],
        spawnCwd: `${cacheDir}/managed-work`,
      });
      expect((yield* resolver.resolve(managed, cacheDir)).spawn.cwd).toBe(
        `${cacheDir}/managed-work`,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
