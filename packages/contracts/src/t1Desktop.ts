import { RelayClientInstallProgressStageSchema } from "./relayClient.ts";
import * as Schema from "effect/Schema";

const ShortText = Schema.String.check(Schema.isMaxLength(512));
const Token = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const T1_DESKTOP_PATH = "/api/t1/desktop";
export const T1_DESKTOP_HEADER = "x-t1-desktop-capability";
export const T1DesktopAction = Schema.Union([
  Schema.Struct({ action: Schema.Literal("preview") }),
  Schema.Struct({ action: Schema.Literal("chooseDirectory") }),
  Schema.Struct({ action: Schema.Literals(["nextPreview", "discardPreview"]), token: Token }),
  Schema.Struct({ action: Schema.Literal("chooseWorkspace"), token: Token, projectId: ShortText }),
  Schema.Struct({
    action: Schema.Literal("import"),
    token: Token,
    ids: Schema.Array(ShortText).check(Schema.isMaxLength(2_000)),
    keepPreview: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literals(["connectStatus", "connectUnlink", "connectPrepare"]),
  }),
  Schema.Struct({
    action: Schema.Literal("connectCancel"),
    requestId: ShortText,
  }),
  Schema.Struct({
    action: Schema.Literal("connectRequest"),
    email: ShortText,
    requireDeviceApproval: Schema.Boolean,
  }),
]);
export type T1DesktopAction = typeof T1DesktopAction.Type;
export const T1DesktopBackendAction = Schema.Union([
  T1DesktopAction,
  Schema.Struct({
    action: Schema.Literal("previewDirectory"),
    directory: Schema.String.check(Schema.isMaxLength(4_096)),
  }),
  Schema.Struct({
    action: Schema.Literal("mapWorkspace"),
    token: Token,
    projectId: ShortText,
    directory: Schema.String.check(Schema.isMaxLength(4_096)),
  }),
]);

export const T1DesktopResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("workspaceMapped"),
    projectId: ShortText,
    workspaceRoot: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literals([
      "empty",
      "missing",
      "unsafe",
      "unsupported",
      "unreadable",
      "expired",
      "unavailable",
      "failed",
    ]),
  }),
  Schema.Struct({
    kind: Schema.Literal("preview"),
    token: Token,
    hasMore: Schema.Boolean,
    locationBound: Schema.Boolean,
    threads: Schema.Array(
      Schema.Struct({
        id: ShortText,
        projectTitle: Schema.String,
        projectId: ShortText,
        workspaceRoot: Schema.String,
        workspaceAvailable: Schema.Boolean,
        title: Schema.String,
        archived: Schema.Boolean,
      }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("imported"),
    imported: Schema.Number,
    failed: Schema.Number,
    missingAttachments: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("connect"),
    enabled: Schema.Boolean,
    allowed: Schema.Boolean,
    hostname: Schema.String,
    linked: Schema.Boolean,
    reachable: Schema.Boolean,
    requireDeviceApproval: Schema.Boolean,
    component: Schema.Union([
      Schema.Literals(["missing", "ready", "error"]),
      RelayClientInstallProgressStageSchema,
    ]),
    event: Schema.NullOr(Schema.Literals(["unlinked", "cancelled", "stale", "failed"])),
    revoked: Schema.Boolean,
    approvalLocked: Schema.Boolean,
    request: Schema.NullOr(
      Schema.Struct({
        id: ShortText,
        status: Schema.String,
        code: Schema.String,
        maskedEmail: Schema.String,
        expiresAt: Schema.String,
      }),
    ),
  }),
]);
export type T1DesktopResult = typeof T1DesktopResult.Type;
