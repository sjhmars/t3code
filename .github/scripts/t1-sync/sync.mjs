import * as NodeFS from "node:fs";
import { cloneAt, fromPatch, marker, official, prepare, repo, sha } from "./merge.mjs";
import * as NodePath from "node:path";
import { checks } from "./resolve-conflicts.mjs";
import { runWorker } from "./worker.mjs";
import { probe, temporary } from "./headless.mjs";
import { formatCny } from "./meter.mjs";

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
export function replayTarget(db, tip, request, event, mode, probe) {
  if (!request) return tip;
  if (event !== "workflow_dispatch" || mode !== "dry-run" || probe || !sha.test(request))
    throw new Error("Replay requires a full upstream SHA in a manual non-probe dry-run");
  db.git(["merge-base", "--is-ancestor", request, tip]);
  return request;
}

export function makeCommit(db, plan) {
  if (!sha.test(plan.tree)) throw new Error("Incomplete candidate");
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

export function destination(plan, mode) {
  if (mode !== "review" && mode !== "auto") throw new Error("No publication in preview mode");
  return mode === "auto" && plan.review.size === 0 ? "main" : "t1-sync/" + plan.tree.slice(0, 20);
}
async function publish(db, plan, mode) {
  if (!env.GH_TOKEN || !["review", "auto"].includes(mode) || plan.tree !== env.TESTED_TREE)
    throw new Error("Untested tree or unauthorized mode");
  const commit = makeCommit(db, plan);
  const branch = destination(plan, mode);
  const auth = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0:
      "Authorization: Basic " + Buffer.from("x-access-token:" + env.GH_TOKEN).toString("base64"),
  };
  publishGit(db, plan, commit, origin, branch, auth);
  summary("已推送 `" + branch + "` · `" + commit + "`");
  if (branch === "main") return;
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
        "\n\n[View checks](https://github.com/" +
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
export function settings(e) {
  const scheduled = e.GITHUB_EVENT_NAME === "schedule";
  const mode = modeFor(e.CONFIGURED_MODE, scheduled ? "auto" : e.REQUESTED_MODE);
  const ai =
    e.AI_ENABLED === "true" && (mode !== "dry-run" || (!scheduled && e.ALLOW_DRY_AI === "true"));
  const probeOnly = !scheduled && e.PROBE === "true";
  if (probeOnly && (!ai || mode !== "dry-run" || e.REPLAY_UPSTREAM))
    throw new Error("Probe requires an explicitly authorized dry run without replay");
  return { mode, ai: ai && mode !== "off", probeOnly };
}

async function runWorkflow(command) {
  if (command === "check-tests") {
    const report = JSON.parse(NodeFS.readFileSync(process.argv[3], "utf8"));
    checkTests(report);
    console.log("T1 tests passed:", report.numPassedTests);
    return;
  }
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_REF !== "refs/heads/main" ||
    !["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME)
  )
    throw new Error("Wrong sync context");
  const { mode, ai, probeOnly } = settings(env);
  if (mode === "off") {
    summary("同步已暂停");
    return;
  }
  const db = repo(process.cwd());
  const head = db.git(["rev-parse", "HEAD"]);
  if (head !== env.GITHUB_SHA) throw new Error("Wrong trusted checkout");
  const patch = NodePath.join(env.RUNNER_TEMP, "candidate.patch");
  if (command === "run" && probeOnly) {
    const spent = await probe();
    summary("合成探针通过，估算 " + formatCny(spent) + " 元。");
    return;
  }
  const publishing = command === "publish";
  if (
    publishing &&
    (mode === "dry-run" ||
      probeOnly ||
      env.REPLAY_UPSTREAM ||
      !sha.test(env.UPSTREAM) ||
      !sha.test(env.TESTED_TREE))
  )
    throw new Error("Not a publishable run");
  if (command !== "plan" && command !== "run" && !publishing)
    throw new Error("Unknown sync command");
  if (command === "plan" && probeOnly) {
    output("target", "probe");
    output("ai", "true");
    return;
  }
  if (command !== "plan" && !sha.test(env.UPSTREAM)) throw new Error("Missing pinned upstream");
  db.git([
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    official,
    command === "plan" ? "refs/heads/main" : env.UPSTREAM,
  ]);
  const tip = db.git(["rev-parse", "FETCH_HEAD"]);
  const upstream = replayTarget(
    db,
    tip,
    env.REPLAY_UPSTREAM,
    env.GITHUB_EVENT_NAME,
    mode,
    probeOnly,
  );
  if (command !== "plan" && upstream !== env.UPSTREAM) throw new Error("Upstream changed");
  const base = db.git(["show", head + ":" + marker]);
  if (!sha.test(base)) throw new Error("Invalid sync marker");
  db.git(["merge-base", "--is-ancestor", base, upstream]);
  if (command === "plan") {
    summary("## T1 · " + mode + "\n上游 " + base + " → " + upstream);
    if (base === upstream) {
      summary("没有更新。");
      return;
    }
    output("target", upstream);
    output("ai", String(ai));
    return;
  }
  if (base === upstream) throw new Error("Already synchronized");
  if (publishing) {
    const plan = fromPatch(
      db,
      head,
      upstream,
      env.TESTED_TREE,
      NodeFS.readFileSync(patch),
      NodePath.join(env.RUNNER_TEMP, "publish.index"),
    );
    return publish(db, plan, mode);
  }
  const root = temporary();
  const state = { spent: 0 };
  try {
    const worker = cloneAt(db.cwd, root + "/work", head);
    // A local clone copies objects but only advertised refs are guaranteed to survive.
    worker.git(["fetch", "--no-tags", "origin", upstream]);
    const { conflicts } = prepare(worker, head, upstream);
    summary(
      "Git 冲突文件 " + conflicts.length + "，" + (ai ? "允许 DSH 自主修复" : "本次未授权 AI"),
    );
    const report = (line) => {
      console.log(line);
      summary(line);
    };
    const candidate = await runWorker({
      root,
      db,
      head,
      upstream,
      conflicts,
      ai,
      state,
      report,
      makeCommit,
    });
    const verified = fromPatch(
      db,
      head,
      upstream,
      candidate.tree,
      candidate.patch,
      root + "/replay.index",
    );
    report("验证通过。需审核项 " + verified.review.size + "。");
    if (mode === "dry-run") {
      summary("预演完成，未写入仓库。");
      return;
    }
    NodeFS.writeFileSync(patch, candidate.patch);
    output("tree", verified.tree);
    output("upstream", upstream);
  } finally {
    summary("本次 API 用量累计估算 " + formatCny(state.spent) + " 元。");
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  runWorkflow(process.argv[2]).catch((error) => {
    const reason = String(error.message)
      .replace(/[^a-zA-Z0-9\u4e00-\u9fff /().:_-]/g, " ")
      .slice(0, 260);
    console.error("T1 Sync: " + reason);
    if (env.GITHUB_STEP_SUMMARY) summary("同步停止 · " + reason);
    process.exitCode = 1;
  });
}
