import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";

import { sendingTelemetryTier } from "@t3tools/contracts/server";
import * as AnalyticsService from "./AnalyticsService.ts";

it.effect("locks direct and fleet tier changes without saving a new choice", () =>
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    const status = yield* analytics.status;
    assert.equal(status.configuredTier, "off");
    assert.equal(sendingTelemetryTier(status), "off");
    assert.deepEqual(yield* Stream.runCollect(analytics.statusChanges), [status]);
    for (const tier of ["off", "minimal", "full"] as const) {
      for (const input of [
        { tier, raise: true },
        { tier, source: "fleet_sync" as const },
      ]) {
        const error = yield* Effect.flip(analytics.setTier(input));
        assert.equal(error._tag, "TelemetryLockedError");
        assert.deepEqual(yield* analytics.status, status);
      }
    }
  }).pipe(Effect.provide(AnalyticsService.layer)),
);

it.effect("declines product, error and feedback events without periodic or shutdown delivery", () =>
  Effect.gen(function* () {
    let requests = 0;
    const http = HttpClient.make(() => {
      requests++;
      return Effect.die("unexpected telemetry upload");
    });
    yield* Effect.gen(function* () {
      const analytics = yield* AnalyticsService.AnalyticsService;
      for (const name of [
        "server.boot.heartbeat",
        "client.turn.requested",
        "feature.used",
        "agent.feedback",
        "app.crashed",
        "server.update.settled",
        "mcp.delegated_task.finished",
      ]) {
        assert.isFalse(yield* analytics.record(name));
      }
      for (const runtime of ["server", "web", "desktop"] as const) {
        assert.isFalse(
          yield* analytics.recordError({ runtime, source: "test", errorTag: "Error" }),
        );
      }
      yield* TestClock.adjust("1 hour");
      yield* analytics.flush;
    }).pipe(
      Effect.provide(AnalyticsService.layer),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.scoped,
    );
    assert.equal(requests, 0);
  }),
);
