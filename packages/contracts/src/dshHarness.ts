import * as Schema from "effect/Schema";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInstallState, ProviderSetupError } from "./providerSetup.ts";

export const DshHarnessAuthMode = Schema.Literals(["account", "apiKey"]);
export type DshHarnessAuthMode = typeof DshHarnessAuthMode.Type;

export const DshHarnessImportResult = Schema.Literals([
  "imported",
  "skipped",
  "notFound",
  "unknownSource",
  "failed",
  "alreadyHandled",
]);
export type DshHarnessImportResult = typeof DshHarnessImportResult.Type;

export const DshHarnessLoginPhase = Schema.Literals([
  "idle",
  "starting",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
  "timedOut",
]);
export type DshHarnessLoginPhase = typeof DshHarnessLoginPhase.Type;

export const DshHarnessInstanceStatus = Schema.Struct({
  instanceId: ProviderInstanceId,
  authMode: Schema.NullOr(DshHarnessAuthMode),
  configured: Schema.Boolean,
  apiKeyMasked: Schema.NullOr(Schema.String),
  accountSignedIn: Schema.Boolean,
  modelVerified: Schema.Boolean,
  importResult: Schema.NullOr(DshHarnessImportResult),
});
export type DshHarnessInstanceStatus = typeof DshHarnessInstanceStatus.Type;

export const DshHarnessStatus = Schema.Struct({
  supported: Schema.Boolean,
  platform: Schema.String,
  arch: Schema.String,
  nodeVersion: TrimmedNonEmptyString,
  dshVersion: TrimmedNonEmptyString,
  installed: Schema.Boolean,
  installedNodeVersion: Schema.NullOr(TrimmedNonEmptyString),
  installedDshVersion: Schema.NullOr(TrimmedNonEmptyString),
  previousDshVersion: Schema.NullOr(TrimmedNonEmptyString),
  install: ProviderInstallState,
  instances: Schema.Array(DshHarnessInstanceStatus),
});
export type DshHarnessStatus = typeof DshHarnessStatus.Type;

export const DshHarnessInstanceInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type DshHarnessInstanceInput = typeof DshHarnessInstanceInput.Type;

export const DshHarnessBindInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  authMode: DshHarnessAuthMode,
});
export type DshHarnessBindInput = typeof DshHarnessBindInput.Type;

export const DshHarnessSetApiKeyInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  apiKey: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
});
export type DshHarnessSetApiKeyInput = typeof DshHarnessSetApiKeyInput.Type;

export const DshHarnessLoginState = Schema.Struct({
  instanceId: ProviderInstanceId,
  phase: DshHarnessLoginPhase,
  message: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(IsoDateTime),
});
export type DshHarnessLoginState = typeof DshHarnessLoginState.Type;

export const DshHarnessError = ProviderSetupError;
export type DshHarnessError = ProviderSetupError;
