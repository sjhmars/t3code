import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

// The fork keeps the setting on the wire for compatibility, but never schedules Git fetches.
const disabled = Effect.succeed(Duration.zero);

export class VcsAutomaticFetchInterval extends Context.Reference<Effect.Effect<Duration.Duration>>(
  "t3/vcs/VcsAutomaticFetchInterval",
  { defaultValue: () => disabled },
) {}

export const layer = Layer.succeed(VcsAutomaticFetchInterval, disabled);
