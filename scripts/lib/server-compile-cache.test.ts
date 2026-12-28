// oxlint-disable effecttsgo/node-builtin-import -- builds temp bundle layouts and spawns node to exercise the real compile cache
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";
import { cacheKey, resolveBundledServerEntry, seedPreparedCache } from "./server-compile-cache.ts";

it.each([
  { platform: "linux", hostArch: "x64", arch: 3, reason: "unexecutable target linux/arm64" },
  { platform: "darwin", hostArch: "arm64", arch: 3, reason: "untrusted bundle", untrusted: true },
])(
  "skips cache generation for $reason",
  async ({ platform, hostArch, arch, reason, untrusted }) => {
    const { spawnSync } = await import("node:child_process");
    const hook = NodeURL.fileURLToPath(
      new URL("../prepare-server-compile-cache.cjs", import.meta.url),
    );
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
       Object.defineProperty(process, "arch", { value: ${JSON.stringify(hostArch)} });
       require(${JSON.stringify(hook)})({ electronPlatformName: ${JSON.stringify(platform)}, arch: ${arch} }).catch(error => { console.error(error); process.exitCode = 1; });`,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, T3CODE_DESKTOP_UNTRUSTED_BUNDLE: untrusted ? "true" : "" },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Skipping ${reason}`);
  },
);

// macOS runs on an ARM64 host to exercise the Rosetta build-host check.
it.each([
  {
    platform: "darwin",
    hostArch: "arm64",
    arch: 1,
    resources: "Fixture.app/Contents/Resources",
    executable: "Fixture.app/Contents/MacOS/Fixture",
  },
  { platform: "linux", hostArch: "x64", arch: 1, resources: "resources", executable: "fixture" },
])("prepares $platform/$hostArch cache", async ({ platform, hostArch, arch, ...layout }) => {
  const { spawnSync } = await import("node:child_process");
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hook-cache-")),
  );
  try {
    const resources = NodePath.join(root, layout.resources);
    const archive = NodePath.join(resources, "app.asar");
    const dist = NodePath.join(archive, "apps/server/dist");
    const helper = NodePath.join(archive, "apps/desktop/dist-electron/serverCompileCache.cjs");
    NodeFS.mkdirSync(dist, { recursive: true });
    NodeFS.mkdirSync(NodePath.dirname(helper), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dist, "binCli-fixture.mjs"), "export const answer = 42;");
    NodeFS.writeFileSync(NodePath.join(dist, "server-fixture.mjs"), "export const answer = 43;");
    NodeFS.writeFileSync(
      helper,
      `module.exports = require(${JSON.stringify(NodeURL.fileURLToPath(new URL("./server-compile-cache.ts", import.meta.url)))});`,
    );
    const hook = NodeURL.fileURLToPath(
      new URL("../prepare-server-compile-cache.cjs", import.meta.url),
    );
    // Node stands in for the packaged engine.
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
      const childProcess = require("node:child_process");
      const spawn = childProcess.spawnSync;
      childProcess.spawnSync = (executable, args, options) => {
        require("node:assert/strict").equal(executable, ${JSON.stringify(NodePath.join(root, layout.executable))});
        return spawn(process.execPath, args, options);
      };
      Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
      Object.defineProperty(process, "arch", { value: ${JSON.stringify(hostArch)} });
      require(${JSON.stringify(hook)})({
        appOutDir: ${JSON.stringify(root)}, electronPlatformName: ${JSON.stringify(platform)}, arch: ${arch},
        packager: { appInfo: { productFilename: "Fixture" }, executableName: "fixture" }
      }).catch(error => { console.error(error); process.exitCode = 1; });
    `,
      ],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(resources, "server-compile-cache/manifest.json"), "utf8"),
    );
    expect(
      manifest.entries.sort((a: { module: string }, b: { module: string }) =>
        a.module.localeCompare(b.module),
      ),
    ).toEqual([
      {
        module: "app.asar/apps/server/dist/binCli-fixture.mjs",
        file: expect.stringMatching(/^[a-f0-9]{8}$/),
      },
      {
        module: "app.asar/apps/server/dist/server-fixture.mjs",
        file: expect.stringMatching(/^[a-f0-9]{8}$/),
      },
    ]);
    expect(
      NodeFS.statSync(NodePath.join(resources, "server-compile-cache", manifest.entries[0].file))
        .size,
    ).toBeGreaterThan(0);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("seeds relocated cache entries without allowing writes into shipped resources", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-prepared-test-")),
  );
  try {
    const prepared = NodePath.join(root, "resources", "server-compile-cache");
    const active = NodePath.join(root, "user", "different-uid-tag");
    NodeFS.mkdirSync(prepared, { recursive: true });
    NodeFS.mkdirSync(active, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(prepared, "12345678"), "prepared bytes");
    const manifest = {
      format: 1,
      runtime: "matching",
      entries: [{ module: "app.asar/apps/server/dist/chunk.mjs", file: "12345678" }],
    };
    NodeFS.writeFileSync(NodePath.join(prepared, "manifest.json"), JSON.stringify(manifest));
    expect(seedPreparedCache(prepared, active, "wrong-engine")).toBe(false);
    expect(seedPreparedCache(prepared, active, "matching")).toBe(true);
    const key = cacheKey(active, NodePath.join(root, "resources", manifest.entries[0]!.module));
    expect(NodeFS.readFileSync(NodePath.join(active, key), "utf8")).toBe("prepared bytes");
    // Node persists by replacing the directory entry, never by overwriting the linked inode.
    NodeFS.rmSync(NodePath.join(active, key));
    NodeFS.writeFileSync(NodePath.join(active, key), "runtime replacement");
    expect(NodeFS.readFileSync(NodePath.join(prepared, "12345678"), "utf8")).toBe("prepared bytes");
    expect(seedPreparedCache(prepared, active, "matching")).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(active, key), "utf8")).toBe("runtime replacement");
    const missing = { module: "app.asar/apps/server/dist/missing.mjs", file: "87654321" };
    for (const entries of [
      [...manifest.entries, missing],
      [missing, ...manifest.entries],
    ]) {
      NodeFS.writeFileSync(
        NodePath.join(prepared, "manifest.json"),
        JSON.stringify({ ...manifest, entries }),
      );
      expect(seedPreparedCache(prepared, active, "matching")).toBe(false);
    }
    NodeFS.writeFileSync(NodePath.join(prepared, "manifest.json"), "corrupt");
    expect(seedPreparedCache(prepared, active, "matching")).toBe(false);
    expect(seedPreparedCache(NodePath.join(root, "missing"), active, "matching")).toBe(false);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it.each(["app"])(
  "generates %s.asar cache with the consumer engine and falls back after damage",
  async (archive) => {
    const { spawnSync } = await import("node:child_process");
    const helper = new URL("./server-compile-cache.ts", import.meta.url).href;
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cache-engine-")),
    );
    const run = (code: string) => {
      const env = {
        ...process.env,
        NODE_DEBUG_NATIVE: "COMPILE_CACHE",
        NODE_COMPILE_CACHE: undefined,
        NODE_DISABLE_COMPILE_CACHE: undefined,
      };
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
        env,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stderr;
    };
    try {
      const producer = NodePath.join(root, "producer", "resources");
      const consumer = NodePath.join(root, "relocated", "resources");
      const relative = `${archive}.asar/apps/server/dist/binCli-fixture.mjs`;
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(producer, relative)), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(producer, relative),
        "export const answer = 42; export const loadServer = () => import('./server-fixture.mjs');",
      );
      NodeFS.writeFileSync(
        NodePath.join(producer, `${archive}.asar/apps/server/dist/server-fixture.mjs`),
        "export const answer = 43;",
      );
      run(
        `import {generatePreparedServerCache} from ${JSON.stringify(helper)}; await generatePreparedServerCache(${JSON.stringify(producer)});`,
      );
      NodeFS.cpSync(producer, consumer, { recursive: true });
      const consume = (home: string, appImage = false) =>
        run(
          `if (${appImage}) process.env.APPIMAGE = "fixture"; import {enablePreparedServerCache} from ${JSON.stringify(helper)}; import {pathToFileURL} from 'node:url'; if(!enablePreparedServerCache(${JSON.stringify(NodePath.join(consumer, relative))},${JSON.stringify(NodePath.join(root, home))})) throw Error('cache disabled'); const m = await import(pathToFileURL(${JSON.stringify(NodePath.join(consumer, relative))}).href); if(m.answer!==42 || (await m.loadServer()).answer!==43) throw Error('source fallback failed');`,
        );
      const prepared = NodePath.join(consumer, "server-compile-cache");
      NodeFS.chmodSync(prepared, 0o555);
      try {
        const first = consume("first-user");
        expect(first).toMatch(/binCli-fixture\.mjs was accepted/);
        expect(first).toMatch(/server-fixture\.mjs was accepted/);

        const server = NodePath.join(root, "first-user", "server");
        const install = NodePath.join(server, NodeFS.readdirSync(server)[0]!);
        const active = NodePath.join(install, NodeFS.readdirSync(install)[0]!);
        const stale = NodePath.join(install, "v22.0.0-x64-12345678-501");
        const recent = NodePath.join(install, "v24.0.0-x64-12345678");
        const outside = NodePath.join(root, "outside", NodePath.basename(stale));
        for (const path of [stale, recent, outside]) NodeFS.mkdirSync(path, { recursive: true });
        NodeFS.symlinkSync(
          NodePath.dirname(outside),
          NodePath.join(server, "deadbeef"),
          "junction",
        );
        for (const path of [active, stale, outside]) NodeFS.utimesSync(path, 1, 1);
        expect(consume("first-user")).toContain("was accepted");
        expect(NodeFS.statSync(active).mtimeMs).toBeGreaterThan(1_000);
        expect(NodeFS.existsSync(stale)).toBe(false);
        expect(NodeFS.existsSync(recent)).toBe(true);
        expect(NodeFS.existsSync(outside)).toBe(true);

        expect(consume("appimage-user", true)).toContain("was accepted");
        expect(NodeFS.readdirSync(NodePath.join(root, "appimage-user", "server"))).toEqual([]);
      } finally {
        NodeFS.chmodSync(prepared, 0o755);
      }
      for (const file of NodeFS.readdirSync(prepared).filter((file) => file !== "manifest.json")) {
        NodeFS.writeFileSync(NodePath.join(prepared, file), "broken");
      }
      expect(consume("second-user")).toContain("was not initialized");
      for (const file of NodeFS.readdirSync(prepared).filter((file) => file !== "manifest.json")) {
        expect(NodeFS.readFileSync(NodePath.join(prepared, file), "utf8")).toBe("broken");
      }
      NodeFS.rmSync(prepared, { recursive: true });
      expect(consume("third-user")).toContain("was not initialized");

      NodeFS.writeFileSync(
        NodePath.join(producer, `${archive}.asar/apps/server/dist/binCli-stale.mjs`),
        "export const answer = 41;",
      );
      const stale = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import {generatePreparedServerCache} from ${JSON.stringify(helper)}; await generatePreparedServerCache(${JSON.stringify(producer)});`,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            NODE_COMPILE_CACHE: undefined,
            NODE_DISABLE_COMPILE_CACHE: undefined,
          },
        },
      );
      expect(stale.status).not.toBe(0);
      expect(stale.stderr).toContain("Ambiguous bundled CLI entry");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  },
);

it("picks the unique application server chunk when another server-named chunk exists", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-server-entry-")),
  );
  try {
    NodeFS.writeFileSync(NodePath.join(root, "server-contracts.mjs"), "export const digest = 1;");
    NodeFS.writeFileSync(
      NodePath.join(root, "server-app.mjs"),
      "export const layerApplication = {};",
    );
    expect(
      resolveBundledServerEntry(root, [
        "server-contracts.mjs",
        "server-app.mjs",
        "binCli-fixture.mjs",
      ]),
    ).toBe("server-app.mjs");
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

const writeMultiChunkFixture = (resources: string, archive: string) => {
  const dist = NodePath.join(resources, `${archive}.asar/apps/server/dist`);
  NodeFS.mkdirSync(dist, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(dist, "binCli-fixture.mjs"),
    [
      "import './chunk-hot.mjs';",
      "import './chunk-dep.mjs';",
      "export const answer = 42;",
      "export const loadServer = () => import('./server-app.mjs');",
    ].join("\n"),
  );
  NodeFS.writeFileSync(
    NodePath.join(dist, "server-app.mjs"),
    "import './chunk-dep.mjs';\nexport const layerApplication = {};\nexport const answer = 43;\n",
  );
  NodeFS.writeFileSync(NodePath.join(dist, "server-contracts.mjs"), "export const digest = 1;\n");
  NodeFS.writeFileSync(NodePath.join(dist, "chunk-hot.mjs"), "export const hot = 1;\n");
  NodeFS.writeFileSync(NodePath.join(dist, "chunk-dep.mjs"), "export const dep = 1;\n");
};

const generateCache = async (resources: string, platform?: string) => {
  const { spawnSync } = await import("node:child_process");
  const helper = new URL("./server-compile-cache.ts", import.meta.url).href;
  const platformSetup =
    platform === undefined
      ? ""
      : `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });`;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `${platformSetup} import {generatePreparedServerCache} from ${JSON.stringify(helper)}; await generatePreparedServerCache(${JSON.stringify(resources)});`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_COMPILE_CACHE: undefined,
        NODE_DISABLE_COMPILE_CACHE: undefined,
      },
    },
  );
  expect(result.status, result.stderr).toBe(0);
};

it("ships only the Windows CLI and application server cache entries", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-win-cache-")),
  );
  try {
    const resources = NodePath.join(root, "resources");
    writeMultiChunkFixture(resources, "app");
    await generateCache(resources, "win32");
    const prepared = NodePath.join(resources, "server-compile-cache");
    const shipped = NodeFS.readdirSync(prepared).sort();
    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(prepared, "manifest.json"), "utf8"),
    );
    expect(shipped.length).toBeLessThanOrEqual(5);
    expect(shipped).toContain("manifest.json");
    expect(manifest.entries.map((entry: { module: string }) => entry.module).sort()).toEqual([
      "app.asar/apps/server/dist/binCli-fixture.mjs",
      "app.asar/apps/server/dist/server-app.mjs",
    ]);
    expect(shipped).toEqual(
      ["manifest.json", ...manifest.entries.map((entry: { file: string }) => entry.file)].sort(),
    );
    expect(manifest.entries).toHaveLength(2);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("keeps extra chunk caches on non-Windows hosts", async () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-linux-cache-")),
  );
  try {
    const resources = NodePath.join(root, "resources");
    writeMultiChunkFixture(resources, "app");
    await generateCache(resources, "linux");
    const prepared = NodePath.join(resources, "server-compile-cache");
    const shipped = NodeFS.readdirSync(prepared);
    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(prepared, "manifest.json"), "utf8"),
    );
    expect(manifest.entries.length).toBeGreaterThan(2);
    expect(shipped.length).toBeGreaterThan(3);
    expect(
      manifest.entries.some((entry: { module: string }) => entry.module.endsWith("/chunk-hot.mjs")),
    ).toBe(true);
    expect(
      manifest.entries.some((entry: { module: string }) =>
        entry.module.endsWith("/server-app.mjs"),
      ),
    ).toBe(true);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("still rejects two application server chunks", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-server-ambiguous-")),
  );
  try {
    NodeFS.writeFileSync(
      NodePath.join(root, "server-one.mjs"),
      "export const layerApplication = {};",
    );
    NodeFS.writeFileSync(
      NodePath.join(root, "server-two.mjs"),
      "export { layerApplication }; const layerApplication = {};",
    );
    expect(() => resolveBundledServerEntry(root, ["server-one.mjs", "server-two.mjs"])).toThrow(
      "Ambiguous bundled server entry",
    );
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
