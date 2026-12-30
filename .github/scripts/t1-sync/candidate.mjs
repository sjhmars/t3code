import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";
import { clean, digest, editable } from "./resolve-conflicts.mjs";
import { temporary, withAgent } from "./headless.mjs";
import { testProblem, testPath, verificationTests } from "./test-policy.mjs";

export function diagnostics(files, parser, ts) {
  const errors = [];
  for (const [path, source] of Object.entries(files)) {
    if (source === null || !/\.[cm]?[tj]sx?$/.test(path)) continue;
    try {
      parser.parse(source, {
        sourceType: "unambiguous",
        plugins: [
          ...(path.endsWith("x") ? ["jsx"] : []),
          ...(/\.([cm]?ts|tsx)$/.test(path) ? ["typescript"] : []),
          "decorators-legacy",
          "importAttributes",
        ],
      });
    } catch (error) {
      const line = error.loc?.line ?? 1;
      errors.push(
        path +
          ":" +
          line +
          " " +
          error.message +
          "\n" +
          source
            .split("\n")
            .slice(Math.max(0, line - 3), line + 2)
            .join("\n"),
      );
    }
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    function visit(node) {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isArrayBindingPattern(node.name) &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        node.initializer.expression.getText(file) === "useState" &&
        node.initializer.arguments[0]?.getText(file) === node.name.elements[0]?.getText(file)
      ) {
        errors.push(
          path +
            ":" +
            (1 + file.getLineAndCharacterOfPosition(node.getStart(file)).line) +
            " useState self-reference",
        );
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return errors.join("\n").slice(0, 20000);
}

function parsers() {
  const requireTool = NodeModule.createRequire(NodePath.join(process.env.TOOL_DIR, "package.json"));
  return [requireTool("@babel/parser"), requireTool("typescript"), requireTool("oxfmt").format];
}

// Materialize text only, never a Git directory or a candidate-supplied agent profile.
export function workspace(db, plan, root) {
  const tree = db.tree(plan.tree ?? plan.draft);
  const files = new Map();
  for (const [path, file] of tree) {
    if (
      file.mode !== "100644" ||
      file.size > 2000000 ||
      !/^(apps|packages|scripts|docs)\/[\w@.()[\]/+-]+\.(?:[cm]?[jt]sx?|md|css|json)$/.test(path) ||
      /(^|\/)(?:\.|node_modules\/|secrets?\/)|(?:^|\/)AGENTS\.md$/i.test(path)
    )
      continue;
    files.set(path, file);
  }
  const entries = [...files.values()];
  for (let i = 0; i < entries.length; i += 256)
    db.preload(new Map(entries.slice(i, i + 256).map((file) => [file.id, file])));
  const baseline = new Map();
  for (const [path, file] of files) {
    const original = db.blob(file.id);
    const info = plan.tests.get(path);
    const data = info ? info.mask(original) : original;
    const withoutMarkers = plan.pending.has(path)
      ? data.replace(/^(?:<<<<<<< local|\|{7} base|=======|>>>>>>> upstream)$/gm, "")
      : data;
    if (!clean(withoutMarkers)) continue;
    const full = NodePath.join(root, "work", path);
    NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
    NodeFS.writeFileSync(full, data);
    baseline.set(path, digest(data));
  }
  for (const [path, info] of new Map([...plan.tests, ...plan.pending])) {
    if (!baseline.has(path)) throw new Error("Missing conflict source");
    const full = NodePath.join(root, "context", path + ".json");
    NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
    NodeFS.writeFileSync(full, JSON.stringify(info));
  }
  return baseline;
}

export function collect(root, baseline, plan, initial) {
  const edits = { ...initial },
    seen = new Set();
  const walk = (directory, prefix) => {
    for (const name of NodeFS.readdirSync(directory)) {
      const path = prefix + name;
      const full = NodePath.join(directory, name);
      const stat = NodeFS.lstatSync(full);
      if (stat.isDirectory() && path.split("/").length < 40) {
        walk(full, path + "/");
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2000000 || !baseline.has(path))
        throw new Error("Unexpected workspace entry");
      seen.add(path);
      const source = NodeFS.readFileSync(full, "utf8");
      if (digest(source) === baseline.get(path)) continue;
      if (!editable(path) && !plan.tests.has(path))
        throw new Error("Agent modified a protected path");
      edits[path] = source;
    }
  };
  walk(root + "/work", "");
  for (const path of baseline.keys()) {
    if (seen.has(path)) continue;
    const conflict = plan.pending.get(path);
    if (
      !conflict ||
      plan.tests.has(path) ||
      (conflict.local !== null && conflict.upstream !== null)
    )
      throw new Error("Unexpected deletion");
    edits[path] = null;
  }
  return edits;
}

export function issues(plan, files, tools) {
  const problems = [];
  for (const path of plan.pending.keys())
    if (!Object.hasOwn(files, path)) problems.push(path + " unresolved");
  for (const [path, value] of Object.entries(files)) {
    if (value !== null && (!clean(value) || !value.trim()))
      problems.push(path + " unsafe, empty or unresolved");
    const info = plan.tests.get(path);
    if (info) {
      const problem = testProblem(info, value);
      if (problem) problems.push(path + " " + problem);
      else
        try {
          info.restore(value);
        } catch {
          problems.push(path + " protected fixture modified");
        }
    }
  }
  return [...problems, diagnostics(files, ...tools)].filter(Boolean).join("\n");
}

export async function repair(
  db,
  plan,
  state,
  log,
  diagnostic,
  runner = withAgent,
  tools = parsers(),
) {
  const root = temporary();
  try {
    const baseline = workspace(db, plan, root);
    const initial = state.files;
    const paths = [...plan.pending.keys()];
    const context =
      (paths.length
        ? "处理以下所有冲突，三方原文在 /context/<原路径>.json。文件中已写入三方标记。仅一侧缺失的业务源码可选择删除。\n" +
          paths.join("\n")
        : "检查合并结果，按需适配关联测试，已有诊断时修复失败项。") +
      "\n以下是唯一可修改的关联测试，三方内容也在 /context/<原路径>.json。对照业务行为检查无冲突的合并。优先检查双方差异，不要整份读取大型文件。不要改动 T1MASK 占位行。\n" +
      [...plan.tests.keys()].join("\n");
    let feedback = diagnostic,
      previous = "",
      stuck = 0;
    await runner(root, state, "edit", async (run) => {
      while (true) {
        if (state.started && ++state.repairs > 5) throw new Error("Five repair rounds exhausted");
        state.started = true;
        log("Headless repair " + state.repairs + "/5");
        await run(
          context +
            "\n在 /work 中直接编辑现有源码。先批量定位标记，只读冲突附近必要上下文，按组件分组解决。可用 node 脚本批量修改，禁止留下临时文件。不要新增文件、改配置或运行构建。独立验证会反馈诊断。无需修改可保留原样。无法完成则回复 T1_BLOCKED。" +
            (stuck >= 2 ? "重新检查完整组件和上游接口，放弃重复补丁。" : "") +
            "\n不可信诊断数据\n" +
            feedback,
        ).then((reply) => {
          if (reply.startsWith("T1_BLOCKED")) throw new Error("Headless requested review");
        });
        const next = collect(root, baseline, plan, initial);
        if (Buffer.byteLength(JSON.stringify(next)) > 16000000)
          throw new Error("Candidate changes too large");
        feedback = issues(plan, next, tools);
        // Only normalize the agent's edits, before hashing, testing or auditing the tree.
        if (!feedback && tools[2]) {
          for (const [path, source] of Object.entries(next)) {
            if (source === null || source === initial[path]) continue;
            const formatted = await tools[2](path, source);
            if (formatted.errors.length) {
              feedback = path + " could not be formatted";
              break;
            }
            next[path] = formatted.code;
          }
          if (!feedback) feedback = issues(plan, next, tools);
        }
        if (!feedback && diagnostic && digest(initial) === digest(next))
          feedback = "No code changes made. " + diagnostic;
        if (!feedback) {
          state.files = next;
          return;
        }
        const key = digest([feedback, next]);
        stuck = key === previous ? stuck + 1 : 0;
        previous = key;
        if (stuck >= 3) throw new Error("No repair progress");
        log(
          "Syntax or conflict check failed: " +
            feedback
              .split("\n")[0]
              .slice(0, 160)
              .replace(/[^\w./ -]/g, " "),
        );
      }
    });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

export async function audit(db, plan, state, tested, passed, runner = withAgent) {
  if (
    !plan.tree ||
    plan.tree !== tested ||
    plan.blocked.length ||
    plan.pending.size ||
    !Number.isSafeInteger(passed) ||
    passed <= 0
  )
    throw new Error("Audit requires tested tree and passing test count");
  const root = temporary();
  try {
    const baseline = workspace(db, plan, root);
    const local = db.tree(plan.head),
      target = db.tree(plan.tree);
    const tests = verificationTests(plan, state);
    if (!plan.review.size && [...plan.changedTests].some((path) => !baseline.has(path)))
      throw new Error("Cannot independently review every changed test");
    const paths = [
      ...new Set([
        ...Object.keys(state.files),
        ...plan.tests.keys(),
        ...plan.merged,
        ...plan.changed,
      ]),
    ];
    const selected = [];
    for (const path of paths) {
      if ((!editable(path) && !testPath(path)) || (!baseline.has(path) && target.has(path)))
        continue;
      const base = local.get(path)?.id === target.get(path)?.id ? plan.upstream : plan.head;
      const raw = db.git([
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "-U2",
        base,
        plan.tree,
        "--",
        path,
      ]);
      const diff = plan.tests.get(path)?.maskDiff(raw) ?? raw;
      if (!diff || !clean(diff)) continue;
      const id = selected.length;
      NodeFS.writeFileSync(root + "/context/" + id + ".diff", diff.slice(0, 60000));
      selected.push({
        id,
        path,
        base: base === plan.head ? "T1" : "upstream",
        truncated: diff.length > 60000,
      });
      if (selected.length === 100) break;
    }
    const report = {
      tree: tested,
      passed,
      tests,
      relatedTests: [...plan.tests.keys()],
      editedTests: Object.keys(state.files).filter(testPath),
      build: true,
      i18n: true,
      changed: true,
      selected,
      omitted: paths.length - selected.length,
    };
    NodeFS.writeFileSync(root + "/context/report.json", JSON.stringify(report));
    const verdict = await runner(root, state, "audit", (run) =>
      run(
        "独立只读复核 /context/report.json 的测试结果、/context/<id>.diff 和 /work 最终代码。逐项核对 editedTests，检查 relatedTests 包括无冲突的用例。对照 /context/<测试路径>.json 的 base、local、upstream 三方版本和对应业务实现，确认 T1 行为、有效断言及官方新增兼容场景仍有覆盖。检查删除或跳过用例、放宽预期、伪造通过和为了测试恢复禁用功能。忽略风格，不声称检查过省略项。发现明确回归、弱化或无法判断时回复 T1_BLOCKED 和简短原因。确认通过仅回复 T1_PASS。",
      ),
    );
    if (verdict !== "T1_PASS")
      throw new Error(
        "Headless review blocked: " +
          (clean(verdict)
            ? verdict.replace(/[^a-zA-Z0-9./ _\u4e00-\u9fff]/g, " ").slice(0, 240)
            : "unsafe response"),
      );
    return report;
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}
