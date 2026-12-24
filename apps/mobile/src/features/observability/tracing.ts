import * as RelayTracing from "@t3tools/shared/relayTracing";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

// Relay connections still work without initializing a tracing exporter.
export const layer = Layer.succeed(RelayTracing.RelayClientTracer, Option.none());
