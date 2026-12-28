// oxlint-disable effecttsgo/node-builtin-import -- 集成测试需要真实联接、隔离目录和官方 CLI 握手。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../../config.ts";
import { layer as dshAuthLayer } from "./dshAuth.ts";
import { DshHarness, layer as dshHarnessLayer } from "./DshHarness.ts";
import { layer as dshInstallationLayer } from "./dshInstallation.ts";
import { DSH_CLI_VERSION, DSH_NODE_VERSION } from "./dshManifest.ts";

const INSTANCE = ProviderInstanceId.make("dshWork");
const UNMANAGED = ProviderInstanceId.make("manualAcp");
const OTHER = ProviderInstanceId.make("dshOther");
const KEY_A = "sk-test-import-aaaa1111";
const KEY_B = "sk-test-manual-bbbb2222";
const KEY_C = "sk-test-developer-cccc3333";

const stubHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response("blocked", { status: 599 }))),
  ),
);

const hangingHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.never),
);

const credentialsYaml = (key: string) =>
  `version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${key}\n  OPENAI_API_KEY: sk-other\n`;

const officialPatch = "[]\n";

const makeLayer = (baseDir: string, homeDir: string, http = stubHttp) => {
  const installation = dshInstallationLayer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
  const auth = dshAuthLayer.pipe(Layer.provide(installation));
  return dshHarnessLayer.pipe(
    Layer.provide(installation),
    Layer.provide(auth),
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provide(http),
    Layer.provide(NodeServices.layer),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, homeDir)),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, "win32")),
    Layer.provideMerge(Layer.succeed(HostProcess.Architecture, "x64")),
  );
};

const writeDeveloperHome = (homeDir: string, key: string) => {
  const dshHome = NodePath.join(homeDir, ".dsh");
  NodeFS.mkdirSync(NodePath.join(dshHome, "profiles", "acp"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dshHome, ".credentials.yaml"), credentialsYaml(key));
  NodeFS.writeFileSync(NodePath.join(dshHome, "cordis.patch.yml"), officialPatch);
  NodeFS.writeFileSync(
    NodePath.join(dshHome, "profiles", "acp", "cordis.patch.yml"),
    officialPatch,
  );
};

const seedManagedInstall = (stateDir: string, version: string) => {
  const runtime = NodePath.join(stateDir, "tools", "dsh", "runtime", DSH_NODE_VERSION);
  const cli = NodePath.join(
    stateDir,
    "tools",
    "dsh",
    "cli",
    version,
    "node_modules",
    "@deepseek-ai",
    "dsh",
    "lib",
  );
  NodeFS.mkdirSync(runtime, { recursive: true });
  NodeFS.mkdirSync(cli, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(runtime, "node.exe"), "node");
  NodeFS.writeFileSync(NodePath.join(cli, "bin.js"), "cli");
};

const seedLoginInstall = (stateDir: string) => {
  seedManagedInstall(stateDir, DSH_CLI_VERSION);
  const runtime = NodePath.join(stateDir, "tools", "dsh", "runtime", DSH_NODE_VERSION);
  const cli = NodePath.join(
    stateDir,
    "tools",
    "dsh",
    "cli",
    DSH_CLI_VERSION,
    "node_modules",
    "@deepseek-ai",
    "dsh",
    "lib",
    "bin.js",
  );
  NodeFS.copyFileSync(process.execPath, NodePath.join(runtime, "node.exe"));
  NodeFS.writeFileSync(
    cli,
    [
      'const NodeFS = require("node:fs");',
      'const NodePath = require("node:path");',
      'NodeFS.writeFileSync(NodePath.join(process.cwd(), "login-env.json"), JSON.stringify({',
      "  dshHome: process.env.DSH_HOME ?? null,",
      "  telemetry: process.env.DSH_TELEMETRY_DISABLED ?? null,",
      "}));",
      'process.stdout.write("dsh web: http://127.0.0.1:9/login\\n");',
      "setInterval(() => {}, 60000);",
      "",
    ].join("\n"),
  );
};

const writeActive = (stateDir: string, dshVersion: string, previousDshVersion: string | null) => {
  const tools = NodePath.join(stateDir, "tools", "dsh");
  NodeFS.mkdirSync(tools, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(tools, "active.json"),
    `${JSON.stringify({ nodeVersion: DSH_NODE_VERSION, dshVersion, previousDshVersion })}\n`,
  );
};

const isolatedDirs = Effect.fn("DshHarness.test.isolatedDirs")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dsh-home-" });
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dsh-state-" });
  const realHome = yield* fs.realPath(homeDir);
  const realBase = yield* fs.realPath(baseDir);
  return { homeDir: realHome, baseDir: realBase, stateDir: path.join(realBase, "userdata") };
});

const instanceCredentials = (stateDir: string) =>
  NodePath.join(stateDir, "providers", "dsh", INSTANCE, "home", ".credentials.yaml");

const withDirs = <A, E>(
  body: (dirs: {
    readonly homeDir: string;
    readonly baseDir: string;
    readonly stateDir: string;
  }) => Effect.Effect<A, E, DshHarness>,
  http = stubHttp,
) =>
  Effect.gen(function* () {
    const dirs = yield* isolatedDirs();
    return yield* body(dirs).pipe(Effect.provide(makeLayer(dirs.baseDir, dirs.homeDir, http)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("DshHarness integration", () => {
  it.live("imports A, keeps B after developer becomes C, and does not reimport after clear", () =>
    withDirs((dirs) =>
      Effect.gen(function* () {
        writeDeveloperHome(dirs.homeDir, KEY_A);
        const harness = yield* DshHarness;
        yield* harness.bind(INSTANCE, "apiKey");
        const imported = yield* harness.prepareApiKey(INSTANCE);
        assert.equal(imported.importResult, "imported");
        yield* harness.setApiKey(INSTANCE, KEY_B);
        writeDeveloperHome(dirs.homeDir, KEY_C);
        yield* harness.prepareApiKey(INSTANCE);
        const stored = NodeFS.readFileSync(instanceCredentials(dirs.stateDir), "utf8");
        assert.equal(stored.includes(KEY_B), true);
        assert.equal(stored.includes(KEY_C), false);
        yield* harness.clearApiKey(INSTANCE);
      }).pipe(
        Effect.flatMap(() =>
          Effect.gen(function* () {
            const restarted = yield* DshHarness;
            yield* restarted.prepareApiKey(INSTANCE);
            const afterClear = NodeFS.readFileSync(instanceCredentials(dirs.stateDir), "utf8");
            assert.equal(afterClear.includes(KEY_C), false);
            assert.equal(afterClear.includes(KEY_B), false);
            const developer = NodeFS.readFileSync(
              NodePath.join(dirs.homeDir, ".dsh", ".credentials.yaml"),
              "utf8",
            );
            assert.equal(developer.includes(KEY_C), true);
          }).pipe(Effect.provide(makeLayer(dirs.baseDir, dirs.homeDir))),
        ),
      ),
    ),
  );

  it.live("does not import a developer key when the account mode is selected", () =>
    withDirs((dirs) =>
      Effect.gen(function* () {
        writeDeveloperHome(dirs.homeDir, KEY_A);
        const harness = yield* DshHarness;
        const bound = yield* harness.bind(INSTANCE, "account");
        assert.equal(bound.authMode, "account");
        assert.equal(bound.importResult, "skipped");
        assert.equal(NodeFS.existsSync(instanceCredentials(dirs.stateDir)), false);
        const developer = NodeFS.readFileSync(
          NodePath.join(dirs.homeDir, ".dsh", ".credentials.yaml"),
          "utf8",
        );
        assert.equal(developer.includes(KEY_A), true);
      }),
    ),
  );

  it.live("refuses key management for an unmanaged instance", () =>
    withDirs((dirs) =>
      Effect.gen(function* () {
        writeDeveloperHome(dirs.homeDir, KEY_A);
        const harness = yield* DshHarness;
        const failed = yield* harness.setApiKey(UNMANAGED, KEY_B).pipe(Effect.exit);
        assert.equal(Exit.isFailure(failed), true);
        assert.equal(
          NodeFS.existsSync(NodePath.join(dirs.stateDir, "providers", "dsh", UNMANAGED)),
          false,
        );
        const developer = NodeFS.readFileSync(
          NodePath.join(dirs.homeDir, ".dsh", ".credentials.yaml"),
          "utf8",
        );
        assert.equal(developer.includes(KEY_A), true);
      }),
    ),
  );

  it.live("does not write developer credentials when the instance home is a junction", () =>
    withDirs((dirs) =>
      Effect.gen(function* () {
        writeDeveloperHome(dirs.homeDir, KEY_A);
        const harness = yield* DshHarness;
        yield* harness.bind(INSTANCE, "apiKey");
        yield* harness.setApiKey(INSTANCE, KEY_B);
        const home = NodePath.join(dirs.stateDir, "providers", "dsh", INSTANCE, "home");
        NodeFS.rmSync(home, { recursive: true, force: true });
        NodeFS.symlinkSync(NodePath.join(dirs.homeDir, ".dsh"), home, "junction");
        const failed = yield* harness.setApiKey(INSTANCE, KEY_C).pipe(Effect.exit);
        assert.equal(Exit.isFailure(failed), true);
        const developer = NodeFS.readFileSync(
          NodePath.join(dirs.homeDir, ".dsh", ".credentials.yaml"),
          "utf8",
        );
        assert.equal(developer.includes(KEY_A), true);
        assert.equal(developer.includes(KEY_C), false);
      }),
    ),
  );

  it.live("does not route models when auth mode is empty or the model id is incomplete", () =>
    withDirs(() =>
      Effect.gen(function* () {
        const harness = yield* DshHarness;
        yield* harness.guardMutation({
          operation: "create",
          instanceId: INSTANCE,
          instance: {
            driver: ProviderDriverKind.make("acpRegistry"),
            config: { managedHarness: "dsh", source: "local", commandPath: "user-dsh" },
          },
        });
        const filtered = yield* harness.filterModels(INSTANCE, [
          { slug: '["deepseek-official","deepseek-v4-flash"]' },
        ]);
        assert.deepEqual(filtered.models, []);
        const emptyMode = yield* harness
          .assertModelAllowed(INSTANCE, '["deepseek-official","deepseek-v4-flash"]')
          .pipe(Effect.exit);
        assert.equal(Exit.isFailure(emptyMode), true);
        yield* harness.bind(INSTANCE, "apiKey");
        const incomplete = yield* harness
          .assertModelAllowed(INSTANCE, '["deepseek-official"]')
          .pipe(Effect.exit);
        const routeOnly = yield* harness
          .assertModelAllowed(INSTANCE, "deepseek-official")
          .pipe(Effect.exit);
        const wrongRoute = yield* harness
          .assertModelAllowed(INSTANCE, '["deepseek-account","deepseek-v4-flash"]')
          .pipe(Effect.exit);
        assert.equal(Exit.isFailure(incomplete), true);
        assert.equal(Exit.isFailure(routeOnly), true);
        assert.equal(Exit.isFailure(wrongRoute), true);
        yield* harness.assertModelAllowed(INSTANCE, '["deepseek-official","deepseek-v4-flash"]');
      }),
    ),
  );

  it.live("keeps ordinary ACP launch settings and rewrites only managed instances", () =>
    withDirs((dirs) =>
      Effect.gen(function* () {
        seedManagedInstall(dirs.stateDir, DSH_CLI_VERSION);
        writeActive(dirs.stateDir, DSH_CLI_VERSION, null);
        const harness = yield* DshHarness;
        const ordinary = yield* harness.rewriteCreate({
          instanceId: UNMANAGED,
          config: { source: "local", commandPath: "user-dsh", commandArgs: ["--profile", "acp"] },
          environment: [],
        });
        assert.deepEqual(ordinary.config, {
          source: "local",
          commandPath: "user-dsh",
          commandArgs: ["--profile", "acp"],
        });
        yield* harness.bind(INSTANCE, "apiKey");
        const managed = yield* harness.rewriteCreate({
          instanceId: INSTANCE,
          config: { source: "local", commandPath: "user-dsh", commandArgs: ["--profile", "acp"] },
          environment: [],
        });
        const config = managed.config as {
          commandPath: string;
          commandArgs: ReadonlyArray<string>;
          spawnCwd: string;
          managedHarness: string;
        };
        assert.equal(config.managedHarness, "dsh");
        assert.equal(config.commandPath.endsWith("node.exe"), true);
        assert.equal(config.commandArgs.includes("--profile"), true);
        assert.equal(
          config.spawnCwd,
          NodePath.join(dirs.stateDir, "providers", "dsh", INSTANCE, "work"),
        );
        assert.equal(config.commandPath.includes("user-dsh"), false);
        assert.equal(
          managed.environment.find((item) => item.name === "DSH_TELEMETRY_DISABLED")?.value,
          "1",
        );
      }),
    ),
  );

  it.live("refuses login for unmanaged instances, API-key mode, and linked homes", () =>
    withDirs((dirs) =>
      Effect.gen(function* () {
        writeDeveloperHome(dirs.homeDir, KEY_A);
        const harness = yield* DshHarness;
        const unmanaged = yield* harness.startLogin(UNMANAGED).pipe(Effect.exit);
        assert.equal(Exit.isFailure(unmanaged), true);
        yield* harness.bind(INSTANCE, "apiKey");
        const wrongMode = yield* harness.startLogin(INSTANCE).pipe(Effect.exit);
        assert.equal(Exit.isFailure(wrongMode), true);
        yield* harness.bind(INSTANCE, "account");
        const home = NodePath.join(dirs.stateDir, "providers", "dsh", INSTANCE, "home");
        NodeFS.rmSync(home, { recursive: true, force: true });
        NodeFS.symlinkSync(NodePath.join(dirs.homeDir, ".dsh"), home, "junction");
        const linked = yield* harness.startLogin(INSTANCE).pipe(Effect.exit);
        assert.equal(Exit.isFailure(linked), true);
        const developer = NodeFS.readFileSync(
          NodePath.join(dirs.homeDir, ".dsh", ".credentials.yaml"),
          "utf8",
        );
        assert.equal(developer.includes(KEY_A), true);
        assert.equal(NodeFS.existsSync(NodePath.join(dirs.homeDir, ".dsh", "login-wrote")), false);
      }),
    ),
  );

  it.live("does not read developer credentials through an external instance link", () =>
    withDirs((dirs) =>
      Effect.gen(function* () {
        writeDeveloperHome(dirs.homeDir, KEY_A);
        const harness = yield* DshHarness;
        yield* harness.bind(INSTANCE, "apiKey");
        yield* harness.setApiKey(INSTANCE, KEY_B);
        const home = NodePath.join(dirs.stateDir, "providers", "dsh", INSTANCE, "home");
        NodeFS.rmSync(home, { recursive: true, force: true });
        NodeFS.symlinkSync(NodePath.join(dirs.homeDir, ".dsh"), home, "junction");
        const status = yield* harness.status;
        const instance = status.instances.find((item) => item.instanceId === INSTANCE);
        assert.equal(instance?.apiKeyMasked ?? null, null);
        assert.equal(instance?.configured, false);
        const developer = NodeFS.readFileSync(
          NodePath.join(dirs.homeDir, ".dsh", ".credentials.yaml"),
          "utf8",
        );
        assert.equal(developer.includes(KEY_A), true);
      }),
    ),
  );

  it.live("stops only the switched, signed-out, or deleted instance login process", () =>
    withDirs((dirs) =>
      Effect.gen(function* () {
        seedLoginInstall(dirs.stateDir);
        writeActive(dirs.stateDir, DSH_CLI_VERSION, null);
        const harness = yield* DshHarness;
        yield* harness.bind(INSTANCE, "account");
        yield* harness.bind(OTHER, "account");
        const first = yield* harness.startLogin(INSTANCE);
        const second = yield* harness.startLogin(OTHER);
        assert.equal(first.phase, "waiting");
        assert.equal(second.phase, "waiting");
        const loginEnv = JSON.parse(
          NodeFS.readFileSync(
            NodePath.join(dirs.stateDir, "providers", "dsh", INSTANCE, "work", "login-env.json"),
            "utf8",
          ),
        ) as { dshHome: string | null; telemetry: string | null };
        assert.equal(loginEnv.telemetry, "1");
        assert.equal(
          loginEnv.dshHome,
          NodePath.join(dirs.stateDir, "providers", "dsh", INSTANCE, "home"),
        );
        assert.equal(loginEnv.dshHome?.includes(dirs.homeDir), false);
        yield* harness.bind(INSTANCE, "apiKey");
        assert.equal((yield* harness.auth.state(INSTANCE)).phase, "cancelled");
        assert.equal((yield* harness.auth.state(OTHER)).phase, "waiting");
        yield* harness.bind(INSTANCE, "account");
        yield* harness.startLogin(INSTANCE);
        yield* harness.signOut(INSTANCE);
        assert.equal((yield* harness.auth.state(INSTANCE)).phase, "cancelled");
        assert.equal((yield* harness.auth.state(OTHER)).phase, "waiting");
        yield* harness.removeInstanceData(OTHER);
        assert.equal((yield* harness.auth.state(OTHER)).phase, "cancelled");
        assert.equal((yield* harness.auth.state(INSTANCE)).phase, "cancelled");
      }),
    ),
  );

  it.live("cancels a hanging install and rolls back to the previous CLI directory", () =>
    withDirs(
      (dirs) =>
        Effect.gen(function* () {
          seedManagedInstall(dirs.stateDir, "0.2.0");
          seedManagedInstall(dirs.stateDir, DSH_CLI_VERSION);
          writeActive(dirs.stateDir, DSH_CLI_VERSION, "0.2.0");
          const harness = yield* DshHarness;
          const before = yield* harness.installation.resolve;
          assert.equal(before.dshVersion, DSH_CLI_VERSION);
          const started = yield* harness.installation.start;
          assert.equal(started.phase, "downloading");
          const cancelled = yield* harness.installation.cancel(started.operationId ?? "");
          assert.equal(cancelled.phase, "cancelled");
          const afterCancel = yield* harness.installation.resolve;
          assert.equal(afterCancel.dshVersion, DSH_CLI_VERSION);
          const rolled = yield* harness.installation.rollback;
          assert.equal(rolled.installedVersion, "0.2.0");
          const launch = yield* harness.installation.resolve;
          assert.equal(launch.dshVersion, "0.2.0");
          assert.equal(launch.cliEntry.includes(`${NodePath.sep}0.2.0${NodePath.sep}`), true);
          assert.equal(NodeFS.existsSync(launch.cliEntry), true);
        }),
      hangingHttp,
    ),
  );
});
