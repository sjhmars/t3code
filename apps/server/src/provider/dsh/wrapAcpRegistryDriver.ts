import type { ServerProvider } from "@t3tools/contracts/server";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { AcpRegistryDriver } from "@t3tools/provider-acp-registry/server/driver";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { DshHarness } from "./DshHarness.ts";
import { sanitizeDshEnvironment } from "./dshEnvironment.ts";

const DRIVER = ProviderDriverKind.make("acpRegistry");

const restampSnapshot =
  (harness: DshHarness["Service"], instanceId: ServerProvider["instanceId"]) =>
  (snapshot: ServerProvider) =>
    harness.filterModels(instanceId, snapshot.models).pipe(
      Effect.map(({ models, message }) => ({
        ...snapshot,
        models: models as ServerProvider["models"],
        ...(message === null ? {} : { message }),
      })),
    );

const protocolError = (detail: string, cause?: unknown) =>
  new ProviderAdapterProtocolError({
    driver: DRIVER,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

export const wrapAcpRegistryDriver = (harness: DshHarness["Service"]): AnyProviderDriver<unknown> =>
  ({
    ...AcpRegistryDriver,
    create: Effect.fn("DshAcpRegistryDriver.create")(function* (input) {
      const managed = yield* harness.isManaged(input.instanceId).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER,
              instanceId: input.instanceId,
              detail: "Could not read DeepSeek Harness ownership.",
              cause,
            }),
        ),
      );
      if (!managed) return yield* AcpRegistryDriver.create(input);
      const rewritten = yield* harness
        .rewriteCreate({
          instanceId: input.instanceId,
          config: input.config,
          environment: input.environment,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProviderDriverError({
                driver: DRIVER,
                instanceId: input.instanceId,
                detail:
                  "detail" in cause
                    ? String(cause.detail)
                    : "DeepSeek Harness could not prepare this instance.",
                cause,
              }),
          ),
        );
      const hostEnvironment = yield* HostProcess.Environment;
      const homes = {
        dshHome: String(
          rewritten.environment.find((item) => item.name === "DSH_HOME")?.value ?? "",
        ),
        agentsHome: String(
          rewritten.environment.find((item) => item.name === "DSH_AGENTS_HOME")?.value ?? "",
        ),
      };
      const created = yield* AcpRegistryDriver.create({
        ...input,
        config: rewritten.config as typeof input.config,
        environment: rewritten.environment as typeof input.environment,
      }).pipe(
        Effect.provideService(
          HostProcess.Environment,
          sanitizeDshEnvironment(hostEnvironment, homes),
        ),
      );
      const restamp = restampSnapshot(harness, input.instanceId);
      const adapter = created.orchestrationAdapter;
      const guardModel = (model: string) =>
        harness
          .assertModelAllowed(input.instanceId, model)
          .pipe(
            Effect.mapError((cause) =>
              protocolError(
                "detail" in cause ? String(cause.detail) : "This model route is not allowed.",
                cause,
              ),
            ),
          );
      return {
        ...created,
        snapshot: {
          ...created.snapshot,
          getSnapshot: created.snapshot.getSnapshot.pipe(Effect.flatMap(restamp)),
          refresh: created.snapshot.refresh.pipe(Effect.flatMap(restamp)),
          streamChanges: created.snapshot.streamChanges.pipe(Stream.mapEffect(restamp)),
        },
        orchestrationAdapter: {
          ...adapter,
          openSession: (sessionInput) =>
            guardModel(sessionInput.modelSelection.model).pipe(
              Effect.flatMap(() => adapter.openSession(sessionInput)),
              Effect.map((session) => ({
                ...session,
                startTurn: (turnInput) =>
                  guardModel(turnInput.modelSelection.model).pipe(
                    Effect.andThen(session.startTurn(turnInput)),
                  ),
                events: session.events.pipe(
                  Stream.tap((event) => {
                    if (event.type !== "provider_turn.updated") return Effect.void;
                    if (event.providerTurn.status !== "completed") return Effect.void;
                    const model = event.providerTurn.model ?? sessionInput.modelSelection.model;
                    return harness.markModelVerified(input.instanceId, model).pipe(Effect.ignore);
                  }),
                ),
              })),
            ),
        },
      };
    }),
  }) as AnyProviderDriver<unknown>;
