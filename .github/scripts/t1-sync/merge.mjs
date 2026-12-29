import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  catalog,
  mergeCatalog,
  restoreEntries,
  clean,
  checks,
  editable,
} from "./resolve-conflicts.mjs";
import { relatedTests, testPath, testContext, testProblem } from "./test-policy.mjs";

export const marker = ".github/t3-upstream-revision";
export const official = "https://github.com/pingdotgg/t3code.git";
export const sha = /^[0-9a-f]{40}$/;
const zero = "0".repeat(40);
const workflow = /^\.github\/workflows(?:\/|$)/i;
const control =
  /^\.github\/(?:T1_RULES\.md|scripts\/t1-sync(?:\/|$)|t3-upstream-revision(?:\/|$))/i;
// Test adaptations have their own verification and review path.
const sensitive =
  /(?:^\.|^infra\/|(?:^|\/)(?:package\.json|.*lock.*ya?ml|pnpm-.*|.*\.config\.[^/]+)$|auth|credentials?|permission|secret|security|(?:^|\/)\.env|\.sh$|\.ps1$|\.cmd$|\.exe$)/i;
function needsReview(path) {
  return (
    sensitive.test(path) ||
    (!testPath(path) && (/^scripts\//.test(path) || /\.(test|spec)\./.test(path)))
  );
}
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function run(args, { cwd, env = {}, input, allow = [0] } = {}) {
  const p = NodeChildProcess.spawnSync("git", args, {
    input,
    cwd,
    env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" },
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
  });
  if (p.error || !allow.includes(p.status))
    throw new Error("Git " + args[0] + " failed (" + p.status + ")");
  return p;
}
export function repo(cwd) {
  const invoke = (args, opts = {}) => run(args, { ...opts, cwd });
  const git = (args, opts) => utf8.decode(invoke(args, opts).stdout).trimEnd();
  const hash = (text) => git(["hash-object", "-w", "--stdin"], { input: text });
  const tree = (ref) => {
    const map = new Map();
    for (const line of git(["ls-tree", "-rlz", ref]).split("\0")) {
      if (!line) continue;
      const i = line.indexOf("\t");
      const [mode, , id, size] = line.slice(0, i).split(/ +/);
      map.set(line.slice(i + 1), { mode, id, size: Number(size) });
    }
    return map;
  };
  const blobs = new Map();
  function preload(files) {
    const ids = [];
    let size = 0;
    for (const [id, file] of files) {
      if (!regular(file) || file.size > 4 * 1024 * 1024 || blobs.has(id)) continue;
      size += file.size + 80;
      if (size > 64 * 1024 * 1024) break;
      ids.push(id);
    }
    if (!ids.length) return;
    const data = invoke(["cat-file", "--batch"], { input: ids.join("\n") + "\n" }).stdout;
    let pos = 0;
    for (const id of ids) {
      const stop = data.indexOf(10, pos);
      const len = files.get(id).size;
      if (data.toString("ascii", pos, stop) !== id + " blob " + len)
        throw new Error("Unexpected Git blob");
      blobs.set(id, data.subarray(stop + 1, stop + 1 + len));
      pos = stop + 2 + len;
    }
  }
  return {
    invoke,
    git,
    hash,
    tree,
    preload,
    blob: (id) => utf8.decode(blobs.get(id) ?? invoke(["cat-file", "blob", id]).stdout),
  };
}
function validPath(path) {
  return !/[\x00-\x1f\x7f\\:]|(?:^|\/)(?:\.{1,2}|\.git)(?:\/|$)/i.test(path);
}
const same = (a, b) => a?.mode === b?.mode && a?.id === b?.id;
const regular = (file) => file?.mode === "100644";

export function missingKeys(db, tree, read) {
  const keys = [];
  for (const app of ["web", "desktop", "mobile"]) {
    const path = "apps/" + app + "/src/i18n/translations/en.json";
    const before = JSON.parse(db.git(["show", tree + ":" + path]));
    for (const id of Object.keys(JSON.parse(read(path)))) {
      if (!Object.hasOwn(before, id)) keys.push(app + "-" + id);
    }
  }
  return keys.sort().join("_");
}

// Rebuild from Git in every job, including audit and publish. Never accept a generated patch.
export function restoreCatalogs(db, plan, keys) {
  if (!keys) return;
  const groups = new Map();
  if (keys.length > 3200) throw new Error("Too many missing translation keys");
  for (const token of keys.split("_")) {
    const match = /^(web|desktop|mobile)-([a-f0-9]{16})$/.exec(token);
    if (!match) throw new Error("Invalid translation key");
    const [, app, id] = match;
    if (!groups.has(app)) groups.set(app, new Set());
    groups.get(app).add(id);
  }
  const files = db.tree(plan.tree);
  const source = db.tree(plan.upstream);
  const lines = [];
  for (const [app, ids] of groups) {
    const prefix = "apps/" + app + "/src/i18n/translations/";
    const base = JSON.parse(db.git(["show", plan.base + ":" + prefix + "en.json"]));
    if (!files.has(prefix + "en.json") || [...ids].some((id) => !Object.hasOwn(base, id)))
      throw new Error("Only previously removed translations can be restored");
    for (const [path, file] of files) {
      if (!path.startsWith(prefix) || !catalog.test(path)) continue;
      const from = source.get(path);
      if (!regular(file) || !regular(from)) throw new Error("Missing or unsafe catalog " + path);
      const text = restoreEntries(db.blob(file.id), db.blob(from.id), ids);
      lines.push("100644 " + db.hash(text) + "\t" + path + "\0");
    }
  }
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t1-catalogs-"));
  try {
    const env = { GIT_INDEX_FILE: NodePath.join(dir, "index") };
    db.git(["read-tree", plan.tree], { env });
    db.git(["update-index", "-z", "--index-info"], { env, input: lines.join("") });
    plan.tree = db.git(["write-tree"], { env });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}
function mergeFile(db, dir, path, files, pending, test) {
  for (const f of files) if (f.size > 4 * 1024 * 1024) return null;
  let texts;
  try {
    texts = files.map((f) => db.blob(f.id));
  } catch {
    return null;
  }
  if (texts.some((s) => s.includes("\0") || /^(?:<{7}|\|{7}|={7}|>{7})/m.test(s))) return null;
  if (catalog.test(path)) {
    try {
      return mergeCatalog(texts);
    } catch {
      return null;
    }
  }
  const names = texts.map((text, i) => {
    const file = NodePath.join(dir, "side" + i);
    NodeFS.writeFileSync(file, text);
    return file;
  });
  const result = db.invoke(
    [
      "merge-file",
      "--diff3",
      "-p",
      "-L",
      "local",
      "-L",
      "base",
      "-L",
      "upstream",
      names[1],
      names[0],
      names[2],
    ],
    { allow: [0, ...Array.from({ length: 127 }, (_, i) => i + 1)] },
  );
  const merged = utf8.decode(result.stdout);
  if (result.status === 0) return merged;
  if (!test && (!editable(path) || !texts.every(clean))) return null;
  pending.set(path, test ?? { path, base: texts[0], local: texts[1], upstream: texts[2] });
  return merged;
}

function validate(db, base, target, output, policy) {
  // A provider can rename the label to satisfy an upstream search assertion while
  // still restoring the disabled setting. Check the final registry, including clean merges.
  const registry = "apps/web/src/components/settings/settingsSearch.ts";
  const source = target.get(registry);
  if (regular(source) && /["'\x60]git-fetch-interval["'\x60]/.test(db.blob(source.id))) {
    output.block(registry, "T1 forbids restoring the git-fetch-interval search entry");
  }
  for (const file of policy.tests) {
    if (!regular(target.get(file))) output.block(file, "required test missing");
    else if (!same(base.get(file), target.get(file)) && !output.tests.has(file))
      output.review.add(file);
  }
  for (const [path, info] of output.tests) {
    const file = target.get(path);
    if (!regular(file)) {
      output.block(path, "missing related test");
      continue;
    }
    const source = info.mask(db.blob(file.id));
    const problem = testProblem(info, source);
    if (problem) output.block(path, problem);
  }
  const patch = db.git([
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "-U0",
    output.head,
    output.tree,
    "--",
    "*.ts",
    "*.js",
    "*.tsx",
    "*.mjs",
    "*.jsx",
    "*.cjs",
  ]);
  const added = patch
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++ "))
    .join("\n");
  if (/^\+(?:<{7}|>{7}|\|{7}|={7})/m.test(added)) output.block("diff", "conflict markers");
  if (
    /(?:posthog|sentry|sendBeacon|analytics\.track|trackEvent\s*\(|telemetry\.send|gitFetchInterval|autoFetchInterval|setInterval.{0,100}fetch|fetch.{0,100}setInterval)/i.test(
      added,
    )
  )
    output.review.add("new analytics or background-fetch references");
}

// The fork's history does not contain every upstream commit. Compare the three trees
// explicitly, including modify/delete conflicts that abort git apply before it writes stages.
export function assemble(db, head, upstream, state = {}, policy = checks) {
  if (!sha.test(head) || !sha.test(upstream)) throw new Error("Invalid head");
  const saved = db.git(["show", head + ":" + marker]);
  if (!sha.test(saved)) throw new Error("Invalid upstream revision marker");
  db.git(["merge-base", "--is-ancestor", saved, upstream]);
  const result = {
    head,
    base: saved,
    upstream,
    changes: 0,
    changed: new Set(),
    tree: null,
    blocked: [],
    review: new Set(),
    pending: new Map(),
    tests: new Map(),
    changedTests: new Set(),
    merged: [],
    block(path, reason) {
      this.blocked.push({ path, reason });
    },
  };
  if (saved === upstream) return result;
  const [base, ours, theirs] = [saved, head, upstream].map(db.tree);
  const related = relatedTests(base, ours, theirs, policy.tests);
  const files = new Map();
  for (const [path, u] of theirs) {
    const b = base.get(path),
      h = ours.get(path);
    if (related.has(path)) {
      for (const f of [b, h, u]) if (f) files.set(f.id, f);
    }
    if (!h || !b || same(b, u) || same(h, b) || same(h, u) || workflow.test(path)) continue;
    for (const file of [b, h, u]) files.set(file.id, file);
  }
  db.preload(files);
  for (const path of related) {
    const versions = [base.get(path), ours.get(path), theirs.get(path)];
    if (versions.some((f) => f && (!regular(f) || f.size > 2000000))) continue;
    const info = testContext(
      path,
      versions.map((f) => (f ? db.blob(f.id) : null)),
    );
    if (info) result.tests.set(path, info);
    else result.review.add(path);
  }
  const updates = new Map();
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t1-merge-"));
  const index = { env: { GIT_INDEX_FILE: NodePath.join(dir, "index") } };
  try {
    for (const path of new Set([...base.keys(), ...theirs.keys()])) {
      const b = base.get(path),
        h = ours.get(path),
        u = theirs.get(path);
      if (same(b, u) || workflow.test(path)) continue;
      if (!validPath(path) || control.test(path)) {
        result.block(path, "reserved or unsafe upstream path");
        continue;
      }
      if (same(h, u)) continue;
      result.changes++;
      result.changed.add(path);
      const test = result.tests.get(path);
      if (testPath(path)) {
        result.changedTests.add(path);
        if (!u || (h && !test)) result.review.add(path);
      }
      if (needsReview(path)) result.review.add(path);
      if ((b && !regular(b)) || (u && !regular(u)) || (h && !regular(h))) {
        if (!same(b, h)) {
          result.block(path, "mode, symlink or executable conflict");
          continue;
        }
        result.review.add(path);
      }
      if (same(h, b)) {
        updates.set(path, u);
        continue;
      }
      // T1 intentionally removed the usage collector. Upstream edits must not revive it.
      if (!h && b && u && path === "apps/server/src/telemetry/FeatureUsage.ts") {
        result.merged.push(path);
        continue;
      }

      const prior = result.pending.size;
      if (!h || !u || !b) {
        if ((!editable(path) && !test) || [h, u, b].some((f) => f && f.size > 240000)) {
          result.block(path, "unsafe or oversized deletion/addition");
          continue;
        }
        const read = (f) => (f ? db.blob(f.id) : null);
        const data = test
          ? { local: test.local, base: test.base, upstream: test.upstream }
          : { local: read(h), base: read(b), upstream: read(u) };
        if (!Object.values(data).every((v) => v === null || clean(v))) {
          result.block(path, "unsafe conflict content");
          continue;
        }
        result.pending.set(path, { path, ...data });
        const side = (v) => (v === null ? "(deleted)\n" : v.endsWith("\n") ? v : v + "\n");
        const marked =
          "<<<<<<< local\n" +
          side(data.local) +
          "||||||| base\n" +
          side(data.base) +
          "=======\n" +
          side(data.upstream) +
          ">>>>>>> upstream\n";
        updates.set(path, { mode: "100644", id: db.hash(marked) });
        continue;
      }
      const merged = mergeFile(db, dir, path, [b, h, u], result.pending, test);
      if (merged === null) {
        result.block(path, "overlapping edits require manual review");
        continue;
      }
      if (merged !== db.blob(h.id)) updates.set(path, { mode: h.mode, id: db.hash(merged) });
      if (result.pending.size === prior) result.merged.push(path);
    }
    if (result.blocked.length) return result;
    // Agent edits are untrusted even when restored from an artifact.
    for (const [path, content] of Object.entries(state.files ?? {})) {
      const file = updates.has(path) ? updates.get(path) : ours.get(path);
      const conflict = result.pending.get(path);
      const test = result.tests.get(path);
      const deletion =
        content === null && conflict && (conflict.local === null || conflict.upstream === null);
      if (
        !validPath(path) ||
        (!editable(path) && !test) ||
        !regular(file) ||
        (!deletion && (!clean(content) || Buffer.byteLength(content) > 2000000))
      )
        throw new Error("Invalid agent change: " + path);
      if (content !== null && !content.trim() && !deletion)
        throw new Error("Empty replacement: " + path);
      if (test) {
        const problem = testProblem(test, content);
        if (problem) throw new Error("Invalid test change: " + path + " " + problem);
        result.changedTests.add(path);
      }
      if (conflict && result.pending.delete(path)) result.merged.push(path);
      if ((!result.changed.has(path) && !test) || needsReview(path)) result.review.add(path);
      result.changed.add(path);
      updates.set(
        path,
        deletion
          ? undefined
          : { mode: file.mode, id: db.hash(test ? test.restore(content) : content) },
      );
    }
    updates.set(marker, { mode: "100644", id: db.hash(upstream + "\n") });
    db.git(["read-tree", head], index);
    const lines = [];
    for (const [file, next] of updates) {
      const row = (next ? next.mode + " " + next.id : "0 " + zero) + "\t" + file + "\0";
      if (next) lines.push(row);
      else lines.unshift(row);
    }
    db.git(["update-index", "-z", "--index-info"], { ...index, input: lines.join("") });
    result.tree = db.git(["write-tree"], index);
    const target = db.tree(result.tree);
    for (const path of new Set([...ours.keys(), ...target.keys(), ...updates.keys()])) {
      const expected = updates.has(path) ? updates.get(path) : ours.get(path);
      if (!same(target.get(path), expected))
        result.block(path, "unexpected path or object in candidate");
    }
    if (result.pending.size) {
      result.draft = result.tree;
      result.tree = null;
    } else validate(db, ours, target, result, policy);
    return result;
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}
