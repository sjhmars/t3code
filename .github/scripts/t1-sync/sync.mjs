import * as NodeFS from "node:fs";
import { assemble, marker, missingKeys, official, repo, restoreCatalogs, sha } from "./merge.mjs";
import * as NodePath from "node:path";
import { digest, checks, clean, pack, unpack } from "./resolve-conflicts.mjs";
import { repair, audit } from "./candidate.mjs";
import { probe } from "./headless.mjs";
import { formatCny } from "./meter.mjs";
import { verificationTests } from "./test-policy.mjs";

const env = process.env;
const repository = "sjhmars/t3code";
const origin = "https://github.com/" + repository + ".git";
const modes = ["off", "dry-run", "review", "auto"];
const summary = (line) => NodeFS.appendFileSync(env.GITHUB_STEP_SUMMARY, line + "\n");
const output = (key, value) => {
  if (!/^[a-zA-Z0-9+/=_-]*$/.test(String(value))) throw new Error("Invalid job output");
  NodeFS.appendFileSync(env.GITHUB_OUTPUT, key + "=" + value + "\n");
};
export function modeFor(setting, request) {
  const level = (choice) => (modes.includes(choice) ? modes.indexOf(choice) : 1);
  return modes[Math.min(level(setting), level(request))];
}
const display = (file) => file.replace(/[^a-zA-Z0-9 ._/-]/g, "?").slice(0, 210);

export function replayTarget(db, tip, request, event, mode, probe) {
  if (!request) return tip;
  if (event !== "workflow_dispatch" || mode !== "dry-run" || probe || !sha.test(request))
    throw new Error("Replay requires a full upstream SHA in a manual non-probe dry-run");
  db.git(["merge-base", "--is-ancestor", request, tip]);
  return request;
}

function report(plan, mode) {
  summary("## T1 上游同步 · " + mode);
  summary("- T1 起点 `" + plan.head + "`");
  summary("- 已同步 `" + plan.base + "`");
  summary(
    "- 上游目标 [`" +
      plan.upstream +
      "`](https://github.com/pingdotgg/t3code/commit/" +
      plan.upstream +
      ")",
  );
  summary(
    "- 需处理路径 " +
      plan.changes +
      "，双方改动已合并 " +
      plan.merged.length +
      "，待 AI 判断 " +
      plan.pending.size +
      "，阻塞项 " +
      plan.blocked.length +
      "，需审核 " +
      plan.review.size,
  );
  if (plan.base === plan.upstream) summary("没有新的上游提交。");
  for (const path of plan.workflowEntries)
    summary("- Knip 已登记上游工作流的独立脚本 `" + display(path) + "`");
  if (plan.adaptedShipIt) summary("- macOS 更新测试使用 T1 的 DESKTOP_APP_ID 定位 ShipIt 缓存。");
  if (plan.tests.size) {
    summary("\n### 与 T1 功能一同合并和复核的测试\n");
    for (const path of plan.tests.keys()) summary("- `" + display(path) + "`");
  }
  if (plan.pending.size) {
    summary("\n### 待 AI 合并的文件\n");
    for (const q of plan.pending.values()) summary("- `" + display(q.path) + "` · 三方冲突");
  }
  if (plan.blocked.length) {
    summary("\n### 需人工处理，未推送任何代码\n");
    for (const item of plan.blocked.slice(0, 150))
      summary("- `" + display(item.path) + "` · " + item.reason);
    if (plan.blocked.length > 150) summary("其余 " + (plan.blocked.length - 150) + " 项省略。");
  }
  if (plan.review.size) {
    summary("\n### 敏感改动，即使测试通过也只允许草稿 PR\n");
    for (const file of Array.from(plan.review).slice(0, 25)) summary("- `" + display(file) + "`");
  }
  if (plan.tree) summary("\n候选树 `" + plan.tree + "`");
}

export function makeCommit(db, plan) {
  if (!plan.tree || plan.blocked.length || plan.pending.size || !sha.test(plan.tree))
    throw new Error("Incomplete candidate");
  const date = db.git(["show", "-s", "--format=%cI", plan.upstream]);
  const metadata = {};
  for (const who of ["AUTHOR", "COMMITTER"]) {
    metadata["GIT_" + who + "_NAME"] = "github-actions[bot]";
    metadata["GIT_" + who + "_EMAIL"] = "41898282+github-actions[bot]@users.noreply.github.com";
    metadata["GIT_" + who + "_DATE"] = date;
  }
  return db.git(
    [
      "commit-tree",
      plan.tree,
      "-p",
      plan.head,
      "-m",
      "chore: sync pingdotgg/t3code at " + plan.upstream.slice(0, 12) + " without workflows",
    ],
    { env: metadata },
  );
}

async function github(endpoint, body) {
  const response = await fetch("https://api.github.com/repos/" + repository + endpoint, {
    redirect: "error",
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + env.GH_TOKEN,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error("GitHub HTTP " + response.status + " (check branch or draft PR permissions)");
  return response.json();
}
export function publishGit(db, plan, commit, remote, branch, auth) {
  const ref = "refs/heads/" + branch;
  const lookup = (name) =>
    db.git(["ls-remote", remote, "refs/heads/" + name], { env: auth }).split(/\s/)[0];
  if (lookup("main") !== plan.head) throw new Error("main advanced, rerun on main");
  const existing = lookup(branch);
  if (branch !== "main" && existing && existing !== commit)
    throw new Error("Review branch has other commits");
  if (existing !== commit) db.git(["push", remote, commit + ":" + ref], { env: auth });
  if (lookup(branch) !== commit || db.git(["show", commit + ":" + marker]) !== plan.upstream)
    throw new Error("Verify remote commit before retrying");
}

async function publish(db, plan, mode) {
  if (!env.GH_TOKEN || !["review", "auto"].includes(mode) || plan.tree !== env.TESTED_TREE)
    throw new Error("Untested tree or unauthorized mode");
  const commit = makeCommit(db, plan);
  const direct = canPushMain(plan, mode, env.AUDITED_TREE);
  const branch = direct
    ? "main"
    : "t1-sync/" + digest([plan.head, plan.upstream, plan.tree]).slice(0, 20);
  const auth = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0:
      "Authorization: Basic " + Buffer.from("x-access-token:" + env.GH_TOKEN).toString("base64"),
  };
  publishGit(db, plan, commit, origin, branch, auth);
  summary("已推送 `" + branch + "` · `" + commit + "`");
  if (direct) return;
  summary(
    "[如没有自动创建 PR，可手动创建](https://github.com/" +
      repository +
      "/compare/main..." +
      branch +
      ")",
  );
  const found = await github("/pulls?state=all&head=sjhmars:" + branch + "&base=main");
  const pr =
    found[0] ??
    (await github("/pulls", {
      head: branch,
      base: "main",
      draft: true,
      title: "chore: review T1 upstream sync " + plan.upstream.slice(0, 12),
      body:
        "T1 sync from " +
        plan.base +
        " to " +
        plan.upstream +
        ".\n\nTested tree: " +
        plan.tree +
        "\n\n[Review checks and protected paths](https://github.com/" +
        repository +
        "/actions/runs/" +
        env.GITHUB_RUN_ID +
        "). No automatic approval.",
    }));
  summary(
    "[PR #" +
      pr.number +
      "](https://github.com/" +
      repository +
      "/pull/" +
      pr.number +
      ") · " +
      pr.state,
  );
}

export function canPushMain(plan, mode, audited) {
  return (
    mode === "auto" &&
    !!plan.tree &&
    !plan.pending.size &&
    !plan.blocked.length &&
    !plan.review.size &&
    (!plan.changedTests.size || audited === plan.tree)
  );
}

export function checkTests(report, expected = checks.tests) {
  if (!report.success || !report.numPassedTests || report.numFailedTests)
    throw new Error("Failed T1 tests");
  for (const path of expected) {
    const suite = report.testResults.find((s) => s.name.replaceAll("\\", "/").endsWith("/" + path));
    if (suite?.status !== "passed" || !suite.assertionResults.length)
      throw new Error("Missing or failed T1 tests in " + path);
    // VCS suites include platform- and Git-version-specific skips. The T1 checks must run.
    const required = checks.requiredVcsTests[path];
    const passed = required
      ? required.every((title) =>
          suite.assertionResults.some((t) => t.title === title && t.status === "passed"),
        )
      : suite.assertionResults.every((t) => t.status === "passed");
    if (!passed) throw new Error("Skipped T1 tests in " + path);
  }
}
// Keep the failure report ahead of runner chatter. Vitest prints the suite and
// assertion diff far below the first ×, often after thousands of passing tests.
export function failureDetails(data) {
  const lines = data.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").split(/\r?\n/);
  const headline = new Set();
  const context = new Set();
  const other = new Set();
  for (const [i, line] of lines.entries()) {
    if (
      /^\s*(?:FAIL\b|TIMEOUT\b|❯\s+.*(?:\.test\.|\.spec\.)|[×✗]\s|Unused (?:files|dependencies)|\.github\/scripts\/|\w*Error:|(?:[-+]\s*)?(?:Expected|Received|Actual)\b)/i.test(
        line,
      )
    ) {
      headline.add(line.slice(0, 800));
      for (const near of lines.slice(Math.max(0, i - 1), i + 13))
        if (near.trim()) context.add(near.slice(0, 800));
    } else if (/error\b|failed|\.([cm]?[jt]sx?)[:(]\d+|^(?:apps|packages|scripts)\//i.test(line)) {
      other.add(line.slice(0, 500));
    }
  }
  const fallback = [...other].join("\n").slice(-8000);
  return [...new Set([...headline, ...context, fallback])].join("\n").trim().slice(0, 24000);
}

export async function runWorkflow(command) {
  if (command === "diagnose" || command === "show-failures") {
    const diagnostic = failureDetails(NodeFS.readFileSync(process.argv[3], "utf8"));
    if (!diagnostic.trim()) throw new Error("No useful diagnostics for AI repair");
    if (!clean(diagnostic)) throw new Error("Sensitive diagnostic withheld");
    if (command === "show-failures") {
      // Prefix every line so test output cannot issue workflow commands.
      for (const line of diagnostic.split("\n")) console.log("  | " + line);
      return;
    }
    output("diagnostic", pack(diagnostic));
    summary("验证失败，准备针对本次变更进行局部修复。");
    return;
  }
  if (command === "check-tests") {
    const results = JSON.parse(NodeFS.readFileSync(process.argv[3], "utf8"));
    const paths = NodeFS.readFileSync(NodePath.join(env.RUNNER_TEMP, "t1-tests.txt"), "utf8")
      .trim()
      .split("\n");
    checkTests(results, [...new Set([...checks.tests, ...paths])]);
    if (env.GITHUB_OUTPUT) output("passed", results.numPassedTests);
    return;
  }
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_REF !== "refs/heads/main" ||
    !sha.test(env.GITHUB_SHA)
  )
    throw new Error("Wrong repository or ref");
  const db = repo(process.cwd());
  const head = db.git(["rev-parse", "HEAD"]);
  if (command === "catalogs") {
    if (
      env.GITHUB_JOB !== "verify" ||
      !sha.test(env.UPSTREAM) ||
      db.git(["rev-parse", "HEAD^"]) !== env.GITHUB_SHA ||
      db.git(["rev-parse", "HEAD^{tree}"]) !== env.INITIAL_TREE ||
      db.git(["show", "HEAD:" + marker]) !== env.UPSTREAM
    )
      throw new Error("Expected isolated candidate checkout");
    const plan = {
      head: env.GITHUB_SHA,
      base: db.git(["show", env.GITHUB_SHA + ":" + marker]),
      upstream: env.UPSTREAM,
      tree: env.INITIAL_TREE,
      blocked: [],
      pending: new Map(),
    };
    const keys = missingKeys(db, plan.tree, (path) => NodeFS.readFileSync(path, "utf8"));
    restoreCatalogs(db, plan, keys);
    // Drop all generator output, then test only the deterministic commit.
    db.git([
      "restore",
      "--worktree",
      "--source=HEAD",
      "--",
      ...["web", "desktop", "mobile"].map((app) => "apps/" + app + "/src/i18n/translations"),
    ]);
    if (keys) {
      db.git(["checkout", "--detach", "--quiet", makeCommit(db, plan)]);
      summary("已从上游补回源码再次使用的翻译键 `" + keys + "`");
    }
    db.git(["diff", "--exit-code", "HEAD", "--"]);
    if (db.git(["rev-parse", "HEAD^{tree}"]) !== plan.tree)
      throw new Error("Restored candidate mismatch");
    output("catalogs", keys);
    output("tree", plan.tree);
    return;
  }
  if (head !== env.GITHUB_SHA) throw new Error("Wrong trusted checkout");
  const scheduled = env.GITHUB_EVENT_NAME === "schedule";
  const requested = modeFor(env.CONFIGURED_MODE, scheduled ? "auto" : env.REQUESTED_MODE);
  // Raise only after Linux probe, real dry run and publish rehearsal.
  const mode = modeFor(requested, "dry-run");
  if (requested !== mode) summary("Headless 上线保护已启用，本轮仅预演。");
  const ai =
    env.AI_ENABLED === "true" &&
    (mode !== "dry-run" || (!scheduled && env.ALLOW_DRY_AI === "true"));
  if (mode === "off") {
    summary("同步已暂停。");
    return;
  }
  const probing = env.PROBE === "true" && !scheduled;
  if (probing) {
    if (env.REPLAY_UPSTREAM)
      throw new Error("A synthetic probe cannot replay an upstream revision");
    if (!ai || mode !== "dry-run") throw new Error("Probe requires explicit dry-run AI permission");
    if (command === "plan") {
      output("upstream", "probe");
      output("solve", "true");
      summary("只测试合成代码，不发布。");
    } else if (command === "ai") {
      const spent = await probe();
      summary(
        "Headless 跨文件编辑和会话续接通过，按 API 用量估算费用 " + formatCny(spent) + " 元。",
      );
    } else throw new Error("Invalid probe command");
    return;
  }
  const planning = command === "plan";
  if (!planning && !sha.test(env.UPSTREAM)) throw new Error("Missing pinned upstream");
  db.git([
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    official,
    planning ? "refs/heads/main" : env.UPSTREAM,
  ]);
  const tip = db.git(["rev-parse", "FETCH_HEAD"]);
  const upstream = planning
    ? replayTarget(db, tip, env.REPLAY_UPSTREAM, env.GITHUB_EVENT_NAME, env.REQUESTED_MODE, probing)
    : tip;
  if (planning && env.REPLAY_UPSTREAM)
    summary("历史预演，仅验证指定提交。最新上游为 " + tip + "。");
  if (!sha.test(upstream) || (!planning && upstream !== env.UPSTREAM))
    throw new Error("Wrong upstream");
  const stateFile = NodePath.join(env.RUNNER_TEMP, "state.json");
  const state = env.STATE
    ? JSON.parse(NodeFS.readFileSync(stateFile, "utf8"))
    : { head, upstream, spent: 0, files: {}, repairs: 0, started: false };
  if (
    state.head !== head ||
    state.upstream !== upstream ||
    (env.STATE && digest(state) !== env.STATE)
  )
    throw new Error("Wrong agent state");
  if (!ai && env.STATE) throw new Error("AI state not authorized");
  const plan = assemble(db, head, upstream, state);
  if ((command === "audit" || command === "publish") && plan.tree)
    restoreCatalogs(db, plan, env.RESTORE_KEYS);
  if (command !== "ai") report(plan, mode);
  if (planning) {
    if (plan.base === upstream) return;
    if (plan.blocked.length || (plan.pending.size && !ai)) {
      summary("本轮不写入，需人工处理或开启 AI。");
      for (const item of plan.blocked.slice(0, 30))
        console.error("Blocked: " + display(item.path) + " - " + item.reason);
      if (plan.blocked.length || mode !== "dry-run" || env.ALLOW_DRY_AI === "true")
        throw new Error("Manual intervention required. No candidate was verified or published");
      console.log("::warning::Manual conflicts remain. See summary.");
      return;
    }
    output("mode", mode);
    output("upstream", upstream);
    output("solve", String(plan.pending.size > 0 || (ai && plan.tests.size > 0)));
    output("ai", String(ai));
    return;
  }
  if (command === "ai") {
    if (!ai || plan.blocked.length) throw new Error("AI disabled or blocked");
    try {
      await repair(db, plan, state, summary, env.DIAGNOSTIC ? unpack(env.DIAGNOSTIC) : "");
      const next = assemble(db, head, upstream, state);
      for (const item of next.blocked.slice(0, 30))
        summary("- " + display(item.path) + " · " + item.reason);
      if (next.blocked.length) throw new Error("Blocked candidate: " + next.blocked[0].reason);
      if (!next.tree || next.pending.size) throw new Error("Unresolved candidate");
      NodeFS.writeFileSync(stateFile, JSON.stringify(state));
      output("state", digest(state));
      output("remaining", String(state.repairs < 5));
    } finally {
      summary("合并和修复按 API 用量累计估算费用 " + formatCny(state.spent) + " 元。");
    }
    return;
  }
  if (!plan.tree || plan.blocked.length || plan.pending.size)
    throw new Error("Incomplete candidate");
  if (command === "verify") {
    const commit = makeCommit(db, plan);
    db.git(["checkout", "--detach", "--quiet", commit]);
    if (db.git(["rev-parse", "HEAD^{tree}"]) !== plan.tree)
      throw new Error("Candidate checkout mismatch");
    const paths = verificationTests(plan, state);
    NodeFS.writeFileSync(NodePath.join(env.RUNNER_TEMP, "t1-tests.txt"), paths.join("\n") + "\n");
    summary("专项验证包含 " + paths.length + " 个文件，覆盖固定用例和本轮 Agent 改过的测试。");
    output("tree", plan.tree);
    return;
  }
  if (command === "audit") {
    if (!ai) throw new Error("AI audit disabled");
    try {
      const result = await audit(db, plan, state, env.TESTED_TREE, Number(env.PASSED));
      summary(
        "只读复核通过，T1 测试 " +
          result.passed +
          " 项，提供 " +
          result.selected.length +
          " 份差异，省略 " +
          result.omitted +
          " 个路径。",
      );
      output("tree", plan.tree);
    } finally {
      summary("含复核按 API 用量累计估算费用 " + formatCny(state.spent) + " 元。");
    }
    return;
  }
  if (command === "publish" && ai && env.AUDITED_TREE !== plan.tree)
    throw new Error("Candidate not approved by final review");
  if (command !== "publish") throw new Error("Invalid sync command");
  await publish(db, plan, mode);
}

if (import.meta.main) {
  runWorkflow(process.argv[2]).catch((error) => {
    const reason = String(error.message)
      .replace(/[^A-Za-z0-9\u4e00-\u9fff /().:_-]/g, " ")
      .slice(0, 160);
    console.error("T1 Sync: " + reason);
    summary("**同步停止** · " + reason);
    process.exitCode = 1;
  });
}
