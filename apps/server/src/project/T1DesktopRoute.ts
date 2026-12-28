// oxlint-disable-next-line effecttsgo/node-builtin-import -- The IPC credential requires Node's constant-time equality.
import * as NodeCrypto from "node:crypto";
import {
  T1_DESKTOP_HEADER,
  T1_DESKTOP_PATH,
  T1DesktopBackendAction,
} from "@t3tools/contracts/t1Desktop";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { ServerConfig } from "../config.ts";
import { makeDesktopConnect } from "../cloud/T1DesktopConnect.ts";
import { makeT3Import } from "./T1ImportService.ts";
import { T3SourceError } from "./T3SessionSource.ts";

const isT1DesktopRequest = (expected: string | undefined, supplied: string | undefined) =>
  expected !== undefined &&
  supplied !== undefined &&
  /^[a-f0-9]{64}$/.test(expected) &&
  /^[a-f0-9]{64}$/.test(supplied) &&
  NodeCrypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"));

const headers = { "cache-control": "no-store" };

export const t1DesktopRoute = Layer.unwrap(
  Effect.gen(function* () {
    const imports = yield* makeT3Import;
    const desktopConnect = makeDesktopConnect();
    const connectOperations = yield* Semaphore.make(1);
    const serialize = yield* Semaphore.make(1);
    return HttpRouter.add(
      "POST",
      T1_DESKTOP_PATH,
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!isT1DesktopRequest(config.t1DesktopCapability, request.headers[T1_DESKTOP_HEADER])) {
          return HttpServerResponse.empty({ status: 404, headers });
        }
        const bytes = Number(request.headers["content-length"]);
        if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 1_100_000) {
          return HttpServerResponse.empty({ status: 400, headers });
        }
        const input = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(T1DesktopBackendAction)),
        );
        const operation = Effect.gen(function* () {
          switch (input.action) {
            case "preview":
              return yield* imports.preview(undefined);
            case "previewDirectory":
              return yield* imports.preview(input.directory);
            case "import":
              return yield* imports.commit(input.token, input.ids, input.keepPreview);
            case "nextPreview":
              return yield* imports.next(input.token);
            case "discardPreview":
              return yield* imports.closePreview(input.token);
            case "mapWorkspace":
              return yield* imports.mapWorkspace(input.token, input.projectId, input.directory);
            case "chooseWorkspace":
            case "chooseDirectory":
              return { kind: "unavailable" };
            default:
              return yield* desktopConnect(input);
          }
        });
        const result = yield* (
          input.action === "connectStatus"
            ? operation
            : (input.action.startsWith("connect") ? connectOperations : serialize).withPermits(1)(
                operation,
              )
        ).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterrupts(cause)) return Effect.interrupt;
            const error = Cause.squash(cause);
            return Effect.succeed({ kind: error instanceof T3SourceError ? error.code : "failed" });
          }),
        );
        return yield* HttpServerResponse.json(result, { headers });
      }).pipe(
        Effect.catchCause(() => Effect.succeed(HttpServerResponse.empty({ status: 400, headers }))),
        Effect.withTracerEnabled(false),
      ),
    );
  }),
);
