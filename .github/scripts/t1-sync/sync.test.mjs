import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { assemble, marker, repo } from "./merge.mjs";
import { mergeCatalog, editable, pack, unpack } from "./resolve-conflicts.mjs";
import { checkTests, makeCommit, modeFor, replayTarget, publishGit } from "./sync.mjs";
import { audit, repair } from "./candidate.mjs";
import { meter } from "./meter.mjs";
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
  "agent can adapt callers but not tests, controls, unrelated deletions or escaped paths",
  async (t) => {
    const other = "apps/web/src/caller.ts";
    const f = fixture(
      t,
      { [file]: "old\n", [other]: "read()\n" },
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

NodeTest.test("gateway enforces model, cost, usage and credential boundaries", async () => {
  for (const mode of [
    "ok",
    "no-usage",
    "wrong-model",
    "no-budget",
    "wrong-key",
    "http-failure",
    "retry",
    "bad-usage",
    "overloaded",
  ]) {
    const state = fresh();
    let calls = 0;
    const gateway = meter({
      key: "server-secret",
      delay: async () => {},
      token: "temporary",
      state,
      limit: mode === "no-budget" ? 1 : 5000000,
      request: async (url, opts) => {
        calls++;
        NodeAssert.equal(url, "https://api.deepseek.com/anthropic/v1/messages");
        NodeAssert.equal(opts.headers["x-api-key"], "server-secret");
        NodeAssert.equal(opts.headers.authorization, undefined);
        if (mode === "http-failure") return new Response("no", { status: 401 });
        if (mode === "overloaded" || (mode === "retry" && calls === 1))
          return new Response("busy", { status: 503 });
        const events = [
          {
            type: "message_start",
            message: {
              usage: { input_tokens: 100, cache_read_input_tokens: mode === "bad-usage" ? -1 : 12 },
            },
          },
          { type: "message_delta", usage: { output_tokens: 10 } },
          { type: "message_stop" },
        ];
        return new Response(
          mode === "no-usage"
            ? ""
            : events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    await gateway.listen({ host: "127.0.0.1", port: 0 });
    try {
      // Match the socket bridge's HTTP client. Fetch blocks some ephemeral test ports.
      await new Promise((resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port: gateway.server.address().port,
            path: "/anthropic/v1/messages",
            method: "POST",
            headers: {
              "x-api-key": mode === "wrong-key" ? "invalid" : "temporary",
              authorization: "private",
            },
          },
          (res) => {
            res.once("error", reject);
            res.once("end", resolve);
            res.resume();
          },
        );
        req.once("error", reject);
        req.end(
          JSON.stringify({
            model: mode === "wrong-model" ? "other" : "deepseek-flash",
            stream: true,
            max_tokens: 500,
          }),
        );
      });
      if (mode === "ok" || mode === "retry") {
        gateway.check();
        NodeAssert.equal(state.spent, 281);
      } else NodeAssert.throws(() => gateway.check());
      NodeAssert.equal(
        calls,
        mode === "overloaded"
          ? 3
          : mode === "retry"
            ? 2
            : ["ok", "no-usage", "http-failure", "bad-usage"].includes(mode)
              ? 1
              : 0,
      );
    } finally {
      gateway.close();
    }
  }
});
