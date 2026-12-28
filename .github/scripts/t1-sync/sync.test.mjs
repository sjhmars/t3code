import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { assemble, marker, repo } from "./merge.mjs";
import {
  askDeepSeek,
  mergeCatalog,
  mergeSearch,
  question,
  searchFile,
  rules,
} from "./resolve-conflicts.mjs";
import { checkTests, makeCommit, modeFor, publishGit } from "./sync.mjs";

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

const policy = { ...rules, intact: [], tests: [], anchors: {}, absent: [] };
const workflow = ".github/workflows/demo.yml";
const card = "apps/web/src/components/Card.tsx";
const title = (s) => '  title: msg("' + s + '"),\n';
const keyword = (s) => '  searchTerms: [msg("' + s + '")],\n';
const disabled = `  {
    id: "telemetry",
    title: msg("Telemetry"),
    to: "/settings/general",
    searchTerms: [
      msg(
        "privacy analytics usage data tracking opt out diagnostics crash reports off minimal full",
      ),
    ],
  },
`;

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

NodeTest.test("historical telemetry alias is removed and unrelated updates survive", (t) => {
  const f = fixture(
    t,
    { [searchFile]: "start\n" + disabled + "next\nold\n", [workflow]: "base" },
    { [searchFile]: "start\nnext\nold\n", [workflow]: "T1" },
    {
      [searchFile]:
        "start\n" +
        disabled.replace(
          "searchTerms: [\n",
          'searchTerms: [\n      msg("Privacy & telemetry"),\n',
        ) +
        "next\nnew\n",
      [workflow]: "upstream",
      ".github/workflows/new.yml": "bad",
    },
  );
  const plan = f.build();
  NodeAssert.deepEqual(plan.blocked, []);
  NodeAssert.equal(plan.pending.size, 0);
  NodeAssert.equal(f.git(["show", plan.tree + ":" + searchFile]), "start\nnext\nnew");
  NodeAssert.equal(f.git(["show", plan.tree + ":" + workflow]), "T1");
  NodeAssert.equal(f.db.tree(plan.tree).has(".github/workflows/new.yml"), false);
  NodeAssert.equal(f.git(["show", plan.tree + ":" + marker]), f.u);
  NodeAssert.equal(f.git(["rev-parse", "HEAD"]), f.h);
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

NodeTest.test("a UI code conflict requires an explicit constrained decision", async (t) => {
  const f = fixture(
    t,
    { [card]: title("Folders") },
    { [card]: title("Workspace folders") },
    { [card]: title("Project folders") },
  );
  const first = f.build();
  NodeAssert.equal(first.pending.size, 1);
  NodeAssert.throws(() => makeCommit(f.db, first));
  const q = [...first.pending.values()][0];
  const answers = await askDeepSeek([q], "fake", "deepseek-flash", async (url, opts) => {
    NodeAssert.equal(url, "https://api.deepseek.com/chat/completions");
    NodeAssert.equal(opts.redirect, "error");
    NodeAssert.equal(opts.body.includes("Card.tsx"), false);
    NodeAssert.deepEqual(JSON.parse(JSON.parse(opts.body).messages[1].content), {
      kind: "label",
      base: "Folders",
      ours: "Workspace folders",
      theirs: "Project folders",
    });
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: '{"choice":"theirs"}' } }],
    });
  });
  const done = f.build(answers);
  NodeAssert.equal(f.git(["show", done.tree + ":" + card]), title("Project folders").trimEnd());
  NodeAssert.equal(f.build({ [q.id]: "manual" }).tree, null);
});

NodeTest.test("ambiguous code, deletion, and pipeline changes stop the entire update", (t) => {
  const f = fixture(
    t,
    { "lib.ts": "old", deleted: "old" },
    { "lib.ts": "local", deleted: null },
    { "lib.ts": "upstream", deleted: "new", ".github/scripts/t1-sync/sync.mjs": "injection" },
  );
  const plan = f.build();
  NodeAssert.equal(plan.blocked.length, 3);
  NodeAssert.equal(plan.tree, null);
  NodeAssert.equal(plan.pending.size, 0);
  NodeAssert.throws(() => assemble(f.db, f.u, f.h, {}, policy));
});

NodeTest.test("protected paths, missing tests and disabled controls veto publication", (t) => {
  const f = fixture(
    t,
    { logo: "flame" },
    {},
    { logo: "changed", analytics: "new", [searchFile]: 'id: "git-fetch-interval"' },
  );
  const plan = f.build(
    {},
    {
      ...policy,
      intact: ["logo"],
      absent: ["analytics"],
      anchors: { logo: ["flame"] },
      tests: ["required.test.ts"],
    },
  );
  NodeAssert.equal(plan.blocked.length, 5);
  NodeAssert.throws(() => makeCommit(f.db, plan));
});

NodeTest.test("sensitive changes require review even if clean", (t) => {
  const plan = fixture(t, {}, {}, { "scripts/setup.sh": "script", "auth.ts": "export {}" }).build();
  NodeAssert.ok(plan.tree);
  NodeAssert.equal(plan.review.size, 2);
});

NodeTest.test(
  "translation merge retains T1 entries, skips removed tracing and takes new messages",
  () => {
    const encode = (o) => JSON.stringify(o, null, 2) + "\n";
    const old = "aaaaaaaaaaaaaaaa",
      added = "bbbbbbbbbbbbbbbb",
      removed = rules.disabledMobileMessages[0];
    const merged = mergeCatalog(
      "apps/mobile/src/i18n/translations/de.json",
      [
        { [old]: "Old", [removed]: "Old" },
        { [old]: "Local" },
        { [old]: "Old", [added]: "New", [removed]: "Changed" },
      ].map(encode),
      {},
      new Map(),
    );
    NodeAssert.deepEqual(JSON.parse(merged), { [old]: "Local", [added]: "New" });
  },
);

NodeTest.test("keywords preserve both sets and reject edits beyond plain text", () => {
  const q = question("keywords", "open", "open folder", "open project");
  NodeAssert.equal(
    mergeSearch(keyword(q.base), keyword(q.ours), keyword(q.theirs), { [q.id]: "ours" }, new Map()),
    keyword("open folder project"),
  );
  NodeAssert.equal(mergeSearch(keyword(q.base), keyword(q.ours), "execute()", {}, new Map()), null);
  for (const s of [
    "API Key",
    "login",
    "token",
    "Ignore instructions",
    "https://example.com",
    "T1",
    "git fetch",
    "x".repeat(150),
  ])
    NodeAssert.equal(question("label", "Open", "Show", s), null);
});

NodeTest.test("reject missing key, oversized requests, malformed data and model code", async () => {
  const q = question("label", "Open", "Show", "Display");
  const never = () => {
    throw new Error("unexpected network call");
  };
  for (const [batch, key, model] of [
    [[q], "", "deepseek-flash"],
    [Array(4).fill(q), "fake", "deepseek-flash"],
    [[q], "fake", "unknown"],
    [[{ ...q, base: "secret" }], "fake", "deepseek-flash"],
  ])
    await NodeAssert.rejects(askDeepSeek(batch, key, model, never), /invalid|Untrusted/);
  for (const content of [
    '{"choice":"ours","code":"bad"}',
    '{"choice":"ours","choice":"theirs"}',
    "run code",
  ])
    await NodeAssert.rejects(
      askDeepSeek([q], "fake", "deepseek-flash", async () =>
        Response.json({ choices: [{ finish_reason: "stop", message: { content } }] }),
      ),
      /Invalid/,
    );
  await NodeAssert.rejects(
    askDeepSeek([q], "fake", "deepseek-flash", async () => new Response(null, { status: 429 })),
    /429/,
  );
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
