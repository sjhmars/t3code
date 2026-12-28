import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { DshHarnessLoginState } from "@t3tools/contracts/dshHarness";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DshInstallation } from "./dshInstallation.ts";
import { DSH_LOGIN_TIMEOUT_MS } from "./dshManifest.ts";
import { sanitizeDshEnvironment } from "./dshEnvironment.ts";
import { dshInstanceAgents, dshInstanceHome, dshInstanceWork } from "./dshPaths.ts";
import * as ServerConfig from "../../config.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const LOGIN_LINE = /dsh web:\s*(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\S*)/i;
const LOOPBACK_URL = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?:[/?#]\S*)?$/i;

export const parseTrustedLoginUrl = (line: string): string | null => {
  const labeled = line.match(LOGIN_LINE);
  const candidate = labeled?.[1] ?? null;
  if (candidate === null || !LOOPBACK_URL.test(candidate)) return null;
  try {
    const url = new URL(candidate);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost" && url.hostname !== "[::1]") {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
};

export class DshAuth extends Context.Service<
  DshAuth,
  {
    readonly start: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<
      DshHarnessLoginState & { readonly openUrl: string | null },
      PlatformError.PlatformError
    >;
    readonly cancel: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<DshHarnessLoginState, PlatformError.PlatformError>;
    readonly state: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<DshHarnessLoginState, PlatformError.PlatformError>;
    readonly changes: (instanceId: ProviderInstanceId) => Stream.Stream<DshHarnessLoginState>;
    readonly stopAll: Effect.Effect<void>;
  }
>()("t3/provider/dsh/dshAuth") {}

const idle = (instanceId: ProviderInstanceId): DshHarnessLoginState => ({
  instanceId,
  phase: "idle",
  message: null,
  expiresAt: null,
});

const makeDshAuth = Effect.fn("makeDshAuth")(function* () {
  const installation = yield* DshInstallation;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;
  const hostEnv = yield* HostProcess.Environment;
  const scope = yield* Scope.Scope;
  const states = new Map<string, SubscriptionRef.SubscriptionRef<DshHarnessLoginState>>();
  const fibers = new Map<string, Fiber.Fiber<void>>();
  const urls = new Map<string, string>();

  const refFor = Effect.fn("DshAuth.refFor")(function* (instanceId: ProviderInstanceId) {
    const existing = states.get(instanceId);
    if (existing !== undefined) return existing;
    const created = yield* SubscriptionRef.make(idle(instanceId));
    states.set(instanceId, created);
    return created;
  });

  const stopInstance = Effect.fn("DshAuth.stopInstance")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const fiber = fibers.get(instanceId);
    if (fiber !== undefined) {
      yield* Fiber.interrupt(fiber);
      fibers.delete(instanceId);
    }
    urls.delete(instanceId);
  });

  const start = Effect.fn("DshAuth.start")(function* (instanceId: ProviderInstanceId) {
    yield* stopInstance(instanceId);
    const launch = yield* installation.resolve.pipe(Effect.orElseSucceed(() => null));
    const stateRef = yield* refFor(instanceId);
    if (launch === null) {
      const failed = {
        instanceId,
        phase: "failed" as const,
        message: "Install DeepSeek Harness before signing in.",
        expiresAt: null,
      };
      yield* SubscriptionRef.set(stateRef, failed);
      return { ...failed, openUrl: null };
    }
    const home = dshInstanceHome(path, config.stateDir, instanceId);
    const agents = dshInstanceAgents(path, config.stateDir, instanceId);
    const work = dshInstanceWork(path, config.stateDir, instanceId);
    if (!(yield* fs.exists(home)) || !(yield* fs.exists(agents)) || !(yield* fs.exists(work))) {
      const failed = {
        instanceId,
        phase: "failed" as const,
        message: "The managed DeepSeek Harness directories are not ready.",
        expiresAt: null,
      };
      yield* SubscriptionRef.set(stateRef, failed);
      return { ...failed, openUrl: null };
    }
    const expiresAtMs = (yield* Clock.currentTimeMillis) + DSH_LOGIN_TIMEOUT_MS;
    yield* SubscriptionRef.set(stateRef, {
      instanceId,
      phase: "starting",
      message: null,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
    });
    const env = sanitizeDshEnvironment(hostEnv, { dshHome: home, agentsHome: agents });
    const urlReady = yield* Deferred.make<string>();
    const waitingReady = yield* Deferred.make<void>();
    const fiber = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(
            launch.nodePath,
            [
              launch.cliEntry,
              "--profile",
              "web",
              "--host",
              "127.0.0.1",
              "--port",
              "0",
              "--no-open",
            ],
            { cwd: work, env, extendEnv: false, shell: false },
          ),
        );
        const readUrl = (stream: typeof child.stdout) =>
          stream.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) => {
              const url = parseTrustedLoginUrl(line);
              return url === null
                ? Effect.void
                : Deferred.succeed(urlReady, url).pipe(Effect.asVoid);
            }),
          );
        yield* Effect.all([readUrl(child.stdout), readUrl(child.stderr)], {
          concurrency: "unbounded",
        }).pipe(Effect.forkScoped);
        const found = yield* Deferred.await(urlReady).pipe(
          Effect.timeout(`${DSH_LOGIN_TIMEOUT_MS} millis`),
          Effect.option,
        );
        if (found._tag === "None") {
          yield* SubscriptionRef.set(stateRef, {
            instanceId,
            phase: "timedOut",
            message: "The official login page did not start in time.",
            expiresAt: null,
          });
          return;
        }
        urls.set(instanceId, found.value);
        yield* SubscriptionRef.set(stateRef, {
          instanceId,
          phase: "waiting",
          message: "Finish signing in on the official DeepSeek Harness page, then return here.",
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
        });
        yield* Deferred.succeed(waitingReady, undefined);
        const exit = yield* child.exitCode.pipe(
          Effect.timeout(`${DSH_LOGIN_TIMEOUT_MS} millis`),
          Effect.option,
        );
        if (exit._tag === "None") {
          yield* SubscriptionRef.set(stateRef, {
            instanceId,
            phase: "timedOut",
            message: "Sign-in timed out.",
            expiresAt: null,
          });
        }
      }),
    ).pipe(
      Effect.catchCause(() =>
        SubscriptionRef.update(stateRef, (state) =>
          state.phase === "waiting" || state.phase === "starting"
            ? {
                ...state,
                phase: "failed" as const,
                message: "The official login page stopped.",
                expiresAt: null,
              }
            : state,
        ),
      ),
      Effect.ensuring(Effect.sync(() => urls.delete(instanceId))),
      Effect.forkIn(scope),
    );
    fibers.set(instanceId, fiber);
    const found = yield* Deferred.await(urlReady).pipe(Effect.timeout("20 seconds"), Effect.option);
    if (found._tag === "Some") {
      yield* Deferred.await(waitingReady).pipe(Effect.timeout("5 seconds"), Effect.ignore);
    }
    const current = yield* SubscriptionRef.get(stateRef);
    return {
      ...current,
      openUrl: found._tag === "Some" ? found.value : (urls.get(instanceId) ?? null),
    };
  });

  yield* Effect.addFinalizer(() =>
    Effect.forEach([...fibers.keys()], (id) => stopInstance(id as ProviderInstanceId), {
      discard: true,
    }),
  );

  return DshAuth.of({
    start,
    cancel: Effect.fn("DshAuth.cancel")(function* (instanceId) {
      yield* stopInstance(instanceId);
      const stateRef = yield* refFor(instanceId);
      const cancelled = {
        instanceId,
        phase: "cancelled" as const,
        message: "Sign-in was cancelled.",
        expiresAt: null,
      };
      yield* SubscriptionRef.set(stateRef, cancelled);
      return cancelled;
    }),
    state: Effect.fn("DshAuth.state")(function* (instanceId) {
      return yield* SubscriptionRef.get(yield* refFor(instanceId));
    }),
    changes: (instanceId) =>
      Stream.unwrap(refFor(instanceId).pipe(Effect.map(SubscriptionRef.changes))),
    stopAll: Effect.forEach([...fibers.keys()], (id) => stopInstance(id as ProviderInstanceId), {
      discard: true,
    }),
  });
});

export const layer = Layer.effect(DshAuth, makeDshAuth());
