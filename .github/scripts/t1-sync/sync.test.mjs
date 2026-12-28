import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { assemble, marker, repo } from "./merge.mjs";
import {
  askDeepSeek,
  mergeCatalog,
  pack,
  unpack,
  validateAnswer,
  editable,
} from "./resolve-conflicts.mjs";
import { checkTests, makeCommit, modeFor, publishGit, solve } from "./sync.mjs";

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

const mock = (data) => ({
  key: "fake",
  request: async () =>
    Response.json({
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(data) } }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }),
});
const fresh = () => ({ spent: 0, repairs: [], answers: {} });
const file = "apps/server/src/service.ts";
NodeTest.test(
  "DeepSeek reads fork instructions and replaces only conflicting business logic",
  async (t) => {
    const f = fixture(
      t,
      { [file]: "old\nsame\nlast\n" },
      { [file]: "return local();\nsame\nlast\n" },
      { [file]: "return remote();\nsame\nextra\n" },
    );
    const plan = f.build(),
      state = fresh();
    NodeAssert.equal(plan.pending.size, 1);
    NodeAssert.throws(() => makeCommit(f.db, plan));
    const config = mock({ parts: [{ code: "return local(remote());\n" }] });
    await solve(f.db, plan, state, "", {
      key: "fake",
      request: async (url, opts) => {
        NodeAssert.equal(url, "https://api.deepseek.com/chat/completions");
        NodeAssert.equal(opts.redirect, "error");
        const [system, user] = JSON.parse(opts.body).messages;
        NodeAssert.match(system.content, /T1/);
        NodeAssert.match(system.content, /DeepSeek Harness/);
        NodeAssert.equal(JSON.parse(user.content).blocks[0].base, "old\n");
        return config.request();
      },
    });
    const candidate = f.build(unpack(pack(state)));
    NodeAssert.equal(
      f.git(["show", candidate.tree + ":" + file]),
      "return local(remote());\nsame\nextra",
    );
    NodeAssert.equal(state.spent, 360);
    await solve(
      f.db,
      candidate,
      state,
      "error " + file + ":1",
      mock({ from: "local(remote())", to: "local(remote(1))" }),
    );
    const fixed = f.build(state);
    NodeAssert.equal(
      f.git(["show", fixed.tree + ":" + file]),
      "return local(remote(1));\nsame\nextra",
    );
    NodeAssert.notEqual(fixed.tree, candidate.tree);
    NodeAssert.throws(
      () =>
        f.build({
          ...state,
          repairs: [{ path: "apps/server/src/other.ts", from: "one", to: "two" }],
        }),
      /Unrelated/,
    );
    state.repairs.push(...state.repairs, ...state.repairs);
    await NodeAssert.rejects(solve(f.db, fixed, state, "failed", config), /limit/);
  },
);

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
    NodeAssert.equal(plan.pending.size, 3);
    await solve(f.db, plan, state, "", mock({ parts: ["local"] }));
    const next = f.build(state);
    NodeAssert.ok(next.tree);
    NodeAssert.equal(f.db.tree(next.tree).has(trace), false);
    NodeAssert.equal(f.git(["show", next.tree + ":" + extra]), "ours");
    NodeAssert.equal(f.git(["show", next.tree + ":" + file]), "new");
  },
);

NodeTest.test("no file-count ceiling and no model access to rules, tests or secrets", (t) => {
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
NodeTest.test("fail closed on invalid, manual, truncated or over-budget responses", async () => {
  const task = {
    kind: "merge",
    path: file,
    blocks: [{ local: "one", base: "old", upstream: "two" }],
  };
  for (const answer of [
    { manual: true },
    { parts: [] },
    { parts: ["theirs"] },
    { parts: [{ code: "<<<<<<< local\n" }] },
    { parts: ["local"], path: "elsewhere" },
  ]) {
    NodeAssert.throws(() => validateAnswer(task, answer));
  }
  const never = async () => {
    throw new Error("unexpected request");
  };
  for (const config of [
    { key: "" },
    { key: "fake", budget: 0.02 },
    { key: "fake", model: "other" },
  ])
    await NodeAssert.rejects(
      askDeepSeek(task, fresh(), { ...config, request: never }),
      /budget|configuration/,
    );
  await NodeAssert.rejects(
    askDeepSeek(task, fresh(), {
      key: "fake",
      request: async () => new Response(null, { status: 429 }),
    }),
    /429/,
  );
  await NodeAssert.rejects(
    askDeepSeek(task, fresh(), {
      key: "fake",
      request: async () => Response.json({ choices: [{ finish_reason: "length" }] }),
    }),
    /truncated/,
  );
});
NodeTest.test("budget carries across requests and is independent of request count", async () => {
  const task = {
    kind: "merge",
    path: file,
    blocks: [{ base: "old", local: "one", upstream: "two" }],
  };
  const state = fresh();
  for (let i = 0; i < 5; i++) await askDeepSeek(task, state, mock({ parts: ["local"] }));
  NodeAssert.equal(state.spent, 1800);
  await NodeAssert.rejects(
    askDeepSeek(task, { ...state, spent: 4999999 }, mock({ parts: ["local"] })),
    /budget/,
  );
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
