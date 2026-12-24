import { assert, it } from "@effect/vitest";
import { RelayClientTracer, withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { layer } from "./relayTracing.ts";

it.effect("runs the relay operation without a product tracer or HTTP client", () =>
  Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* RelayClientTracer));
    const result = yield* Effect.succeed("connected").pipe(
      Effect.withSpan("relay.connect"),
      withRelayClientTracing,
    );
    assert.equal(result, "connected");
  }).pipe(Effect.provide(layer)),
);
