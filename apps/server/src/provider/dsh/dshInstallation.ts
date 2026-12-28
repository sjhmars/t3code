// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest.
import * as NodeCrypto from "node:crypto";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../../config.ts";
import {
  DSH_CLI_INTEGRITY,
  DSH_CLI_PACKAGE,
  DSH_CLI_VERSION,
  DSH_NODE_VERSION,
  resolveDshNodeAsset,
} from "./dshManifest.ts";
import { sanitizeDshEnvironment } from "./dshEnvironment.ts";
import { dshCliDir, dshRuntimeDir, dshToolsRoot } from "./dshPaths.ts";
import { runDshAcpHandshake } from "./dshHandshake.ts";

const DRIVER = ProviderDriverKind.make("acpRegistry");
const ActiveRecordSchema = Schema.Struct({
  nodeVersion: Schema.String,
  dshVersion: Schema.String,
  previousDshVersion: Schema.NullOr(Schema.String),
});
const decodeActiveRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(ActiveRecordSchema));
const encodeActiveRecord = Schema.encodeEffect(Schema.fromJsonString(ActiveRecordSchema));
export class DshInstallationError extends Schema.TaggedError<DshInstallationError>()(
  "DshInstallationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}

const fail = (operation: string, detail: string, cause?: unknown) =>
  new DshInstallationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });

export interface DshManagedLaunch {
  readonly nodePath: string;
  readonly cliEntry: string;
  readonly nodeVersion: string;
  readonly dshVersion: string;
}

interface ActiveRecord {
  readonly nodeVersion: string;
  readonly dshVersion: string;
  readonly previousDshVersion: string | null;
}

export class DshInstallation extends Context.Service<
  DshInstallation,
  {
    readonly state: Effect.Effect<ProviderInstallState>;
    readonly changes: Stream.Stream<ProviderInstallState>;
    readonly start: Effect.Effect<
      ProviderInstallState,
      DshInstallationError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly cancel: (
      operationId: string,
    ) => Effect.Effect<
      ProviderInstallState,
      DshInstallationError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly rollback: Effect.Effect<
      ProviderInstallState,
      DshInstallationError | PlatformError.PlatformError | Schema.SchemaError
    >;
    readonly resolve: Effect.Effect<
      DshManagedLaunch,
      DshInstallationError | PlatformError.PlatformError
    >;
    readonly previousDshVersion: Effect.Effect<string | null, PlatformError.PlatformError>;
  }
>()("t3/provider/dsh/dshInstallation") {}

const idleState = (installed: DshManagedLaunch | null): ProviderInstallState => ({
  driver: DRIVER,
  operationId: null,
  phase: installed === null ? "idle" : "succeeded",
  downloadedBytes: 0,
  totalBytes: null,
  version: DSH_CLI_VERSION,
  installedVersion: installed?.dshVersion ?? null,
  source: installed === null ? null : "managed",
  canRemove: false,
  message: null,
});

const sha512Integrity = (bytes: Uint8Array) =>
  `sha512-${NodeCrypto.createHash("sha512").update(bytes).digest("base64")}`;

const makeDshInstallation = Effect.fn("makeDshInstallation")(function* (options: {
  readonly stateDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const hostEnv = yield* HostProcess.Environment;
  const scope = yield* Scope.Scope;
  const toolsRoot = dshToolsRoot(path, options.stateDir);
  const activePath = path.join(toolsRoot, "active.json");
  const startLock = yield* Semaphore.make(1);
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  let activeStaging: string | undefined;

  const readActive = Effect.fn("DshInstallation.readActive")(function* () {
    if (!(yield* fs.exists(activePath))) return null;
    const text = yield* fs.readFileString(activePath);
    return yield* decodeActiveRecord(text).pipe(
      Effect.mapError((cause) =>
        fail("read-active", "The DeepSeek Harness install record is damaged.", cause),
      ),
    );
  });

  const launchFrom = (record: ActiveRecord): DshManagedLaunch => ({
    nodePath: path.join(
      dshRuntimeDir(path, options.stateDir, record.nodeVersion),
      platform === "win32" ? "node.exe" : "node",
    ),
    cliEntry: path.join(
      dshCliDir(path, options.stateDir, record.dshVersion),
      "node_modules",
      "@deepseek-ai",
      "dsh",
      "lib",
      "bin.js",
    ),
    nodeVersion: record.nodeVersion,
    dshVersion: record.dshVersion,
  });

  const resolveInstalled = Effect.fn("DshInstallation.resolveInstalled")(function* () {
    const record = yield* readActive();
    if (record === null) return null;
    const launch = launchFrom(record);
    if (!(yield* fs.exists(launch.nodePath)) || !(yield* fs.exists(launch.cliEntry))) return null;
    return launch;
  });

  const current = yield* resolveInstalled().pipe(Effect.orElseSucceed(() => null));
  const stateRef = yield* SubscriptionRef.make(idleState(current));
  const setState = (state: ProviderInstallState) => SubscriptionRef.set(stateRef, state);

  const download = Effect.fn("DshInstallation.download")(function* (
    url: string,
    dest: string,
    expectedSha: string,
    onBytes: (bytes: number) => Effect.Effect<void>,
  ) {
    const response = yield* http
      .execute(HttpClientRequest.get(url))
      .pipe(
        Effect.mapError((cause) =>
          fail("download", "Could not download the managed Node.js runtime.", cause),
        ),
      );
    if (response.status < 200 || response.status >= 300) {
      return yield* fail("download", `Node.js download failed with HTTP ${response.status}.`);
    }
    const hash = NodeCrypto.createHash("sha256");
    let downloadedBytes = 0;
    yield* response.stream.pipe(
      Stream.tap((chunk) =>
        Effect.sync(() => {
          downloadedBytes += chunk.byteLength;
          hash.update(chunk);
        }).pipe(Effect.andThen(onBytes(downloadedBytes))),
      ),
      Stream.run(fs.sink(dest)),
      Effect.mapError((cause) => fail("download", "Could not read the Node.js download.", cause)),
    );
    if (hash.digest("hex") !== expectedSha) {
      return yield* fail("verify", "The downloaded Node.js archive failed checksum verification.");
    }
  });

  const run = Effect.fn("DshInstallation.run")(function* (
    command: string,
    args: ReadonlyArray<string>,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) {
    const child = yield* spawner.spawn(
      ChildProcess.make(command, [...args], { cwd, env, extendEnv: false, shell: false }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return { stdout, stderr, exitCode };
  }, Effect.scoped);

  const handshake = Effect.fn("DshInstallation.handshake")(function* (
    nodePath: string,
    cliEntry: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ) {
    yield* runDshAcpHandshake({ nodePath, cliEntry, cwd, env }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError((detail) => fail("handshake", String(detail))),
    );
  });

  const writeActive = Effect.fn("DshInstallation.writeActive")(function* (record: ActiveRecord) {
    const tmpActive = `${activePath}.tmp`;
    yield* fs.writeFileString(tmpActive, `${yield* encodeActiveRecord(record)}\n`);
    yield* fs.rename(tmpActive, activePath);
  });

  const installOnce = Effect.fn("DshInstallation.installOnce")(function* (operationId: string) {
    const asset = resolveDshNodeAsset(platform, arch);
    if (platform !== "win32" || asset === null) {
      return yield* fail("install", "Managed DeepSeek Harness is available on Windows only.");
    }
    yield* fs.makeDirectory(toolsRoot, { recursive: true });
    const staging = yield* fs.makeTempDirectory({ directory: toolsRoot, prefix: "staging-" });
    activeStaging = staging;
    const archivePath = path.join(staging, asset.fileName);
    yield* setState({
      ...(yield* SubscriptionRef.get(stateRef)),
      operationId,
      phase: "downloading",
      downloadedBytes: 0,
      totalBytes: asset.archiveBytes,
      message: null,
    });
    yield* download(asset.url, archivePath, asset.sha256, (bytes) =>
      SubscriptionRef.update(stateRef, (state) => ({ ...state, downloadedBytes: bytes })),
    );
    yield* setState({ ...(yield* SubscriptionRef.get(stateRef)), phase: "extracting" });
    const extractDir = path.join(staging, "node");
    yield* fs.makeDirectory(extractDir, { recursive: true });
    const extracted = yield* run("tar", ["-xf", archivePath, "-C", extractDir], staging, {
      PATH: hostEnv.PATH,
      SystemRoot: hostEnv.SystemRoot,
    });
    if (extracted.exitCode !== 0) {
      return yield* fail("extract", "Could not extract the managed Node.js runtime.");
    }
    const entries = yield* fs.readDirectory(extractDir);
    const nested = entries.find((name) => name.startsWith("node-v"));
    const runtimeSource = nested === undefined ? extractDir : path.join(extractDir, nested);
    const stagedRuntime = path.join(staging, "runtime");
    yield* fs.rename(runtimeSource, stagedRuntime);

    yield* setState({ ...(yield* SubscriptionRef.get(stateRef)), phase: "verifying" });
    const nodePath = path.join(stagedRuntime, "node.exe");
    const npmCli = path.join(stagedRuntime, "node_modules", "npm", "bin", "npm-cli.js");
    const cliStaging = path.join(staging, "cli");
    yield* fs.makeDirectory(cliStaging, { recursive: true });
    const cacheDir = path.join(toolsRoot, "npm-cache");
    const userconfig = path.join(staging, "npmrc");
    yield* fs.writeFileString(userconfig, "fund=false\naudit=false\nignore-scripts=true\n");
    const npmEnv = {
      PATH: stagedRuntime,
      SystemRoot: hostEnv.SystemRoot,
      npm_config_cache: cacheDir,
      npm_config_userconfig: userconfig,
      npm_config_ignore_scripts: "true",
    };
    const packed = yield* run(
      nodePath,
      [npmCli, "pack", `${DSH_CLI_PACKAGE}@${DSH_CLI_VERSION}`, "--ignore-scripts"],
      cliStaging,
      npmEnv,
    );
    if (packed.exitCode !== 0) {
      return yield* fail("install", "Could not download the official DeepSeek Harness CLI.");
    }
    const tarballName = packed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.endsWith(".tgz"));
    if (tarballName === undefined) {
      return yield* fail("verify", "The DeepSeek Harness package tarball was not produced.");
    }
    const tarballPath = path.join(cliStaging, tarballName);
    const tarball = yield* fs.readFile(tarballPath);
    if (sha512Integrity(tarball) !== DSH_CLI_INTEGRITY) {
      return yield* fail("verify", "The DeepSeek Harness CLI failed integrity verification.");
    }
    const installed = yield* run(
      nodePath,
      [npmCli, "install", "--prefix", cliStaging, "--omit=dev", "--ignore-scripts", tarballPath],
      cliStaging,
      npmEnv,
    );
    if (installed.exitCode !== 0) {
      return yield* fail("install", "Could not install the official DeepSeek Harness CLI.");
    }
    const cliEntry = path.join(cliStaging, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    if (!(yield* fs.exists(cliEntry))) {
      return yield* fail(
        "verify",
        "The installed DeepSeek Harness CLI is missing its entry point.",
      );
    }
    const verifyHome = path.join(staging, "verify-home");
    const verifyAgents = path.join(staging, "verify-agents");
    yield* fs.makeDirectory(verifyHome, { recursive: true });
    yield* fs.makeDirectory(verifyAgents, { recursive: true });
    const verifyEnv = sanitizeDshEnvironment(
      { PATH: stagedRuntime, SystemRoot: hostEnv.SystemRoot },
      { dshHome: verifyHome, agentsHome: verifyAgents },
    );
    const version = yield* run(nodePath, [cliEntry, "--version"], cliStaging, verifyEnv);
    const versionText = `${version.stdout}\n${version.stderr}`.trim();
    if (version.exitCode !== 0 || !versionText.split(/\s+/).includes(DSH_CLI_VERSION)) {
      return yield* fail(
        "verify",
        "The installed DeepSeek Harness CLI did not report the expected version.",
      );
    }
    yield* handshake(nodePath, cliEntry, cliStaging, verifyEnv);

    const runtimeTarget = dshRuntimeDir(path, options.stateDir, DSH_NODE_VERSION);
    const cliTarget = dshCliDir(path, options.stateDir, DSH_CLI_VERSION);
    yield* fs.makeDirectory(path.dirname(runtimeTarget), { recursive: true });
    yield* fs.makeDirectory(path.dirname(cliTarget), { recursive: true });
    const runtimeNext = `${runtimeTarget}.next`;
    const cliNext = `${cliTarget}.next`;
    if (yield* fs.exists(runtimeNext)) yield* fs.remove(runtimeNext, { recursive: true });
    if (yield* fs.exists(cliNext)) yield* fs.remove(cliNext, { recursive: true });
    yield* fs.rename(stagedRuntime, runtimeNext);
    yield* fs.rename(cliStaging, cliNext);
    const previous = yield* readActive().pipe(Effect.orElseSucceed(() => null));
    const swapIn = Effect.fn("DshInstallation.swapIn")(function* (target: string, next: string) {
      const backup = `${target}.previous`;
      const hadTarget = yield* fs.exists(target);
      if (hadTarget) {
        if (yield* fs.exists(backup)) yield* fs.remove(backup, { recursive: true });
        const parked = yield* fs.rename(target, backup).pipe(Effect.exit);
        if (parked._tag === "Failure") {
          return yield* fail("activate", "Could not replace the managed DeepSeek Harness files.");
        }
      }
      const moved = yield* fs.rename(next, target).pipe(Effect.exit);
      if (moved._tag === "Failure") {
        if (hadTarget && (yield* fs.exists(backup))) {
          if (yield* fs.exists(target)) yield* fs.remove(target, { recursive: true });
          yield* fs.rename(backup, target);
        }
        return yield* fail("activate", "Could not replace the managed DeepSeek Harness files.");
      }
    });
    const restore = Effect.fn("DshInstallation.restore")(function* (target: string) {
      const backup = `${target}.previous`;
      if (!(yield* fs.exists(backup))) return;
      if (yield* fs.exists(target)) yield* fs.remove(target, { recursive: true });
      yield* fs.rename(backup, target);
    });
    const activated = yield* swapIn(runtimeTarget, runtimeNext).pipe(
      Effect.andThen(swapIn(cliTarget, cliNext)),
      Effect.exit,
    );
    if (activated._tag === "Failure") {
      yield* restore(runtimeTarget);
      yield* restore(cliTarget);
      return yield* fail("activate", "Could not replace the managed DeepSeek Harness files.");
    }
    const next: ActiveRecord = {
      nodeVersion: DSH_NODE_VERSION,
      dshVersion: DSH_CLI_VERSION,
      previousDshVersion:
        previous === null
          ? null
          : previous.dshVersion === DSH_CLI_VERSION
            ? previous.previousDshVersion
            : previous.dshVersion,
    };
    yield* writeActive(next);
    yield* fs.remove(staging, { recursive: true }).pipe(Effect.ignore);
    if (activeStaging === staging) activeStaging = undefined;
    const launch = launchFrom(next);
    yield* setState(idleState(launch));
    return launch;
  });

  const cleanupStaging = Effect.gen(function* () {
    if (activeStaging === undefined) return;
    const staging = activeStaging;
    activeStaging = undefined;
    yield* fs.remove(staging, { recursive: true }).pipe(Effect.ignore);
  });

  const start = startLock.withPermit(
    Effect.gen(function* () {
      if (running !== undefined) return yield* SubscriptionRef.get(stateRef);
      const existing = yield* resolveInstalled().pipe(Effect.orElseSucceed(() => null));
      const asset = resolveDshNodeAsset(platform, arch);
      const operationId = `dsh-${yield* Clock.currentTimeMillis}`;
      yield* setState({
        ...idleState(existing),
        operationId,
        phase: "downloading",
        totalBytes: asset?.archiveBytes ?? null,
        message: null,
      });
      const fiber = yield* installOnce(operationId).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const installed = yield* resolveInstalled().pipe(Effect.orElseSucceed(() => null));
            yield* setState({
              ...idleState(installed),
              operationId,
              phase: "failed",
              message: "detail" in error ? error.detail : "DeepSeek Harness installation failed.",
            });
          }),
        ),
        Effect.asVoid,
        Effect.ignoreCause,
        Effect.ensuring(
          cleanupStaging.pipe(
            Effect.andThen(
              Effect.sync(() => {
                running = undefined;
              }),
            ),
          ),
        ),
        Effect.forkIn(scope),
      );
      running = { operationId, fiber };
      return yield* SubscriptionRef.get(stateRef);
    }),
  );

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (running !== undefined) yield* Fiber.interrupt(running.fiber);
      if (activeStaging !== undefined) {
        yield* fs.remove(activeStaging, { recursive: true }).pipe(Effect.ignore);
        activeStaging = undefined;
      }
    }),
  );

  return DshInstallation.of({
    state: SubscriptionRef.get(stateRef),
    changes: SubscriptionRef.changes(stateRef),
    start,
    cancel: Effect.fn("DshInstallation.cancel")(function* (operationId) {
      return yield* startLock.withPermit(
        Effect.gen(function* () {
          if (running?.operationId !== operationId) return yield* SubscriptionRef.get(stateRef);
          yield* Fiber.interrupt(running.fiber);
          running = undefined;
          yield* cleanupStaging;
          const installed = yield* resolveInstalled().pipe(Effect.orElseSucceed(() => null));
          const cancelled = { ...idleState(installed), operationId, phase: "cancelled" as const };
          yield* setState(cancelled);
          return cancelled;
        }),
      );
    }),
    rollback: Effect.gen(function* () {
      const record = yield* readActive();
      if (record === null || record.previousDshVersion === null) {
        return yield* fail("rollback", "No previous DeepSeek Harness version is available.");
      }
      if (record.previousDshVersion === record.dshVersion) {
        return yield* fail("rollback", "No previous DeepSeek Harness version is available.");
      }
      const previousCli = dshCliDir(path, options.stateDir, record.previousDshVersion);
      const previousRuntime = `${dshRuntimeDir(path, options.stateDir, record.nodeVersion)}.previous`;
      if (!(yield* fs.exists(previousCli))) {
        return yield* fail("rollback", "The previous DeepSeek Harness files are missing.");
      }
      if (yield* fs.exists(previousRuntime)) {
        const runtimeTarget = dshRuntimeDir(path, options.stateDir, record.nodeVersion);
        if (yield* fs.exists(runtimeTarget)) yield* fs.remove(runtimeTarget, { recursive: true });
        yield* fs.rename(previousRuntime, runtimeTarget);
      }
      const next: ActiveRecord = {
        nodeVersion: record.nodeVersion,
        dshVersion: record.previousDshVersion,
        previousDshVersion: record.dshVersion,
      };
      yield* writeActive(next);
      const launch = launchFrom(next);
      yield* setState(idleState(launch));
      return idleState(launch);
    }),
    resolve: resolveInstalled().pipe(
      Effect.filterOrFail(
        (launch): launch is DshManagedLaunch => launch !== null,
        () => fail("resolve", "DeepSeek Harness is not installed yet."),
      ),
    ),
    previousDshVersion: readActive().pipe(
      Effect.map((record) => record?.previousDshVersion ?? null),
      Effect.orElseSucceed(() => null),
    ),
  });
});

export const layer = Layer.effect(
  DshInstallation,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* makeDshInstallation({ stateDir: config.stateDir });
  }),
);
