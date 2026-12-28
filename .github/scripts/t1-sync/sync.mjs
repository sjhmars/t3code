import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { assemble, marker, official, repo, sha } from "./merge.mjs";
import {
  askDeepSeek,
  auditTask,
  digest,
  checks,
  repairTask,
  pack,
  unpack,
} from "./resolve-conflicts.mjs";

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
  if (plan.pending.size) {
    summary("\n### 待 AI 合并的文件\n");
    for (const q of plan.pending.values())
      summary("- `" + display(q.path) + "` · " + q.blocks.length + " 处");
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
  const direct = mode === "auto" && !plan.review.size;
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
export async function runWorkflow(command) {
  if (command === "diagnose") {
    const data = NodeFS.readFileSync(process.argv[3], "utf8").replace(/\x1b\[[0-9;]*m/g, "");
    const diagnostic = data
      .split("\n")
      .filter((l) => /error|fail|expected|actual|apps\/|packages\/|scripts\/|\.tsx?[:(]/i.test(l))
      .map((l) => l.slice(0, 500))
      .join("\n")
      .slice(0, 10000);
    if (!diagnostic.trim()) throw new Error("No useful diagnostics for AI repair");
    output("diagnostic", pack(diagnostic));
    summary("验证失败，准备针对本次变更进行局部修复。");
    return;
  }
  if (command === "check-tests") {
    const results = JSON.parse(NodeFS.readFileSync(process.argv[3], "utf8"));
    checkTests(results);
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
  if (head !== env.GITHUB_SHA) throw new Error("Wrong trusted checkout");
  const scheduled = env.GITHUB_EVENT_NAME === "schedule";
  const mode = modeFor(env.CONFIGURED_MODE, scheduled ? "auto" : env.REQUESTED_MODE);
  const ai =
    env.AI_ENABLED === "true" &&
    (mode !== "dry-run" || (!scheduled && env.ALLOW_DRY_AI === "true"));
  if (mode === "off") {
    summary("同步已暂停。");
    return;
  }
  const probe = env.PROBE === "true" && !scheduled;
  if (probe) {
    if (!ai || mode !== "dry-run") throw new Error("Probe requires explicit dry-run AI permission");
    if (command === "plan") {
      output("upstream", "probe");
      output("solve", "true");
      summary("只测试合成代码，不发布。");
    } else if (command === "ai") {
      await askDeepSeek(
        {
          kind: "merge",
          path: "demo.ts",
          blocks: [
            { base: "const n = 1;", local: "const n = 2;", upstream: "export const n = 1;" },
          ],
        },
        { spent: 0 },
        options(),
      );
      summary("已收到有效的 DeepSeek 测试响应。");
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
  const upstream = db.git(["rev-parse", "FETCH_HEAD"]);
  if (!sha.test(upstream) || (!planning && upstream !== env.UPSTREAM))
    throw new Error("Wrong upstream");
  const state = env.STATE ? unpack(env.STATE) : { answers: {}, repairs: [], spent: 0 };
  if (command !== "plan" && !ai && (state.repairs.length || Object.keys(state.answers).length))
    throw new Error("AI state not authorized");
  const plan = assemble(db, head, upstream, state);
  if (command !== "ai") report(plan, mode);
  if (planning) {
    if (plan.base === upstream) return;
    if (plan.blocked.length || (plan.pending.size && !ai)) {
      summary("本轮不写入，需人工处理或开启 AI。");
      if (mode !== "dry-run") throw new Error("Manual intervention required");
      console.log("::warning::Manual conflicts remain. See summary.");
      return;
    }
    output("mode", mode);
    output("upstream", upstream);
    output("solve", String(plan.pending.size > 0));
    output("ai", String(ai));
    return;
  }
  if (command === "ai") {
    if (!ai || plan.blocked.length) throw new Error("AI disabled or blocked");
    const config = options();
    if (env.CHECKPOINT && !env.DIAGNOSTIC && plan.pending.size) {
      config.cache = openCheckpoint(env.CHECKPOINT, config.key, head, config.log);
    }
    try {
      await solve(db, plan, state, env.DIAGNOSTIC ? unpack(env.DIAGNOSTIC) : "", config);
    } finally {
      summary("本轮累计估算费用约 " + (state.spent / 1e6).toFixed(4) + " 元。");
    }
    output("state", pack(state));
    return;
  }
  if (!plan.tree || plan.blocked.length || plan.pending.size)
    throw new Error("Incomplete candidate");
  if (command === "verify") {
    const commit = makeCommit(db, plan);
    db.git(["checkout", "--detach", "--quiet", commit]);
    if (db.git(["rev-parse", "HEAD^{tree}"]) !== plan.tree)
      throw new Error("Candidate checkout mismatch");
    output("tree", plan.tree);
    return;
  }
  if (command === "audit") {
    if (!ai) throw new Error("AI audit disabled");
    try {
      await audit(db, plan, state, env.TESTED_TREE, Number(env.PASSED), options());
      output("tree", plan.tree);
    } finally {
      summary("含复核累计估算费用约 " + (state.spent / 1e6).toFixed(4) + " 元。");
    }
    return;
  }
  if (command === "publish" && ai && env.AUDITED_TREE !== plan.tree)
    throw new Error("Candidate not approved by final review");
  if (command !== "publish") throw new Error("Invalid sync command");
  await publish(db, plan, mode);
}

// GitHub caches can be restored outside the privileged job. Store only authenticated
// ciphertext, scoped to the trusted revision and credential. Ignore stale/corrupt data.
export function openCheckpoint(path, key, head, log) {
  const secret = NodeCrypto.hkdfSync("sha256", key, head, "T1 merge responses v1", 32);
  const answers = new Map();
  if (NodeFS.existsSync(path)) {
    try {
      const bytes = NodeFS.readFileSync(path);
      const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", secret, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      const payload = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
      for (const [id, answer] of JSON.parse(payload.toString("utf8"))) answers.set(id, answer);
    } catch {
      answers.clear();
      log("忽略无法验证的合并缓存。");
    }
  }
  return {
    get: (id) => answers.get(id),
    set(id, answer) {
      answers.set(id, answer);
      const iv = NodeCrypto.randomBytes(12);
      const cipher = NodeCrypto.createCipheriv("aes-256-gcm", secret, iv);
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify([...answers])),
        cipher.final(),
      ]);
      NodeFS.writeFileSync(path, Buffer.concat([iv, cipher.getAuthTag(), ciphertext]), {
        mode: 0o600,
      });
    },
  };
}

function options() {
  const key = env.DEEPSEEK_API_KEY;
  if (!key) throw new Error("Missing DEEPSEEK_API_KEY in t1-sync-ai");
  return {
    key,
    log: (line) => {
      console.log(line);
      summary(line);
    },
    model: env.MODEL || "deepseek-flash",
    budget: Number(env.BUDGET || 5),
  };
}

export async function audit(db, plan, state, testedTree, passed, config) {
  if (!plan.tree || plan.tree !== testedTree || plan.blocked.length || plan.pending.size)
    throw new Error("Review requires the tested tree");
  const task = auditTask(db, plan, state, passed);
  config.log?.(
    "桌面构建、国际化和变更检查通过，T1 测试通过 " +
      passed +
      " 项。发送 " +
      task.patches.length +
      " 份差异片段，省略 " +
      task.omitted +
      " 个路径。",
  );
  const result = await askDeepSeek(task, state, config);
  if (!result.pass) {
    config.log?.("AI 复核未通过，停止发布。" + result.reason);
    throw new Error("Final functional review requires attention");
  }
  config.log?.("AI 复核通过，所查差异中未发现明确功能回归。");
}

export async function solve(db, plan, state, diagnostic, config) {
  if (diagnostic) {
    if (!plan.tree || state.repairs.length >= 3) throw new Error("Repair limit or no candidate");
    const task = repairTask(db, plan, diagnostic);
    config.log?.("修复 `" + display(task.path) + "`");
    const edit = await askDeepSeek(task, state, config);
    state.repairs.push({ path: task.path, ...edit });
  } else {
    for (const [id, task] of plan.pending) {
      config.log?.("合并 `" + display(task.path) + "`");
      state.answers[id] = await askDeepSeek(task, state, config);
      (state.resolved ??= []).push(task.path);
    }
  }
}

if (import.meta.main) {
  runWorkflow(process.argv[2]).catch((error) => {
    const reason = String(error.message)
      .replace(/[^A-Za-z0-9 /().:_-]/g, " ")
      .slice(0, 160);
    console.error("T1 Sync: " + reason);
    summary("**同步停止** · " + reason);
    process.exitCode = 1;
  });
}
