import {
  T1_DESKTOP_HEADER,
  T1_DESKTOP_PATH,
  T1DesktopAction,
  T1DesktopBackendAction,
  T1DesktopResult,
} from "@t3tools/contracts/t1Desktop";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ElectronProtocol from "../../electron/ElectronProtocol.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { T1_DESKTOP_LOCAL_CHANNEL } from "../channels.ts";

const decodeResult = Schema.decodeUnknownEffect(T1DesktopResult);

export const t1DesktopLocal = DesktopIpc.makeIpcMethod({
  channel: T1_DESKTOP_LOCAL_CHANNEL,
  payload: T1DesktopAction,
  result: T1DesktopResult,
  handler: Effect.fnUntraced(function* (action, event) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const frame = event?.senderFrame;
    const origin = ElectronProtocol.getDesktopOrigin(environment.isDevelopment);
    if (
      environment.platform !== "win32" ||
      environment.processArch !== "x64" ||
      typeof frame !== "object" ||
      frame === null ||
      !("url" in frame) ||
      typeof frame.url !== "string" ||
      !frame.url.startsWith(origin + "/")
    ) {
      return { kind: "unavailable" } as const;
    }
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const backend = yield* pool.primary;
    if (!(yield* backend.waitForReady(Duration.seconds(10))))
      return { kind: "unavailable" } as const;
    const config = yield* backend.currentConfig;
    if (Option.isNone(config)) return { kind: "unavailable" } as const;
    const capability = config.value.bootstrap.t1DesktopCapability;
    const url = new URL(T1_DESKTOP_PATH, config.value.httpBaseUrl);
    if (!capability || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
      return { kind: "unavailable" } as const;
    }
    let input: typeof T1DesktopBackendAction.Type = action;
    if (action.action === "chooseDirectory" || action.action === "chooseWorkspace") {
      const path = yield* Path.Path;
      const dialogs = yield* ElectronDialog.ElectronDialog;
      const windows = yield* ElectronWindow.ElectronWindow;
      const folder = yield* dialogs.pickFolder({
        owner: yield* windows.main,
        defaultPath: Option.some(
          action.action === "chooseDirectory"
            ? path.join(environment.homeDirectory, ".t3", "userdata")
            : environment.homeDirectory,
        ),
      });
      if (Option.isNone(folder)) return { kind: "empty" } as const;
      input =
        action.action === "chooseDirectory"
          ? { action: "previewDirectory", directory: folder.value }
          : {
              action: "mapWorkspace",
              token: action.token,
              projectId: action.projectId,
              directory: folder.value,
            };
    }
    return yield* HttpClientRequest.post(url.href).pipe(
      HttpClientRequest.setHeader(T1_DESKTOP_HEADER, capability),
      HttpClientRequest.bodyJson(input),
      Effect.flatMap(HttpClient.execute),
      Effect.flatMap((response) =>
        response.status === 200 ? response.json : Effect.succeed({ kind: "unavailable" }),
      ),
      Effect.flatMap(decodeResult),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", cache: "no-store" }),
      Effect.orElseSucceed(() => ({ kind: "unavailable" }) as const),
    );
  }),
});
