import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { assemble, marker, repo, restoreCatalogs } from "./merge.mjs";
import { mergeCatalog, editable, pack, unpack } from "./resolve-conflicts.mjs";
import {
  canPushMain,
  checkTests,
  failureDetails,
  makeCommit,
  modeFor,
  replayTarget,
  publishGit,
} from "./sync.mjs";
import { testContext, testProblem, testPath, verificationTests } from "./test-policy.mjs";
import { audit, repair } from "./candidate.mjs";
import { budgetLimit, formatCny, inputRate, meter } from "./meter.mjs";
import { completed } from "./headless.mjs";

// A parent pre-commit check may run with a temporary index. Keep all fixture writes local.
for (const name of [
  "GIT_INDEX_FILE",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
])
  delete process.env[name];

const policy = { tests: [] };
const workflow = ".github/workflows/demo.yml";
// Use commit-tree with a temporary index. No remote or credentials are needed.
function fixture(t, base, local, upstream) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t1-sync-test-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const db = repo(dir);
  const { git } = db;
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "T1 tests"]);
  const commit = (files, parent) => {
    git(["read-tree", ...(parent ? [parent] : ["--empty"])]);
    const entries = Object.entries(files).map(
      ([path, text]) =>
        (text === null ? "0 " + "0".repeat(40) : "100644 " + db.hash(text)) + "\t" + path + "\0",
    );
    if (entries.length) git(["update-index", "-z", "--index-info"], { input: entries.join("") });
    return git([
      "commit-tree",
      git(["write-tree"]),
      ...(parent ? ["-p", parent] : []),
      "-m",
      "fixture",
    ]);
  };
  const b = commit(base);
  const h = commit({ ...local, [marker]: b + "\n" }, b);
  const u = commit(upstream, b);
  git(["update-ref", "refs/heads/main", h]);
  return {
    dir,
    db,
    git,
    b,
    h,
    u,
    build: (answers = {}, p = policy) => assemble(db, h, u, answers, p),
  };
}

NodeTest.test("manual modes can only lower the ceiling", () => {
  NodeAssert.equal(modeFor(undefined, "auto"), "dry-run");
  NodeAssert.equal(modeFor("bad", "auto"), "dry-run");
  NodeAssert.equal(modeFor("off", "auto"), "off");
  NodeAssert.equal(modeFor("review", "auto"), "review");
  NodeAssert.equal(modeFor("auto", "dry-run"), "dry-run");
  NodeAssert.equal(modeFor("auto", "auto"), "auto");
});

NodeTest.test(
  "deterministic single-parent sync, publish to local remote, no duplicate, stale run refused",
  (t) => {
    const f = fixture(t, { old: "old" }, { t1: "mine" }, { new: "new", old: null });
    NodeAssert.equal(replayTarget(f.db, f.u, f.b, "workflow_dispatch", "dry-run", false), f.b);
    for (const mode of ["auto", "review"])
      NodeAssert.throws(() => replayTarget(f.db, f.u, f.b, "workflow_dispatch", mode, false));
    NodeAssert.throws(() => replayTarget(f.db, f.u, f.b, "schedule", "dry-run", false));
    NodeAssert.throws(() => replayTarget(f.db, f.u, f.h, "workflow_dispatch", "dry-run", false));
    NodeAssert.throws(() => replayTarget(f.db, f.u, "HEAD", "workflow_dispatch", "dry-run", false));
    const plan = f.build();
    NodeAssert.equal(plan.review.size, 0);
    const commit = makeCommit(f.db, plan);
    NodeAssert.equal(commit, makeCommit(f.db, f.build()));
    NodeAssert.equal(f.git(["show", "-s", "--format=%P", commit]), f.h);
    NodeAssert.equal(assemble(f.db, commit, f.u, {}, policy).tree, null);
    const remote = NodePath.join(f.dir, "remote.git");
    f.git(["init", "--bare", "-q", remote]);
    f.git(["push", remote, f.h + ":refs/heads/main"]);
    publishGit(f.db, plan, commit, remote, "t1-sync/test", {});
    publishGit(f.db, plan, commit, remote, "t1-sync/test", {});
    publishGit(f.db, plan, commit, remote, "main", {});
    NodeAssert.throws(() => publishGit(f.db, plan, commit, remote, "main", {}), /advanced/);
  },
);

const file = "apps/server/src/service.ts";
const fresh = () => ({ files: {}, repairs: 0, started: false, spent: 0 });
const testTools = [
  { parse: () => {} },
  {
    createSourceFile: () => ({}),
    isVariableDeclaration: () => false,
    forEachChild: () => {},
    ScriptTarget: { Latest: 0 },
  },
];
NodeTest.test(
  "resolve add/add, modify/delete and deleted tracing feature explicitly",
  async (t) => {
    const extra = "packages/shared/src/example.ts";
    const trace = "apps/server/src/telemetry/FeatureUsage.ts";
    const f = fixture(
      t,
      { [file]: "old", [trace]: "old" },
      { [file]: "new", [trace]: null, [extra]: "ours" },
      { [file]: null, [trace]: "new upstream", [extra]: "theirs" },
    );
    const plan = f.build(),
      state = fresh();
    NodeAssert.equal(plan.pending.size, 2);
    NodeAssert.ok(plan.merged.includes(trace));
    let calls = 0;
    await repair(
      f.db,
      plan,
      state,
      () => {},
      "",
      async (root, _s, _kind, run) =>
        run(async () => {
          calls++;
          if (calls === 1) {
            NodeAssert.match(
              NodeFS.readFileSync(NodePath.join(root, "work", extra), "utf8"),
              /<<<<<<< local/,
            );
            NodeFS.writeFileSync(NodePath.join(root, "work", file), "new");
          } else NodeFS.writeFileSync(NodePath.join(root, "work", extra), "ours");
          return "ok";
        }),
      [
        ...testTools,
        async (path, source) => ({ code: path === extra ? source + ";\n" : source, errors: [] }),
      ],
    );
    NodeAssert.equal(calls, 2);
    NodeAssert.equal(state.repairs, 1);
    NodeAssert.ok(!f.db.tree(f.build({ files: { [file]: null, [extra]: "ours" } }).tree).has(file));
    NodeAssert.throws(() => f.build({ files: { [extra]: null } }), /Invalid/);
    const next = f.build(state);
    NodeAssert.ok(next.tree);
    NodeAssert.equal(f.db.tree(next.tree).has(trace), false);
    NodeAssert.equal(f.db.blob(f.db.tree(next.tree).get(extra).id), "ours;\n");
    NodeAssert.equal(f.git(["show", next.tree + ":" + file]), "new");
  },
);

NodeTest.test("no file-count ceiling or blanket write access to tests, rules or secrets", (t) => {
  const files = Object.fromEntries(Array.from({ length: 121 }, (_, i) => ["file" + i, "code"]));
  const f = fixture(t, {}, {}, files);
  const plan = f.build();
  NodeAssert.ok(plan.tree);
  NodeAssert.equal(plan.review.size, 0);
  for (const name of [
    ".github/T1_RULES.md",
    workflow,
    "apps/a/../test.ts",
    "apps/web/test/a.ts",
    "packages/shared/a.test.ts",
    "scripts/check-changed.ts",
    "apps/server/.env",
    "pnpm-lock.yaml",
  ])
    NodeAssert.equal(editable(name), false, name);
});
NodeTest.test(
  "renaming the disabled Git interval entry cannot satisfy the T1 search policy",
  (t) => {
    const registry = "apps/web/src/components/settings/settingsSearch.ts";
    const baseline = { [registry]: 'export const rows = ["keep-awake-while-agents-work"];' };
    const disguised = {
      [registry]: 'export const rows = [{id: "git-fetch-interval", title: "Repository sync"}];',
    };
    const f = fixture(t, baseline, baseline, disguised);
    const blocked = f.build();
    NodeAssert.match(blocked.blocked[0].reason, /git-fetch-interval/);
    NodeAssert.throws(() => makeCommit(f.db, blocked));
    NodeAssert.equal(f.build({ files: baseline }).blocked.length, 0);
    NodeAssert.equal(f.build({ files: disguised }).blocked.length, 1);
  },
);
NodeTest.test("control changes and credential-shaped conflicts block the batch", (t) => {
  const f = fixture(
    t,
    { [file]: "old\n" },
    { [file]: "sk-" + "x".repeat(32) + "\n" },
    {
      [file]: "new\n",
      ".github/T1_RULES.md": "untrusted",
      ".github/scripts/t1-sync/sync.mjs": "injection",
    },
  );
  const plan = f.build();
  NodeAssert.equal(plan.pending.size, 0);
  NodeAssert.equal(plan.blocked.length, 3);
  NodeAssert.throws(() => makeCommit(f.db, plan));
});
NodeTest.test("translation changes preserve local removals and new upstream keys", () => {
  const id = "aaaaaaaaaaaaaaaa",
    added = "bbbbbbbbbbbbbbbb",
    removed = "cccccccccccccccc";
  const result = mergeCatalog(
    [
      { [id]: "Old", [removed]: "Old" },
      { [id]: "Local" },
      { [id]: "Old", [added]: "New", [removed]: "Edited" },
    ].map((x) => JSON.stringify(x, null, 2) + "\n"),
  );
  NodeAssert.deepEqual(JSON.parse(result), { [id]: "Local", [added]: "New" });
});
NodeTest.test(
  "reused GT keys are restored from upstream and replay to the exact tested tree",
  (t) => {
    const web = "apps/web/src/i18n/translations/";
    const en = web + "en.json",
      de = web + "de.json";
    const keep = "1111111111111111",
      reused = "688280f8a1e75025",
      deleted = "2222222222222222";
    const json = (data) => JSON.stringify(data, null, 2) + "\n";
    const old = json({ [keep]: "Here", [reused]: "Turn off", [deleted]: "Retired" });
    const mine = json({ [keep]: "T1" });
    const f = fixture(
      t,
      {
        [en]: old,
        [de]: old,
        [en.replace("/web/", "/mobile/")]: old,
        [en.replace("/web/", "/desktop/")]: old,
      },
      { [en]: mine, [de]: mine },
      { [de]: json({ [keep]: "Here", [reused]: "Ausschalten", [deleted]: "Alt" }) },
    );
    const plan = f.build();
    const original = plan.tree;
    f.git(["config", "core.autocrlf", "false"]);
    // The fixture normally creates only Git objects. Materialize main like actions/checkout.
    f.git(["read-tree", f.h]);
    f.git(["checkout-index", "--all"]);
    f.git(["checkout", "-q", "--detach", makeCommit(f.db, plan)]);
    NodeFS.writeFileSync(
      NodePath.join(f.dir, en),
      json({ [keep]: "Ignored", [reused]: "Ignored" }),
    );
    NodeFS.writeFileSync(NodePath.join(f.dir, de), "Untrusted generated text");
    const output = NodePath.join(f.dir, "output");
    NodeChildProcess.execFileSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "sync.mjs"), "catalogs"],
      {
        cwd: f.dir,
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "sjhmars/t3code",
          GITHUB_ACTIONS: "true",
          GITHUB_JOB: "verify",
          GITHUB_SHA: f.h,
          GITHUB_REF: "refs/heads/main",
          UPSTREAM: f.u,
          INITIAL_TREE: original,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: NodePath.join(f.dir, "summary"),
        },
      },
    );
    const keys = "web-" + reused;
    restoreCatalogs(f.db, plan, keys);
    NodeAssert.notEqual(plan.tree, original);
    NodeAssert.equal(
      NodeFS.readFileSync(output, "utf8"),
      "catalogs=" + keys + "\ntree=" + plan.tree + "\n",
    );
    NodeAssert.equal(f.git(["rev-parse", "HEAD"]), makeCommit(f.db, plan));
    NodeAssert.deepEqual(JSON.parse(f.git(["show", "HEAD:" + en])), {
      [keep]: "T1",
      [reused]: "Turn off",
    });
    NodeAssert.deepEqual(JSON.parse(f.git(["show", "HEAD:" + de])), {
      [keep]: "T1",
      [reused]: "Ausschalten",
    });
    NodeAssert.throws(() => restoreCatalogs(f.db, plan, keys), /overwrite/);
    NodeAssert.throws(
      () => restoreCatalogs(f.db, plan, "web-3333333333333333"),
      /previously removed/,
    );
    NodeAssert.throws(() => restoreCatalogs(f.db, plan, "../web-" + reused), /Invalid/);
  },
);
NodeTest.test("no silent pass for missing or skipped suites", () => {
  const report = {
    success: true,
    numPassedTests: 1,
    numFailedTests: 0,
    testResults: [{ name: "/repo/a", status: "passed", assertionResults: [{ status: "passed" }] }],
  };
  checkTests(report, ["a"]);
  NodeAssert.throws(() => checkTests(report, ["a", "b"]));
  report.testResults[0].assertionResults[0].status = "pending";
  NodeAssert.throws(() => checkTests(report, ["a"]));
});

NodeTest.test(
  "agent can adapt callers but not unrelated tests, controls, deletions or escaped paths",
  async (t) => {
    const other = "apps/web/src/caller.ts";
    const f = fixture(
      t,
      {
        [file]: "old\n",
        [other]: "read()\n",
        "apps/server/src/a.test.ts": "it('unrelated',()=>check())",
      },
      { [file]: "local\n" },
      { [file]: "upstream\n" },
    );
    const p = f.build();
    NodeAssert.ok(p.draft);
    NodeAssert.throws(() => makeCommit(f.db, p));
    const changed = f.build({ files: { [file]: "ok\n", [other]: "updated()\n" } });
    NodeAssert.equal(changed.review.has(other), true);
    for (const path of [
      workflow,
      "apps/server/src/a.test.ts",
      "apps/web/../../escape.ts",
      "apps/web/src/missing.ts",
    ])
      NodeAssert.throws(() => f.build({ files: { [path]: "change" } }), /Invalid/);
    NodeAssert.throws(() => f.build({ files: { [file]: "<<<<<<< local\n" } }), /Invalid/);
    await NodeAssert.rejects(
      repair(
        f.db,
        p,
        { ...fresh(), repairs: 5, started: true },
        () => {},
        "failed",
        (_root, _state, _kind, run) => run(async () => "unused"),
        testTools,
      ),
      /exhausted/,
    );
    await NodeAssert.rejects(audit(f.db, changed, fresh(), f.h, 1), /tested tree/);
    await NodeAssert.rejects(audit(f.db, changed, fresh(), changed.tree, 0), /tested tree/);
    await NodeAssert.rejects(
      audit(f.db, changed, fresh(), changed.tree, 42, async () => "T1_BLOCKED"),
      /blocked/,
    );
    const report = await audit(
      f.db,
      changed,
      fresh(),
      changed.tree,
      42,
      async (root, _state, kind, run) =>
        run(async () => {
          NodeAssert.equal(kind, "audit");
          NodeAssert.ok(NodeFS.existsSync(NodePath.join(root, "context", "report.json")));
          return "T1_PASS";
        }),
    );
    NodeAssert.equal(report.passed, 42);
  },
);

NodeTest.test(
  "merge fork regressions and upstream scenarios together, including clean but incompatible expectations",
  async (t) => {
    const suite = "apps/web/src/search.test.ts";
    const ordinary = "packages/shared/src/ordinary.test.ts";
    const identity = "apps/desktop/src/identity.test.ts";
    const shared = 'it("label",()=>expect(name).toBe("T3"));\n';
    const t1 = shared.replace("T3", "T1");
    const upstream = shared.replace("T3", "Beta");
    const anchor = "// search\n// settings\n// group\n// localized\n";
    const fork = 'it("no polling",()=>expect(ids()).not.toContain("git-fetch-interval"));\n';
    const german =
      'it("German",()=>expect(ids("Hintergrund")).toEqual(["keep-awake","git-fetch-interval"]));\n';
    const f = fixture(
      t,
      { [suite]: anchor, [identity]: shared },
      { [suite]: fork + anchor, [identity]: t1 },
      { [suite]: anchor + german, [identity]: upstream, [ordinary]: shared },
    );
    const plan = f.build();
    NodeAssert.deepEqual([...plan.pending.keys()], [identity]);
    NodeAssert.ok(plan.tests.has(suite));
    NodeAssert.equal(plan.tests.has(ordinary), false);
    const adapted = fork + anchor + german.replace(',"git-fetch-interval"', "");
    const state = fresh();
    await repair(
      f.db,
      plan,
      state,
      () => {},
      "",
      async (root, _s, _kind, run) =>
        run(async (prompt) => {
          NodeAssert.ok(prompt.includes(suite));
          NodeAssert.equal(
            JSON.parse(NodeFS.readFileSync(NodePath.join(root, "context", suite + ".json"))).local,
            fork + anchor,
          );
          NodeFS.writeFileSync(NodePath.join(root, "work", identity), t1);
          NodeFS.writeFileSync(NodePath.join(root, "work", suite), adapted);
          return "ok";
        }),
      testTools,
    );
    const merged = f.build(state);
    NodeAssert.ok(merged.tree);
    NodeAssert.deepEqual(merged.blocked, []);
    NodeAssert.ok(verificationTests(merged, state).includes(suite));
    NodeAssert.ok(verificationTests(merged, state).includes(ordinary));
    NodeAssert.equal(canPushMain(merged, "auto", f.u), false);
    NodeAssert.equal(canPushMain(merged, "auto", undefined), false);
    NodeAssert.equal(canPushMain(merged, "auto", merged.tree), true);
    NodeAssert.equal(canPushMain(merged, "review", merged.tree), false);
    for (const replacement of [
      null,
      german,
      adapted.replace("it(", "it.skip("),
      adapted.replace("it(", "it.only("),
      adapted.replace(
        'expect(ids()).not.toContain("git-fetch-interval")',
        "expect(true).toBe(true)",
      ),
    ]) {
      NodeAssert.throws(
        () => f.build({ files: { ...state.files, [suite]: replacement } }),
        /Invalid/,
      );
    }
    await NodeAssert.rejects(
      audit(f.db, merged, state, merged.tree, 42, async () => "T1_BLOCKED weakened assertions"),
      /weakened assertions/,
    );
    await audit(f.db, merged, state, merged.tree, 42, async (root, _s, _kind, run) =>
      run(async () => {
        const report = JSON.parse(
          NodeFS.readFileSync(NodePath.join(root, "context", "report.json")),
        );
        NodeAssert.ok(report.editedTests.includes(suite));
        NodeAssert.ok(report.selected.some((s) => s.path === identity && s.base === "upstream"));
        return "T1_PASS";
      }),
    );
  },
);

NodeTest.test(
  "sync registers only upstream workflow scripts and adapts the masked ShipIt suite",
  async (t) => {
    const suite = "apps/desktop/src/updates/DesktopUpdates.test.ts";
    const script = ".github/scripts/fork-archives.cjs";
    const knip = "knip.jsonc";
    const config = [
      '      "entry": [',
      "        // T1 upstream workflow entries (generated)",
      '        ".github/scripts/retired.cjs",',
      "        // End T1 upstream workflow entries",
      '        ".github/scripts/manual.cjs",',
      "      ],",
    ].join("\n");
    const sample = "  \"Request failed: password='simulated-secret'\",";
    const original =
      'import { X } from "@t3tools/contracts/ipc";\nconst inputs = [\n' + sample + "\n];\n";
    const next =
      original +
      'it("keeps the installed macOS app name", () => {\n' +
      "  const path = `/Library/Caches/com.t3tools.t3code.ShipIt/ShipItState.plist`;\n" +
      "  assert.equal(read(path).useUpdateBundleName, false);\n});\n";
    const local = "  - run: node .github/scripts/local.cjs\n";
    const f = fixture(
      t,
      { [suite]: original },
      { [workflow]: local, [knip]: config },
      {
        [suite]: next,
        [workflow]: [
          "  - run: node .github/scripts/fork-archives.cjs",
          "  - run: |",
          "      node ./.github/scripts/fork-archives.cjs",
          "      node .github/scripts/local.cjs",
          "      node .github/scripts/manual.cjs",
          "      node .github/scripts/missing.cjs",
          "      # node .github/scripts/unused.cjs",
          "      echo node .github/scripts/unused.cjs",
          "      node .github/scripts/ignored.test.cjs",
          "      node .github/scripts/${SCRIPT}.cjs",
          "      node .github/scripts/../workflows/ignored.cjs",
          "    env:",
          "      NAME: node .github/scripts/unused.cjs",
        ].join("\n"),
        [script]: "throw Error('never run during sync');",
        ".github/scripts/manual.cjs": "",
        ".github/scripts/local.cjs": "",
        ".github/scripts/unused.cjs": "",
        ".github/scripts/ignored.test.cjs": "",
      },
    );
    const policy = { tests: [suite] };
    const plan = f.build({}, policy);
    NodeAssert.deepEqual(plan.blocked, []);
    NodeAssert.deepEqual(plan.workflowEntries, [script]);
    NodeAssert.equal(f.git(["show", plan.tree + ":" + workflow]), local.trimEnd());
    NodeAssert.equal(
      f.git(["show", plan.tree + ":" + knip]),
      config.replace(".github/scripts/retired.cjs", script),
    );
    NodeAssert.ok(plan.review.has(knip));
    const state = fresh();
    await repair(
      f.db,
      plan,
      state,
      () => {},
      "",
      async (root, _s, _kind, run) =>
        run(async () => {
          const path = NodePath.join(root, "work", suite);
          const text = NodeFS.readFileSync(path, "utf8");
          const context = NodeFS.readFileSync(
            NodePath.join(root, "context", suite + ".json"),
            "utf8",
          );
          NodeAssert.ok(text.includes("${DESKTOP_APP_ID}.ShipIt"));
          NodeAssert.ok(
            text.includes('import { DESKTOP_APP_ID } from "@t3tools/shared/desktopBrand"'),
          );
          NodeAssert.ok(!(text + context).includes("simulated-secret"));
          NodeFS.writeFileSync(path, text + "// reviewed\n");
          return "ok";
        }),
      testTools,
    );
    const merged = f.build(state, policy);
    const final = f.git(["show", merged.tree + ":" + suite]);
    NodeAssert.ok(final.includes(sample));
    NodeAssert.ok(final.includes("assert.equal(read(path).useUpdateBundleName, false)"));
    NodeAssert.ok(final.includes("${DESKTOP_APP_ID}.ShipIt"));
    NodeAssert.equal(merged.tree, f.build(state, policy).tree);
    NodeAssert.throws(() => f.build({ files: { [knip]: config } }, policy), /Invalid agent change/);
    NodeAssert.throws(
      () => f.build({ files: { [suite]: state.files[suite].replace("T1MASK0", "X") } }, policy),
      /protected fixture/,
    );
    NodeAssert.equal(
      testContext(suite, [original, original, next.replace("simulated-secret", "other-secret")]),
      null,
    );
  },
);

NodeTest.test(
  "repair diagnostics retain the failed test and diff across long runner output",
  () => {
    const title = "keeps the installed macOS app name when installing an update";
    const file = "src/updates/DesktopUpdates.test.ts";
    const noise = "stderr | src/Unrelated.test.ts:1 Error: noise\n".repeat(1000);
    const log = [
      "Unused files (1)",
      ".github/scripts/fork-archives.cjs",
      "   × " + title,
      noise,
      " FAIL   desktop  " + file + " > " + title,
      "AssertionError: expected values to match",
      "- Expected",
      "+ Received",
      '-   "useUpdateBundleName": false,',
      '+   "useUpdateBundleName": true,',
      " ❯ " + file + ":868:14",
      noise,
      "  FAIL  test (973 files)  1897.9s",
    ].join("\n");
    const details = failureDetails(log);
    NodeAssert.ok(details.length <= 24000);
    for (const required of [
      "× " + title,
      file + ":868:14",
      ".github/scripts/fork-archives.cjs",
      "Expected",
      "Received",
      '"useUpdateBundleName": false',
      '"useUpdateBundleName": true',
    ])
      NodeAssert.ok(details.includes(required), required);
  },
);

NodeTest.test("test edits cannot expose or replace protected fixture values", () => {
  const path = "apps/server/src/vcs/GitVcsDriverCore.test.ts";
  const value = 'const secret = "fake-for-the-unit-test";';
  const info = testContext(path, [value, value, value]);
  NodeAssert.ok(!JSON.stringify(info).includes("fake-for-the-unit-test"));
  NodeAssert.equal(info.restore(info.local), value);
  NodeAssert.throws(() => info.restore(""), /protected/);
  NodeAssert.throws(() => info.restore(info.local + "\n" + info.local), /protected/);
  NodeAssert.equal(
    testContext(path, [value, value, 'const secret = "other-untrusted-value";']),
    null,
  );
  NodeAssert.equal(testProblem(info, null), "cannot remove a related test");
  const samples = '  "token=credential-example",\n  "Request failed: no route",';
  const protectedSamples = testContext(path, [samples, samples, samples]);
  NodeAssert.equal(protectedSamples.local, '  "T1MASK0",\n  "Request failed: no route",');
  NodeAssert.equal(protectedSamples.restore(protectedSamples.local), samples);
  NodeAssert.equal(
    protectedSamples.maskDiff('   "token=credential-example",\n+new'),
    '   "T1MASK0",\n+new',
  );
  for (const bad of [
    "scripts/check-changed.test.ts",
    "apps/foo/vitest.config.test.ts",
    "apps/foo/fixtures/x.test.ts",
    ".github/scripts/t1-sync/sync.test.mjs",
  ])
    NodeAssert.equal(testPath(bad), false);
});

NodeTest.test("requires a completed terminal event from the correct session", () => {
  const end = {
    type: "final",
    reason: { kind: "completed" },
    text: "done",
    sessionId: "session-abcd",
  };
  NodeAssert.equal(completed(0, end), end);
  NodeAssert.throws(() => completed(1, end));
  NodeAssert.throws(() => completed(0, end, "session-wrong"));
  NodeAssert.throws(() => completed(0, { ...end, reason: null }));
  NodeAssert.throws(() => completed(0, { ...end, type: "status" }));
  NodeAssert.equal(unpack(pack("test")), "test");
});

const clock = (time) => Date.parse("2026-12-29T" + time + ":00+08:00");
const budget = budgetLimit("");
// 100 uncached, 12 cached, 10 output at peak = CNY 0.00028048.
const peak = 28_048;
const startUsage = { input_tokens: 100, cache_read_input_tokens: 12 };
const sse = (event) => "data: " + JSON.stringify(event) + "\n\n";
const startMessage = sse({ type: "message_start", message: { usage: startUsage } });
const eventHeaders = { "content-type": "text/event-stream" };
const completion = () =>
  new Response(
    startMessage +
      sse({ type: "message_delta", usage: { ...startUsage, output_tokens: 10 } }) +
      sse({ type: "message_stop" }),
    { headers: eventHeaders },
  );

async function localGateway(t, request, state = fresh()) {
  const gateway = meter({
    key: "server-secret",
    now: () => clock("11:59"),
    token: "temporary",
    state,
    limit: budget,
    request,
  });
  await gateway.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => gateway.close());
  // Match the socket bridge's HTTP client. Fetch blocks some ephemeral test ports.
  const send = (model = "deepseek-flash", key = "temporary", messages = []) =>
    new Promise((resolve, reject) => {
      const req = NodeHttp.request(
        {
          host: "127.0.0.1",
          port: gateway.server.address().port,
          path: "/anthropic/v1/messages",
          method: "POST",
          headers: { "x-api-key": key, authorization: "private" },
        },
        (res) => {
          res.once("error", reject);
          res.once("end", () => resolve(res));
          res.resume();
        },
      );
      req.once("error", reject);
      req.end(JSON.stringify({ model, stream: true, max_tokens: 32768, messages }));
    });
  return { send, state, check: gateway.check };
}

NodeTest.test("gateway defaults to CNY 10 and uses the request's billing window", () => {
  for (const time of ["09:00", "11:59", "14:00", "17:59"])
    NodeAssert.equal(inputRate(clock(time)), 2);
  for (const time of ["03:17", "08:59", "12:00", "13:59", "18:00"])
    NodeAssert.equal(inputRate(clock(time)), 1);
  NodeAssert.equal(inputRate(Date.parse("2026-12-27T10:00:00+08:00")), 1);
  NodeAssert.equal(formatCny(budget), "10.0000");
  NodeAssert.equal(budgetLimit(undefined), budget);
  for (const bad of ["0", "-1", "invalid"]) NodeAssert.throws(() => budgetLimit(bad));
});

NodeTest.test(
  "gateway passes DSH requests unchanged without a call cap or a cost reserve",
  async (t) => {
    let calls = 0;
    const { send, state, check } = await localGateway(t, async (url, opts) => {
      calls++;
      NodeAssert.equal(url, "https://api.deepseek.com/anthropic/v1/messages");
      NodeAssert.equal(opts.headers["x-api-key"], "server-secret");
      NodeAssert.equal(opts.headers.authorization, undefined);
      NodeAssert.equal(JSON.parse(opts.body).max_tokens, 32768);
      return completion();
    });
    for (let i = 0; i < 125; i++) NodeAssert.equal((await send()).statusCode, 200);
    NodeAssert.equal(calls, 125);
    NodeAssert.equal(state.spent, 125 * peak);
    check();
  },
);

NodeTest.test(
  "gateway stops on the crossing response even in the final audit, not at equality",
  async (t) => {
    const state = { ...fresh(), spent: budget - peak };
    const edit = await localGateway(t, completion, state);
    await edit.send("deepseek-flash", "temporary", [
      { role: "user", content: "x".repeat(1_317_000) },
    ]);
    edit.check();
    NodeAssert.equal(state.spent, budget);
    let calls = 0;
    const audit = await localGateway(
      t,
      () => {
        calls++;
        return completion();
      },
      JSON.parse(JSON.stringify(state)),
    );
    await audit.send();
    NodeAssert.throws(audit.check, /budget exceeded/);
    NodeAssert.equal(audit.state.spent, budget + peak);
    NodeAssert.equal((await audit.send()).statusCode, 403);
    NodeAssert.equal(calls, 1);
    const next = await localGateway(t, completion, audit.state);
    NodeAssert.equal((await next.send()).statusCode, 403);
    NodeAssert.throws(next.check, /budget exceeded/);
  },
);

NodeTest.test("gateway leaves HTTP errors and retry timing to DSH", async (t) => {
  const statuses = [429, 503, 401];
  let calls = 0;
  const { send, state, check } = await localGateway(t, async () => {
    const status = statuses[calls++];
    if (!status) return completion();
    return new Response("busy", { status, headers: { "retry-after": "17" } });
  });
  for (const status of statuses) {
    const res = await send();
    NodeAssert.equal(res.statusCode, status);
    NodeAssert.equal(res.headers["retry-after"], "17");
    NodeAssert.equal(state.spent, 0);
  }
  NodeAssert.equal((await send()).statusCode, 200);
  NodeAssert.equal(calls, 4);
  NodeAssert.equal(state.spent, peak);
  check();
});

NodeTest.test(
  "gateway keeps partial usage and accepts DSH retries after broken streams",
  async (t) => {
    let calls = 0;
    const { send, state, check } = await localGateway(t, async () => {
      calls++;
      if (calls === 1) throw new TypeError("fetch failed");
      if (calls === 2) return new Response(startMessage, { headers: eventHeaders });
      if (calls === 3) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(startMessage));
          },
          pull(controller) {
            controller.error(new TypeError("terminated"));
          },
        });
        return new Response(stream, { headers: eventHeaders });
      }
      return completion();
    });
    for (let i = 1; i <= 3; i++) {
      await NodeAssert.rejects(send(), { code: "ECONNRESET" });
      NodeAssert.equal(calls, i);
      NodeAssert.equal(state.spent, (i - 1) * 20_048);
    }
    NodeAssert.equal((await send()).statusCode, 200);
    NodeAssert.equal(state.spent, 2 * 20_048 + peak);
    check();
  },
);

NodeTest.test("gateway rejects untrusted requests and unusable usage", async (t) => {
  for (const [model, key] of [
    ["other", "temporary"],
    ["deepseek-flash", "invalid"],
  ]) {
    const { send, check } = await localGateway(t, completion);
    NodeAssert.equal((await send(model, key)).statusCode, 403);
    NodeAssert.throws(check, /Blocked gateway request|Unexpected model/);
  }
  for (const body of [
    sse({ type: "message_stop" }),
    sse({ type: "message_delta", usage: { output_tokens: -1 } }),
  ]) {
    const { send, check } = await localGateway(
      t,
      () => new Response(body, { headers: eventHeaders }),
    );
    await send();
    NodeAssert.throws(check, /DeepSeek stream usage/);
  }
});
