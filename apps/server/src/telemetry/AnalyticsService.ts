import { productTelemetryDisabled } from "@t3tools/shared/otelEnvironment";
import {
  TelemetryLockedError,
  type ServerSetTelemetryTierInput,
  type ServerTelemetryStatus,
} from "@t3tools/contracts/server";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { TelemetryOwner } from "./Identify.ts";

export interface AnalyticsErrorReport {
  readonly runtime: "server" | "web" | "desktop";
  readonly source: string;
  readonly errorTag: string;
  readonly appFrames?: ReadonlyArray<string> | undefined;
  readonly provider?: string | undefined;
  readonly rawModel?: string | undefined;
}

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;

    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<boolean>;

    readonly recordError: (report: AnalyticsErrorReport) => Effect.Effect<boolean>;

    readonly setTier: (
      input: ServerSetTelemetryTierInput,
    ) => Effect.Effect<ServerTelemetryStatus, TelemetryLockedError | ServerSettingsError>;

    readonly flush: Effect.Effect<void>;

    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;

    readonly watchOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/telemetry/AnalyticsService") {}

// Keep callers and the RPC contract compatible without allocating an identity, a
// queue, an HTTP client, a periodic worker or a shutdown hook. A false result
// also tells Agent Feedback to keep the report local and mark it unsent.
export const layer = Layer.succeed(
  AnalyticsService,
  AnalyticsService.of({
    status: Effect.succeed(productTelemetryDisabled),
    statusChanges: Stream.succeed(productTelemetryDisabled),
    record: Function.constant(Effect.succeed(false)),
    recordError: Function.constant(Effect.succeed(false)),
    setTier: Function.constant(Effect.fail(new TelemetryLockedError(productTelemetryDisabled))),
    flush: Effect.void,
    recordOwners: Function.constant(Effect.void),
    watchOwners: Function.constant(Effect.void),
  }),
);
