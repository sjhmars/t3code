import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { cloneAt, inspect, snapshot } from "./merge.mjs";
import { withAgent, containerArgs } from "./headless.mjs";

function docker(args, log, timeout) {
  const fd = NodeFS.openSync(log, "w");
  try {
    const p = NodeChildProcess.spawnSync("docker", args, { stdio: ["ignore", fd, fd], timeout });
    if (p.error) throw p.error;
    if (p.status === null || p.status >= 125) throw new Error("Worker failed: " + p.status);
    return p.status === 0;
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function tail(log) {
  const fd = NodeFS.openSync(log, "r");
  try {
    const size = NodeFS.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(6000, size));
    NodeFS.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    for (const line of buffer.toString().split("\n"))
      console.log("  | " + line.replace(/[\r\x1b]/g, ""));
  } finally {
    NodeFS.closeSync(fd);
  }
}

function install(root, work) {
  console.log("Installing locked project dependencies and Chromium");
  const log = root + "/context/install.log";
  const args = [
    ...containerArgs(root, work, "install"),
    "t1-worker",
    "/bin/bash",
    "-ec",
    "pnpm install --frozen-lockfile --store-dir=/store && node apps/web/node_modules/playwright/cli.js install chromium --only-shell",
  ];
  if (!docker(args, log, 30 * 60 * 1000)) {
    tail(log);
    throw new Error("Project setup failed. See installation log above");
  }
}

// A single Headless session owns all edits. The only feedback channel is the
// untouched command log, mounted read-only outside the source tree.
export async function integrate({ conflicts, ask, capture, validate, setup, head, report }) {
  let installed = false;
  const prompt =
    "将 t3-upstream 合进 T1。已执行 Git 三方合并，起点为 t1-before。查看 git status 和实际差异，保留双方功能，修复实现和相关测试。不要提交或推送。";
  const instructions =
    "直接运行针对性测试、vp run check <文件> 等命令自行排查和修复。完整验证由外部在干净副本执行。";
  if (conflicts.some((p) => /(^|\/)(package\.json|pnpm-.*\.yaml)$/.test(p))) {
    if (!ask) throw new Error("Manifest conflicts require AI");
    await ask(prompt + "先解决依赖清单冲突，暂未安装依赖。完成后我会安装并续接本会话。");
  }
  async function start() {
    if (!installed) await setup();
    installed = true;
  }
  if (conflicts.length) {
    if (!ask) throw new Error("Merge conflicts require AI");
    await start();
    await ask(prompt + instructions + " 检查所有未合并项，在工作区完成修改，不要求提交或暂存。");
  }
  const seen = new Set();
  while (true) {
    const candidate = await capture();
    if (seen.has(candidate.tree)) throw new Error("No progress: already tested this tree");
    seen.add(candidate.tree);
    report("验证版本 " + candidate.tree + "，第 " + seen.size + " 次");
    if (await validate(candidate)) return candidate;
    if (!ask) throw new Error("Validation failed with AI disabled");
    await start();
    await ask(
      prompt +
        instructions +
        " 上一次完整检查未通过。直接查阅 /context/verify.log 的完整原始输出，定位失败并自行复测。对比基线 " +
        head +
        "，不要改动检查规则。",
    );
  }
}

export async function runWorker({
  root,
  db,
  head,
  upstream,
  conflicts,
  ai,
  state,
  report,
  makeCommit,
}) {
  const work = root + "/work";
  NodeFS.mkdirSync(root + "/store");
  const log = root + "/context/verify.log";
  const cycle = (ask) =>
    integrate({
      head,
      conflicts,
      ask,
      report,
      setup: () => install(root, work),
      capture: () => snapshot(db, work, head, upstream, root + "/candidate.index"),
      validate: (candidate) => {
        // The runner's trusted checkout and object database never enter either container.
        let checked;
        try {
          checked = inspect(db, head, upstream, candidate.tree);
        } catch (error) {
          // A correctable unfinished merge goes back to the existing session.
          if (
            !/^(?:Conflict markers|missing test case|missing assertions|new skipped|Git polling setting restored)/.test(
              error.message,
            )
          )
            throw error;
          NodeFS.writeFileSync(log, error.message + "\n");
          tail(log);
          return false;
        }
        const commit = makeCommit(db, checked);
        db.git(["update-ref", "refs/heads/t1-verify", commit]);
        const clean = NodePath.join(root, "verify-" + candidate.tree);
        try {
          cloneAt(db.cwd, clean, commit);
          install(root, clean);
          const args = [
            ...containerArgs(root, clean, "verify"),
            "t1-worker",
            "/bin/bash",
            "/control/scripts/t1-sync/verify.sh",
            head,
          ];
          const ok = docker(args, log, 120 * 60 * 1000);
          tail(log);
          return ok;
        } finally {
          NodeFS.rmSync(clean, { recursive: true, force: true });
        }
      },
    });
  if (!ai) return cycle();
  return withAgent(root, state, "edit", (run) =>
    cycle(async (prompt) => {
      const reply = await run(prompt);
      if (reply.startsWith("T1_BLOCKED")) throw new Error("DSH requested manual review");
    }),
  );
}
