import { RelayClientTracer } from "@t3tools/shared/relayTracing";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

// No exporter, session identifier, settings watcher, or consent callbacks.
export const layer = Layer.succeed(RelayClientTracer, Option.none());
