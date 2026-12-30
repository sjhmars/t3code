import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { marker, repo, cloneAt, prepare, inspect, snapshot, fromPatch } from "./merge.mjs";
import { mergeCatalog, testProblem } from "./resolve-conflicts.mjs";
import {
  destination,
  modeFor,
  settings,
  replayTarget,
  makeCommit,
  publishGit,
  checkTests,
} from "./sync.mjs";
import { integrate } from "./worker.mjs";
import { budgetLimit, formatCny, inputRate, meter } from "./meter.mjs";
import { completed, containerArgs } from "./headless.mjs";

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
    const plan = candidate(f);
    NodeAssert.equal(plan.review.size, 0);
    NodeAssert.equal(destination(plan, "auto"), "main");
    NodeAssert.throws(() => destination(plan, "dry-run"), /preview/);
    NodeAssert.match(destination(plan, "review"), /^t1-sync\//);
    NodeAssert.equal(
      destination({ ...plan, review: new Set(["package.json"]) }, "auto"),
      destination(plan, "review"),
    );
    const commit = makeCommit(f.db, plan);
    NodeAssert.equal(commit, makeCommit(f.db, plan));
    NodeAssert.equal(f.git(["show", "-s", "--format=%P", commit]), f.h);
    NodeAssert.equal(prepare(f.db, commit, f.u).base, f.u);
    const remote = NodePath.join(f.dir, "remote.git");
    f.git(["init", "--bare", "-q", remote]);
    f.git(["push", remote, f.h + ":refs/heads/main"]);
    publishGit(f.db, plan, commit, remote, "t1-sync/test", {});
    publishGit(f.db, plan, commit, remote, "t1-sync/test", {});
    publishGit(f.db, plan, commit, remote, "main", {});
    NodeAssert.throws(() => publishGit(f.db, plan, commit, remote, "main", {}), /advanced/);
  },
);

function candidate(f, modify = () => {}) {
  const path = NodeFS.mkdtempSync(NodePath.join(f.dir, "isolated-"));
  const db = cloneAt(f.dir, path, f.h);
  const result = prepare(db, f.h, f.u);
  modify(path, db, result);
  const { tree, patch } = snapshot(f.db, path, f.h, f.u, NodePath.join(f.dir, "private.index"));
  return {
    ...fromPatch(f.db, f.h, f.u, tree, patch, NodePath.join(f.dir, "replay.index"), policy),
    patch,
  };
}
NodeTest.test(
  "schedule honors configuration, dry runs require explicit AI opt-in, probe never publishes",
  () => {
    const common = { CONFIGURED_MODE: "auto", AI_ENABLED: "true" };
    NodeAssert.deepEqual(settings({ ...common, GITHUB_EVENT_NAME: "schedule" }), {
      mode: "auto",
      ai: true,
      probeOnly: false,
    });
    NodeAssert.equal(settings({ ...common, REQUESTED_MODE: "dry-run" }).ai, false);
    NodeAssert.equal(
      settings({ ...common, REQUESTED_MODE: "dry-run", ALLOW_DRY_AI: "true" }).ai,
      true,
    );
    NodeAssert.equal(
      settings({ ...common, CONFIGURED_MODE: "off", ALLOW_DRY_AI: "true" }).ai,
      false,
    );
    NodeAssert.throws(() => settings({ ...common, REQUESTED_MODE: "auto", PROBE: "true" }));
  },
);
NodeTest.test(
  "Git conflicts, new files and indirectly related tests round trip without upstream workflows",
  (t) => {
    const file = "app.ts",
      suite = "test/app.test.ts";
    const f = fixture(
      t,
      {
        [file]: "base\n",
        [workflow]: "official\n",
        [suite]: "it('identity',()=>expect(name).toBe('T3'))\n",
      },
      { [file]: "T1\n", [workflow]: null },
      {
        "extra.txt": "upstream\n",
        [file]: "T3\n",
        [workflow]: "new\n",
        ".github/workflows/new.yml": "x\n",
      },
    );
    const plan = candidate(f, (path, db, { conflicts }) => {
      NodeAssert.deepEqual(conflicts, [file]);
      NodeAssert.match(NodeFS.readFileSync(NodePath.join(path, file), "utf8"), /<<<<<<< HEAD/);
      NodeAssert.equal(db.git(["show", "t3-upstream:" + file]), "T3");
      NodeAssert.equal(db.git(["show", "t1-before:" + file]), "T1");
      NodeFS.writeFileSync(NodePath.join(path, file), "merged\n");
      NodeFS.writeFileSync(
        NodePath.join(path, suite),
        "it('identity',()=>expect(name).toBe('T1'))\n",
      );
      NodeFS.writeFileSync(NodePath.join(path, "new.ts"), "export {};\n");
      db.git(["add", file]);
    });
    NodeAssert.equal(
      f.git(["show", plan.tree + ":" + suite]),
      "it('identity',()=>expect(name).toBe('T1'))",
    );
    NodeAssert.equal(f.git(["show", plan.tree + ":extra.txt"]), "upstream");
    NodeAssert.equal(f.git(["show", plan.tree + ":new.ts"]), "export {};");
    NodeAssert.equal(f.git(["ls-tree", plan.tree, ".github/workflows"]), "");
    NodeAssert.throws(
      () => fromPatch(f.db, f.h, f.u, f.h, plan.patch, NodePath.join(f.dir, "bad.index"), policy),
      /tested tree/,
    );
    NodeAssert.throws(
      () => inspect(f.db, f.h, f.u, plan.tree, { tests: ["missing.ts"] }),
      /Required suite/,
    );
  },
);
NodeTest.test(
  "a malicious worker cannot publish its Git metadata or change protected files",
  (t) => {
    const f = fixture(t, { [workflow]: "protected\n" }, {}, { new: "upstream" });
    NodeAssert.throws(
      () =>
        candidate(f, (dir, db) => {
          db.git(["config", "core.fsmonitor", "not-a-command"]);
          NodeFS.writeFileSync(NodePath.join(dir, workflow), "bad\n");
        }),
      /Protected/,
    );
  },
);
NodeTest.test(
  "an unchanged upstream fixture is allowed, newly introduced credentials stop publication",
  (t) => {
    const value = 'const password = "sample-value-in-upstream";\n';
    const f = fixture(t, {}, {}, { "fixture.ts": value });
    const plan = candidate(f);
    NodeAssert.equal(f.git(["show", plan.tree + ":fixture.ts"]), value.trim());
    NodeAssert.throws(
      () =>
        candidate(f, (dir) =>
          NodeFS.writeFileSync(
            NodePath.join(dir, "fixture.ts"),
            value.replace("upstream", "worker"),
          ),
        ),
      /possible credentials/,
    );
  },
);
NodeTest.test("upstream cannot revive telemetry, including a modify/delete conflict", (t) => {
  const path = "apps/server/src/telemetry/FeatureUsage.ts";
  const f = fixture(t, { [path]: "initial\n" }, { [path]: null }, { [path]: "changed\n" });
  const p = candidate(f);
  NodeAssert.equal(f.git(["ls-tree", p.tree, path]), "");
});
NodeTest.test("test changes retain cases, assertions and skip status", () => {
  const source = "it('active',()=>expect(value).toBe(1))";
  const info = { local: source, base: source, upstream: source };
  for (const s of [
    "",
    source.replace("it(", "it.skip("),
    source.replace("active", "removed"),
    "it('active',()=>{})",
    source.replace("value).toBe(1)", "true).toBe(true)"),
  ])
    NodeAssert.ok(testProblem(info, s));
});
NodeTest.test(
  "one working copy survives failures, uses the same log path and stops on success",
  async () => {
    const prompts = [];
    let setups = 0,
      attempt = 0;
    const options = {
      head: "base",
      conflicts: ["x.ts"],
      ask: async (p) => prompts.push(p),
      setup: () => setups++,
      report: () => {},
      capture: () => ({ tree: String(++attempt) }),
      validate: ({ tree }) => tree === "3",
    };
    NodeAssert.equal((await integrate(options)).tree, "3");
    NodeAssert.equal(setups, 1);
    NodeAssert.equal(prompts.length, 3);
    NodeAssert.match(prompts[1], /\/context\/verify.log/);
    await NodeAssert.rejects(integrate({ ...options, ask: undefined }), /require AI/);
    await NodeAssert.rejects(
      integrate({ ...options, capture: () => ({ tree: "same" }) }),
      /No progress/,
    );
    await NodeAssert.rejects(
      integrate({
        ...options,
        ask: () => {
          throw Error("budget");
        },
      }),
      /budget/,
    );
    NodeAssert.equal(
      (await integrate({ ...options, conflicts: [], ask: undefined, validate: () => true })).tree,
      "4",
    );
  },
);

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

const fresh = () => ({ spent: 0 });
NodeTest.test("only the networkless agent is eligible for the model gateway", () => {
  const args = (role) => containerArgs("/tmp/t1", "/tmp/t1/work", role, "1001:1001");
  NodeAssert.ok(args("agent").includes("--network=none"));
  for (const role of ["install", "verify"]) {
    const flags = args(role);
    NodeAssert.ok(!flags.includes("--network=none"));
    NodeAssert.doesNotMatch(flags.join(" "), /model\.sock|gateway|GITHUB_|DEEPSEEK_|docker\.sock/);
  }
  NodeAssert.throws(() => args("unknown"));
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
  "gateway stops on the crossing response even at completion, not at equality",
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
