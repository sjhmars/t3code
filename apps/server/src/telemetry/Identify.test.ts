import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as HealthTelemetry from "./HealthTelemetry.ts";

it.layer(NodeServices.layer)("telemetry identity", (it) => {
  it.effect("creates no analytics ID or health file and leaves legacy IDs untouched", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const files = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const observe = Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        yield* analytics.recordOwners([{ source: "connect", ownerId: "test-account" }], "server");
        yield* analytics.watchOwners([{ source: "device", ownerId: "test-device" }], "client");
        assert.isFalse(yield* analytics.record("server.boot.heartbeat"));
        yield* analytics.flush;
      }).pipe(
        Effect.provide(HealthTelemetry.layer.pipe(Layer.provideMerge(AnalyticsService.layer))),
        Effect.scoped,
      );
      yield* observe;
      assert.isFalse(yield* files.exists(config.anonymousIdPath));
      assert.isFalse(yield* files.exists(path.join(config.stateDir, "telemetry-health.json")));
      yield* files.writeFileString(config.anonymousIdPath, "legacy");
      yield* observe;
      assert.equal(yield* files.readFileString(config.anonymousIdPath), "legacy");
    }).pipe(
      Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-local-identity-" })),
    ),
  );
});
