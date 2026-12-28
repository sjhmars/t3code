import type {
  DshHarnessAuthMode,
  DshHarnessImportResult,
  DshHarnessInstanceStatus,
  DshHarnessLoginState,
  DshHarnessStatus,
} from "@t3tools/contracts/dshHarness";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderInstanceMutation,
} from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../../config.ts";
import { DshAuth } from "./dshAuth.ts";
import {
  clearInstanceAccountGrant,
  inspectDeveloperCredentials,
  instanceHasAccountGrant,
  maskDshSecret,
  readInstanceApiKey,
  writeInstanceApiKey,
} from "./dshCredentials.ts";
import { dshInstanceEnvironmentVariables } from "./dshEnvironment.ts";
import { DshInstallation } from "./dshInstallation.ts";
import { DSH_CLI_VERSION, DSH_NODE_VERSION } from "./dshManifest.ts";
import { dshRouteForAuthMode, parseDshModelRoute } from "./dshModels.ts";
import {
  dshInitRecordPath,
  dshInstanceAgents,
  dshInstanceHome,
  dshInstanceRoot,
  dshInstanceWork,
  dshProvidersRoot,
  dshRegistryPath,
  isPathInside,
  isSafeDshInstanceId,
  isSamePath,
} from "./dshPaths.ts";

const ACP_DRIVER = ProviderDriverKind.make("acpRegistry");

interface RegistryRecord {
  readonly instances: Record<
    string,
    {
      readonly authMode: DshHarnessAuthMode | null;
      readonly modelVerified: boolean;
      readonly verifiedModel: string | null;
    }
  >;
}

interface InitRecord {
  readonly handled: boolean;
  readonly result: DshHarnessImportResult | null;
}

export class DshHarness extends Context.Service<
  DshHarness,
  {
    readonly status: Effect.Effect<
      DshHarnessStatus,
      PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly isManaged: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<boolean, PlatformError.PlatformError | Schema.SchemaError>;
    readonly bind: (
      instanceId: ProviderInstanceId,
      authMode: DshHarnessAuthMode,
    ) => Effect.Effect<
      DshHarnessInstanceStatus,
      ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly prepareApiKey: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<
      DshHarnessInstanceStatus,
      ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly setApiKey: (
      instanceId: ProviderInstanceId,
      apiKey: string,
    ) => Effect.Effect<
      DshHarnessInstanceStatus,
      ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly clearApiKey: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<
      DshHarnessInstanceStatus,
      ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly signOut: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<
      DshHarnessInstanceStatus,
      ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly startLogin: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<
      DshHarnessLoginState & { readonly openUrl: string | null },
      ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly cancelLogin: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<
      DshHarnessLoginState,
      ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly markModelVerified: (
      instanceId: ProviderInstanceId,
      model: string,
    ) => Effect.Effect<void, PlatformError.PlatformError | Schema.SchemaError>;
    readonly resetModelVerified: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<void, PlatformError.PlatformError | Schema.SchemaError>;
    readonly assertModelAllowed: (
      instanceId: ProviderInstanceId,
      model: string,
    ) => Effect.Effect<void, ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError>;
    readonly rewriteCreate: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly config: unknown;
      readonly environment: ReadonlyArray<{
        readonly name: string;
        readonly value: string;
        readonly sensitive: boolean;
      }>;
    }) => Effect.Effect<
      {
        readonly config: unknown;
        readonly environment: ReadonlyArray<{
          readonly name: string;
          readonly value: string;
          readonly sensitive: boolean;
        }>;
      },
      ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly filterModels: (
      instanceId: ProviderInstanceId,
      models: ReadonlyArray<{ readonly slug: string }>,
    ) => Effect.Effect<
      {
        readonly models: ReadonlyArray<{ readonly slug: string }>;
        readonly message: string | null;
      },
      PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly guardMutation: (
      mutation: ProviderInstanceMutation,
    ) => Effect.Effect<
      ProviderInstanceMutation,
      ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly removeInstanceData: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<void, ProviderSetupError | PlatformError.PlatformError | Schema.SchemaError>;
    readonly installation: DshInstallation["Service"];
    readonly auth: DshAuth["Service"];
  }
>()("t3/provider/dsh/DshHarness") {}

const setupError = (instanceId: ProviderInstanceId, operation: string, detail: string) =>
  new ProviderSetupError({ instanceId, operation, detail });

const makeDshHarness = Effect.fn("makeDshHarness")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const installation = yield* DshInstallation;
  const auth = yield* DshAuth;
  const homeDir = yield* HostProcess.HomeDirectory;
  const hostEnv = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const lock = yield* Semaphore.make(1);
  const registryFile = dshRegistryPath(path, config.stateDir);
  const initFile = dshInitRecordPath(path, config.stateDir);

  const RegistrySchema = Schema.Struct({
    instances: Schema.Record(
      Schema.String,
      Schema.Struct({
        authMode: Schema.NullOr(Schema.Literals(["account", "apiKey"])),
        modelVerified: Schema.Boolean,
        verifiedModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  });
  const InitSchema = Schema.Struct({
    handled: Schema.Boolean,
    result: Schema.NullOr(
      Schema.Literals([
        "imported",
        "skipped",
        "notFound",
        "unknownSource",
        "failed",
        "alreadyHandled",
      ]),
    ),
  });
  const decodeRegistry = Schema.decodeUnknownEffect(Schema.fromJsonString(RegistrySchema));
  const decodeInit = Schema.decodeUnknownEffect(Schema.fromJsonString(InitSchema));
  const encodeUnknown = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

  const readRegistry = Effect.fn("DshHarness.readRegistry")(function* () {
    if (!(yield* fs.exists(registryFile))) return { instances: {} } as RegistryRecord;
    const decoded = yield* decodeRegistry(yield* fs.readFileString(registryFile));
    const instances: RegistryRecord["instances"] = {};
    for (const [id, record] of Object.entries(decoded.instances)) {
      instances[id] = {
        authMode: record.authMode,
        modelVerified: record.modelVerified,
        verifiedModel: record.verifiedModel ?? null,
      };
    }
    return { instances };
  });
  const readInit = Effect.fn("DshHarness.readInit")(function* () {
    if (!(yield* fs.exists(initFile))) return { handled: false, result: null } as InitRecord;
    return yield* decodeInit(yield* fs.readFileString(initFile));
  });
  const writeJson = Effect.fn("DshHarness.writeJson")(function* (file: string, value: unknown) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    yield* fs.writeFileString(tmp, `${yield* encodeUnknown(value)}\n`);
    yield* fs.rename(tmp, file);
  });
  const writeSecret = Effect.fn("DshHarness.writeSecret")(function* (file: string, text: string) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    yield* fs.writeFileString(tmp, text);
    yield* fs.rename(tmp, file);
  });

  const assertContainedDir = Effect.fn("DshHarness.assertContainedDir")(function* (
    instanceId: ProviderInstanceId,
    dir: string,
    parentReal: string,
    detail: string,
  ) {
    if (!(yield* fs.exists(dir))) return;
    const realDir = yield* fs.realPath(dir);
    if (!isPathInside(path, parentReal, realDir) || !isSamePath(path, realDir, dir)) {
      return yield* setupError(instanceId, "bind", detail);
    }
  });

  const ensureContainedDir = Effect.fn("DshHarness.ensureContainedDir")(function* (
    instanceId: ProviderInstanceId,
    dir: string,
    parentReal: string,
    detail: string,
  ) {
    yield* assertContainedDir(instanceId, dir, parentReal, detail);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* assertContainedDir(instanceId, dir, parentReal, detail);
  });

  const ensureInstanceDirs = Effect.fn("DshHarness.ensureInstanceDirs")(function* (
    instanceId: ProviderInstanceId,
  ) {
    if (!isSafeDshInstanceId(instanceId)) {
      return yield* setupError(instanceId, "bind", "The instance ID is not a safe directory name.");
    }
    const root = dshInstanceRoot(path, config.stateDir, instanceId);
    const providers = dshProvidersRoot(path, config.stateDir);
    if (!isPathInside(path, providers, root)) {
      return yield* setupError(instanceId, "bind", "The instance directory is outside T3 data.");
    }
    if (yield* fs.exists(config.stateDir)) {
      const realState = yield* fs.realPath(config.stateDir);
      if (yield* fs.exists(providers)) {
        const realProviders = yield* fs.realPath(providers);
        if (
          !isPathInside(path, realState, realProviders) ||
          !isSamePath(path, realProviders, providers)
        ) {
          return yield* setupError(
            instanceId,
            "bind",
            "The instance directory resolves outside T3 data.",
          );
        }
      }
    }
    yield* fs.makeDirectory(providers, { recursive: true });
    const realProviders = yield* fs.realPath(providers);
    yield* ensureContainedDir(
      instanceId,
      root,
      realProviders,
      "The instance directory resolves outside T3 data.",
    );
    const realRoot = yield* fs.realPath(root);
    for (const child of [
      dshInstanceHome(path, config.stateDir, instanceId),
      dshInstanceAgents(path, config.stateDir, instanceId),
      dshInstanceWork(path, config.stateDir, instanceId),
    ]) {
      yield* ensureContainedDir(
        instanceId,
        child,
        realRoot,
        "The instance directory resolves outside T3 data.",
      );
    }
    const credentials = path.join(
      dshInstanceHome(path, config.stateDir, instanceId),
      ".credentials.yaml",
    );
    if (yield* fs.exists(credentials)) {
      const realCredentials = yield* fs.realPath(credentials);
      const realHome = yield* fs.realPath(dshInstanceHome(path, config.stateDir, instanceId));
      if (!isPathInside(path, realHome, realCredentials)) {
        return yield* setupError(
          instanceId,
          "bind",
          "The instance credential file resolves outside T3 data.",
        );
      }
    }
  });

  const credentialsPath = (instanceId: ProviderInstanceId) =>
    path.join(dshInstanceHome(path, config.stateDir, instanceId), ".credentials.yaml");

  const readText = (file: string) =>
    fs
      .exists(file)
      .pipe(Effect.flatMap((exists) => (exists ? fs.readFileString(file) : Effect.succeed(null))));

  const readInstanceCredentials = Effect.fn("DshHarness.readInstanceCredentials")(function* (
    instanceId: ProviderInstanceId,
  ) {
    if (!isSafeDshInstanceId(instanceId)) return null;
    const root = dshInstanceRoot(path, config.stateDir, instanceId);
    const home = dshInstanceHome(path, config.stateDir, instanceId);
    const credentials = credentialsPath(instanceId);
    if (
      !(yield* fs.exists(root)) ||
      !(yield* fs.exists(home)) ||
      !(yield* fs.exists(credentials))
    ) {
      return null;
    }
    const realRoot = yield* fs.realPath(root);
    const realHome = yield* fs.realPath(home);
    const realCredentials = yield* fs.realPath(credentials);
    if (
      !isPathInside(path, realRoot, realHome) ||
      !isSamePath(path, realHome, home) ||
      !isPathInside(path, realHome, realCredentials)
    ) {
      return null;
    }
    return yield* fs.readFileString(credentials);
  });

  const requireManaged = Effect.fn("DshHarness.requireManaged")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
  ) {
    const registry = yield* readRegistry();
    if (registry.instances[instanceId] === undefined) {
      return yield* setupError(
        instanceId,
        operation,
        "This provider is not a managed DeepSeek Harness instance.",
      );
    }
    return registry;
  });

  const instanceStatus = Effect.fn("DshHarness.instanceStatus")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const registry = yield* readRegistry();
    const record = registry.instances[instanceId];
    const text = yield* readInstanceCredentials(instanceId);
    const key = readInstanceApiKey(text);
    const init = yield* readInit();
    return {
      instanceId,
      authMode: record?.authMode ?? null,
      configured: record?.authMode === "account" ? instanceHasAccountGrant(text) : key !== null,
      apiKeyMasked: key === null ? null : maskDshSecret(key),
      accountSignedIn: instanceHasAccountGrant(text),
      modelVerified: record?.modelVerified === true,
      importResult: init.result,
    } satisfies DshHarnessInstanceStatus;
  });

  const status = Effect.gen(function* () {
    const install = yield* installation.state;
    const launch = yield* installation.resolve.pipe(Effect.orElseSucceed(() => null));
    const registry = yield* readRegistry();
    const instances = yield* Effect.forEach(Object.keys(registry.instances), (id) =>
      instanceStatus(id as ProviderInstanceId),
    );
    return {
      supported: platform === "win32",
      platform,
      arch,
      nodeVersion: DSH_NODE_VERSION,
      dshVersion: DSH_CLI_VERSION,
      installed: launch !== null,
      installedNodeVersion: launch?.nodeVersion ?? null,
      installedDshVersion: launch?.dshVersion ?? null,
      previousDshVersion: yield* installation.previousDshVersion,
      install,
      instances,
    } satisfies DshHarnessStatus;
  });

  const resetVerified = (record: RegistryRecord["instances"][string]) => ({
    ...record,
    modelVerified: false,
    verifiedModel: null,
  });

  const bind = Effect.fn("DshHarness.bind")(function* (
    instanceId: ProviderInstanceId,
    authMode: DshHarnessAuthMode,
  ) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        yield* ensureInstanceDirs(instanceId);
        const registry = yield* readRegistry();
        const previous = registry.instances[instanceId];
        if (previous?.authMode !== undefined && previous.authMode !== authMode) {
          yield* auth.cancel(instanceId);
        }
        registry.instances[instanceId] = {
          authMode,
          modelVerified: previous?.authMode === authMode ? previous.modelVerified : false,
          verifiedModel: previous?.authMode === authMode ? previous.verifiedModel : null,
        };
        yield* writeJson(registryFile, registry);
        if (authMode === "account") {
          const init = yield* readInit();
          if (!init.handled) {
            yield* writeJson(initFile, { handled: true, result: "skipped" } satisfies InitRecord);
          }
        }
        return yield* instanceStatus(instanceId);
      }),
    );
  });

  const readDeveloperPatches = Effect.fn("DshHarness.readDeveloperPatches")(function* () {
    const dshHome = path.join(homeDir, ".dsh");
    const patches: Array<string | null> = [yield* readText(path.join(dshHome, "cordis.patch.yml"))];
    const profiles = path.join(dshHome, "profiles");
    if (!(yield* fs.exists(profiles))) return patches;
    const names = yield* fs.readDirectory(profiles);
    const profilePatches = yield* Effect.forEach(names, (name) =>
      readText(path.join(profiles, name, "cordis.patch.yml")),
    );
    return [...patches, ...profilePatches];
  });

  const prepareApiKey = Effect.fn("DshHarness.prepareApiKey")(function* (
    instanceId: ProviderInstanceId,
  ) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        yield* requireManaged(instanceId, "prepare-api-key");
        yield* ensureInstanceDirs(instanceId);
        const existing = readInstanceApiKey(yield* readInstanceCredentials(instanceId));
        const init = yield* readInit();
        if (existing !== null) {
          if (!init.handled)
            yield* writeJson(initFile, { handled: true, result: "alreadyHandled" });
          return yield* instanceStatus(instanceId);
        }
        if (init.handled) return yield* instanceStatus(instanceId);
        const inspection = inspectDeveloperCredentials({
          credentialsText: yield* readText(path.join(homeDir, ".dsh", ".credentials.yaml")),
          profilePatches: yield* readDeveloperPatches(),
        });
        let result: DshHarnessImportResult = "failed";
        if (inspection.kind === "ready") {
          const current = yield* readInstanceCredentials(instanceId);
          const written = yield* Effect.sync(() => {
            try {
              return writeInstanceApiKey(current, inspection.candidate.key);
            } catch {
              return null;
            }
          });
          if (written === null) result = "failed";
          else {
            yield* writeSecret(credentialsPath(instanceId), written);
            result = "imported";
          }
        } else if (inspection.kind === "notFound") result = "notFound";
        else if (inspection.kind === "unknownSource") result = "unknownSource";
        yield* writeJson(initFile, { handled: true, result } satisfies InitRecord);
        const registry = yield* readRegistry();
        registry.instances[instanceId] = {
          authMode: "apiKey",
          modelVerified: false,
          verifiedModel: null,
        };
        yield* writeJson(registryFile, registry);
        return yield* instanceStatus(instanceId);
      }),
    );
  });

  const setApiKey = Effect.fn("DshHarness.setApiKey")(function* (
    instanceId: ProviderInstanceId,
    apiKey: string,
  ) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        yield* requireManaged(instanceId, "set-api-key");
        yield* ensureInstanceDirs(instanceId);
        yield* auth.cancel(instanceId);
        const next = writeInstanceApiKey(yield* readInstanceCredentials(instanceId), apiKey);
        yield* writeSecret(credentialsPath(instanceId), next);
        const registry = yield* readRegistry();
        registry.instances[instanceId] = {
          authMode: "apiKey",
          modelVerified: false,
          verifiedModel: null,
        };
        yield* writeJson(registryFile, registry);
        const init = yield* readInit();
        if (!init.handled) {
          yield* writeJson(initFile, { handled: true, result: "alreadyHandled" });
        }
        return yield* instanceStatus(instanceId);
      }),
    );
  });

  const clearApiKey = Effect.fn("DshHarness.clearApiKey")(function* (
    instanceId: ProviderInstanceId,
  ) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        yield* requireManaged(instanceId, "clear-api-key");
        yield* ensureInstanceDirs(instanceId);
        const current = yield* readInstanceCredentials(instanceId);
        if (current !== null) {
          yield* writeSecret(credentialsPath(instanceId), writeInstanceApiKey(current, null));
        }
        const registry = yield* readRegistry();
        if (registry.instances[instanceId] !== undefined) {
          registry.instances[instanceId] = resetVerified(registry.instances[instanceId]!);
          yield* writeJson(registryFile, registry);
        }
        const init = yield* readInit();
        if (!init.handled) {
          yield* writeJson(initFile, { handled: true, result: "alreadyHandled" });
        }
        return yield* instanceStatus(instanceId);
      }),
    );
  });

  const signOut = Effect.fn("DshHarness.signOut")(function* (instanceId: ProviderInstanceId) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        yield* requireManaged(instanceId, "sign-out");
        yield* ensureInstanceDirs(instanceId);
        yield* auth.cancel(instanceId);
        const current = yield* readInstanceCredentials(instanceId);
        const cleared = clearInstanceAccountGrant(current);
        if (cleared !== null) yield* writeSecret(credentialsPath(instanceId), cleared);
        const registry = yield* readRegistry();
        if (registry.instances[instanceId] !== undefined) {
          registry.instances[instanceId] = resetVerified(registry.instances[instanceId]!);
          yield* writeJson(registryFile, registry);
        }
        return yield* instanceStatus(instanceId);
      }),
    );
  });

  const startLogin = Effect.fn("DshHarness.startLogin")(function* (instanceId: ProviderInstanceId) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const registry = yield* requireManaged(instanceId, "login");
        if (registry.instances[instanceId]?.authMode !== "account") {
          return yield* setupError(
            instanceId,
            "login",
            "Choose DeepSeek account before signing in.",
          );
        }
        yield* ensureInstanceDirs(instanceId);
        return yield* auth.start(instanceId);
      }),
    );
  });

  const cancelLogin = Effect.fn("DshHarness.cancelLogin")(function* (
    instanceId: ProviderInstanceId,
  ) {
    yield* requireManaged(instanceId, "login-cancel");
    return yield* auth.cancel(instanceId);
  });

  return DshHarness.of({
    status,
    isManaged: Effect.fn("DshHarness.isManaged")(function* (instanceId) {
      const registry = yield* readRegistry();
      return registry.instances[instanceId] !== undefined;
    }),
    bind,
    prepareApiKey,
    setApiKey,
    clearApiKey,
    signOut,
    startLogin,
    cancelLogin,
    markModelVerified: Effect.fn("DshHarness.markModelVerified")(function* (instanceId, model) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const registry = yield* readRegistry();
          const record = registry.instances[instanceId];
          if (record === undefined) return;
          registry.instances[instanceId] = { ...record, modelVerified: true, verifiedModel: model };
          yield* writeJson(registryFile, registry);
        }),
      );
    }),
    resetModelVerified: Effect.fn("DshHarness.resetModelVerified")(function* (instanceId) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const registry = yield* readRegistry();
          const record = registry.instances[instanceId];
          if (record === undefined) return;
          registry.instances[instanceId] = resetVerified(record);
          yield* writeJson(registryFile, registry);
        }),
      );
    }),
    assertModelAllowed: Effect.fn("DshHarness.assertModelAllowed")(function* (instanceId, model) {
      const registry = yield* readRegistry();
      const record = registry.instances[instanceId];
      if (record === undefined) return;
      if (record.authMode === null) {
        return yield* setupError(
          instanceId,
          "model",
          "Choose DeepSeek account or API key before selecting a model.",
        );
      }
      const route = parseDshModelRoute(model);
      if (route === null || route !== dshRouteForAuthMode(record.authMode)) {
        return yield* setupError(
          instanceId,
          "model",
          "This DeepSeek Harness instance cannot use that model route.",
        );
      }
      if (record.verifiedModel !== null && record.verifiedModel !== model) {
        const next = yield* readRegistry();
        if (next.instances[instanceId] !== undefined) {
          next.instances[instanceId] = resetVerified(next.instances[instanceId]!);
          yield* writeJson(registryFile, next);
        }
      }
    }),
    rewriteCreate: Effect.fn("DshHarness.rewriteCreate")(function* (input) {
      const managed = yield* readRegistry().pipe(
        Effect.map((registry) => registry.instances[input.instanceId] !== undefined),
      );
      if (!managed) return input;
      const launch = yield* installation.resolve.pipe(
        Effect.mapError((error) =>
          setupError(
            input.instanceId,
            "launch",
            "detail" in error ? error.detail : "DeepSeek Harness is not installed yet.",
          ),
        ),
      );
      yield* ensureInstanceDirs(input.instanceId);
      const homes = {
        dshHome: dshInstanceHome(path, config.stateDir, input.instanceId),
        agentsHome: dshInstanceAgents(path, config.stateDir, input.instanceId),
      };
      return {
        config: {
          ...((input.config ?? {}) as Record<string, unknown>),
          source: "local",
          commandPath: launch.nodePath,
          commandArgs: [launch.cliEntry, "--profile", "acp"],
          spawnCwd: dshInstanceWork(path, config.stateDir, input.instanceId),
          managedHarness: "dsh",
        },
        environment: [...dshInstanceEnvironmentVariables(homes, hostEnv)],
      };
    }),
    filterModels: Effect.fn("DshHarness.filterModels")(function* (instanceId, models) {
      const registry = yield* readRegistry();
      const record = registry.instances[instanceId];
      if (record === undefined) return { models, message: null };
      const mode = record.authMode;
      if (mode === null) {
        return {
          models: [],
          message: "Choose DeepSeek account or API key before selecting a model.",
        };
      }
      const route = dshRouteForAuthMode(mode);
      const filtered = models.filter((model) => parseDshModelRoute(model.slug) === route);
      if (filtered.length === 0 && models.length > 0) {
        return {
          models: [],
          message:
            mode === "account"
              ? "No DeepSeek account models are available. Sign in again; T3 will not switch to an API key."
              : "No DeepSeek API models are available. Check the API key; T3 will not switch to account login.",
        };
      }
      return { models: filtered, message: null };
    }),
    guardMutation: Effect.fn("DshHarness.guardMutation")(function* (mutation) {
      const registry = yield* readRegistry();
      const managed = registry.instances[mutation.instanceId] !== undefined;
      if (mutation.operation === "remove") {
        if (!managed) return mutation;
        return mutation;
      }
      const configValue = mutation.instance.config as Record<string, unknown> | undefined;
      const claimsManaged = configValue?.managedHarness === "dsh";
      if (!managed && !claimsManaged) return mutation;
      if (!isSafeDshInstanceId(mutation.instanceId)) {
        return yield* setupError(
          mutation.instanceId,
          "guard",
          "The instance ID is not a safe directory name.",
        );
      }
      if (!managed && claimsManaged) {
        if (mutation.operation !== "create") {
          return yield* setupError(
            mutation.instanceId,
            "guard",
            "A managed DeepSeek Harness instance must be created before it can be claimed.",
          );
        }
        yield* ensureInstanceDirs(mutation.instanceId);
        registry.instances[mutation.instanceId] = {
          authMode: null,
          modelVerified: false,
          verifiedModel: null,
        };
        yield* writeJson(registryFile, registry);
      }
      if (mutation.instance.driver !== ACP_DRIVER) {
        return yield* setupError(
          mutation.instanceId,
          "guard",
          "A managed DeepSeek Harness instance must keep the ACP registry driver.",
        );
      }
      const nextConfig = {
        ...configValue,
        source: "local",
        managedHarness: "dsh",
        commandPath: "",
        commandArgs: [],
      };
      return {
        ...mutation,
        instance: {
          ...mutation.instance,
          driver: ACP_DRIVER,
          config: nextConfig,
          environment: [],
        } satisfies ProviderInstanceConfig,
      };
    }),
    removeInstanceData: Effect.fn("DshHarness.removeInstanceData")(function* (instanceId) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const registry = yield* readRegistry();
          if (registry.instances[instanceId] === undefined) return;
          yield* auth.cancel(instanceId);
          if (!isSafeDshInstanceId(instanceId)) {
            return yield* setupError(
              instanceId,
              "remove",
              "The instance ID is not a safe directory name.",
            );
          }
          const providers = dshProvidersRoot(path, config.stateDir);
          const root = dshInstanceRoot(path, config.stateDir, instanceId);
          if (!isPathInside(path, providers, root) || isSamePath(path, providers, root)) {
            return yield* setupError(
              instanceId,
              "remove",
              "Refusing to delete outside the managed root.",
            );
          }
          if (yield* fs.exists(root)) {
            const realRoot = yield* fs.realPath(root);
            const realProviders = yield* fs.realPath(providers);
            if (!isPathInside(path, realProviders, realRoot) || !isSamePath(path, realRoot, root)) {
              return yield* setupError(
                instanceId,
                "remove",
                "The instance directory is a link or escapes T3 data.",
              );
            }
            yield* fs.remove(root, { recursive: true });
          }
          delete registry.instances[instanceId];
          yield* writeJson(registryFile, registry);
        }),
      );
    }),
    installation,
    auth,
  });
});

export const layer = Layer.effect(DshHarness, makeDshHarness());

export const layerTest = Layer.succeed(
  DshHarness,
  DshHarness.of({
    status: Effect.die("DshHarness.layerTest has no status"),
    isManaged: Effect.fn("DshHarness.isManaged")(() => Effect.succeed(false)),
    bind: Effect.fn("DshHarness.bind")((instanceId) =>
      Effect.fail(
        setupError(instanceId, "bind", "DeepSeek Harness is not available in this test."),
      ),
    ),
    prepareApiKey: Effect.fn("DshHarness.prepareApiKey")((instanceId) =>
      Effect.fail(
        setupError(
          instanceId,
          "prepare-api-key",
          "DeepSeek Harness is not available in this test.",
        ),
      ),
    ),
    setApiKey: Effect.fn("DshHarness.setApiKey")((instanceId) =>
      Effect.fail(
        setupError(instanceId, "set-api-key", "DeepSeek Harness is not available in this test."),
      ),
    ),
    clearApiKey: Effect.fn("DshHarness.clearApiKey")((instanceId) =>
      Effect.fail(
        setupError(instanceId, "clear-api-key", "DeepSeek Harness is not available in this test."),
      ),
    ),
    signOut: Effect.fn("DshHarness.signOut")((instanceId) =>
      Effect.fail(
        setupError(instanceId, "sign-out", "DeepSeek Harness is not available in this test."),
      ),
    ),
    startLogin: Effect.fn("DshHarness.startLogin")((instanceId) =>
      Effect.fail(
        setupError(instanceId, "login", "DeepSeek Harness is not available in this test."),
      ),
    ),
    cancelLogin: Effect.fn("DshHarness.cancelLogin")((instanceId) =>
      Effect.fail(
        setupError(instanceId, "login-cancel", "DeepSeek Harness is not available in this test."),
      ),
    ),
    markModelVerified: Effect.fn("DshHarness.markModelVerified")(() => Effect.void),
    resetModelVerified: Effect.fn("DshHarness.resetModelVerified")(() => Effect.void),
    assertModelAllowed: Effect.fn("DshHarness.assertModelAllowed")(() => Effect.void),
    rewriteCreate: Effect.fn("DshHarness.rewriteCreate")((input) => Effect.succeed(input)),
    filterModels: Effect.fn("DshHarness.filterModels")((_instanceId, models) =>
      Effect.succeed({ models, message: null }),
    ),
    guardMutation: Effect.fn("DshHarness.guardMutation")((mutation) => Effect.succeed(mutation)),
    removeInstanceData: Effect.fn("DshHarness.removeInstanceData")(() => Effect.void),
    installation: undefined as never,
    auth: undefined as never,
  }),
);
