import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  catalog,
  keepTelemetryDisabled,
  mergeLabel,
  mergeCatalog,
  mergeSearch,
  rules,
  searchFile,
} from "./resolve-conflicts.mjs";

export const marker = ".github/t3-upstream-revision";
export const official = "https://github.com/pingdotgg/t3code.git";
export const sha = /^[0-9a-f]{40}$/;
const zero = "0".repeat(40);
const workflow = /^\.github\/workflows(?:\/|$)/i;
const control = /^\.github\/(?:scripts\/t1-sync(?:\/|$)|t3-upstream-revision(?:\/|$))/i;
const sensitive =
  /(?:^\.|^scripts\/|^infra\/|(?:^|\/)(?:package\.json|.*lock.*ya?ml|pnpm-.*|.*\.config\.[^/]+)$|auth|credentials?|permission|secret|security|telemetry|analytics|cloud\/|relay|connect|dsh|desktop\/|provider|\.sh$|\.ps1$|\.cmd$|\.exe$)/i;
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
function mergeFile(db, dir, path, files, answers, pending) {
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
      return mergeCatalog(path, texts, answers, pending);
    } catch {
      return null;
    }
  }
  if (path === searchFile) keepTelemetryDisabled(texts);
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
  if (
    path !== searchFile &&
    (!/^apps\/web\/src\/components\/.*\.tsx?$/.test(path) ||
      sensitive.test(path) ||
      /settings|onboarding|payment|billing|import|session|account|privacy|token|key|login|credential|identity/i.test(
        path,
      ))
  )
    return null;
  let failed = false,
    count = 0;
  const resolved = merged.replace(
    /^<<<<<<< local\n([\s\S]*?)^\|{7} base\n([\s\S]*?)^=======\n([\s\S]*?)^>>>>>>> upstream(?:\n|$)/gm,
    (_, local, base, upstream) => {
      count++;
      const part = (path === searchFile ? mergeSearch : mergeLabel)(
        base,
        local,
        upstream,
        answers,
        pending,
      );
      if (part === null) failed = true;
      return part ?? "";
    },
  );
  return failed || !count || /^(?:<{7}|\|{7}|={7}|>{7})/m.test(resolved) ? null : resolved;
}

function validate(db, base, target, output, policy) {
  for (const path of policy.intact) {
    if (!regular(base.get(path)) || !same(base.get(path), target.get(path)))
      output.block(path, "protected file changed");
  }
  for (const path of policy.absent)
    if (target.has(path)) output.block(path, "disabled feature restored");
  for (const [path, needles] of Object.entries(policy.anchors)) {
    const text = regular(target.get(path)) ? db.blob(target.get(path).id) : "";
    if (!needles.every((needle) => text.includes(needle)))
      output.block(path, "required T1 behavior missing");
  }
  for (const file of policy.tests) {
    if (!regular(target.get(file))) output.block(file, "required test missing");
    else if (!same(base.get(file), target.get(file))) output.review.add(file);
  }
  if (
    target.has(searchFile) &&
    /\bid:\s*["'](?:telemetry|git-fetch-interval)["']/.test(db.blob(target.get(searchFile).id))
  )
    output.block(searchFile, "disabled settings restored");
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
export function assemble(db, head, upstream, answers = {}, policy = rules) {
  if (!sha.test(head) || !sha.test(upstream)) throw new Error("Invalid head");
  const saved = db.git(["show", head + ":" + marker]);
  if (!sha.test(saved)) throw new Error("Invalid upstream revision marker");
  db.git(["merge-base", "--is-ancestor", saved, upstream]);
  const result = {
    head,
    base: saved,
    upstream,
    changes: 0,
    tree: null,
    blocked: [],
    review: new Set(),
    pending: new Map(),
    merged: [],
    block(path, reason) {
      this.blocked.push({ path, reason });
    },
  };
  if (saved === upstream) return result;
  const [base, ours, theirs] = [saved, head, upstream].map(db.tree);
  const files = new Map();
  for (const [path, u] of theirs) {
    const b = base.get(path),
      h = ours.get(path);
    if (!h || !b || same(b, u) || same(h, b) || same(h, u) || workflow.test(path)) continue;
    for (const file of [b, h, u]) files.set(file.id, file);
  }
  db.preload(files);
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
      if (sensitive.test(path) || Object.hasOwn(policy.anchors, path)) result.review.add(path);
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
      if (!h || !u || !b) {
        result.block(
          path,
          !b
            ? "both added"
            : !h
              ? "deleted in T1, modified upstream"
              : "modified in T1, deleted upstream",
        );
        continue;
      }
      const merged = mergeFile(db, dir, path, [b, h, u], answers, result.pending);
      if (merged === null) {
        result.block(path, "overlapping edits require manual review");
        continue;
      }
      if (merged !== db.blob(h.id)) updates.set(path, { mode: h.mode, id: db.hash(merged) });
      result.merged.push(path);
    }
    if (result.changes > policy.maxAutoFiles) result.review.add("large upstream delta");
    if (result.pending.size > policy.maxRequests)
      result.block("DeepSeek", "request budget exceeded");
    if (result.blocked.length || result.pending.size) return result;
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
    validate(db, ours, target, result, policy);
    return result;
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}
