import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { catalog, mergeCatalog, clean, checks, testProblem } from "./resolve-conflicts.mjs";
export const marker = ".github/t3-upstream-revision";
export const official = "https://github.com/pingdotgg/t3code.git";
export const sha = /^[0-9a-f]{40}$/;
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
    throw new Error(
      "Git " + args[0] + " failed (" + p.status + ") " + p.stderr?.toString().slice(0, 220),
    );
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
  return {
    cwd,
    invoke,
    git,
    hash,
    tree,
    blob: (id) => utf8.decode(invoke(["cat-file", "blob", id]).stdout),
  };
}

const protectedPaths = [
  ".github/workflows",
  ".github/scripts/t1-sync",
  ".github/T1_RULES.md",
  marker,
];
const bot = [
  "-c",
  "user.name=T1 Sync",
  "-c",
  "user.email=t1-sync@example.invalid",
  "-c",
  "core.hooksPath=/dev/null",
];

export function cloneAt(source, path, head) {
  // Never share an object store, Git config, credentials or hooks with a worker.
  repo(source).git([
    "clone",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.longpaths=true",
    "--quiet",
    "--no-hardlinks",
    "--no-checkout",
    "--",
    source,
    path,
  ]);
  const db = repo(path);
  db.git(["checkout", "--quiet", "--detach", head]);
  return db;
}

export function prepare(db, head, upstream) {
  const { git } = db;
  const base = git(["show", head + ":" + marker]);
  if (![head, base, upstream].every((id) => sha.test(id))) throw new Error("Invalid sync revision");
  git(["merge-base", "--is-ancestor", base, upstream]);
  if (base === upstream) return { base, conflicts: [] };
  // This fork records the last imported revision instead of merging workflow history.
  // Supply the real common base even when main is many squash commits ahead.
  const local = git([...bot, "commit-tree", head + "^{tree}", "-p", base, "-m", "T1 before sync"]);
  git(["checkout", "--detach", "--quiet", local]);
  git(["branch", "t1-before", head]);
  git(["branch", "t3-upstream", upstream]);
  git(
    [...bot, "-c", "merge.conflictStyle=diff3", "merge", "--no-commit", "--no-ff", "t3-upstream"],
    { allow: [0, 1] },
  );
  if (git(["rev-parse", "MERGE_HEAD"]) !== upstream) throw new Error("Upstream merge failed");
  // A workflow deleted in T1 and edited upstream has no stage-2 file.
  // Clear all such entries before restoring the exact T1 versions.
  git(["rm", "-rf", "--ignore-unmatch", "--", ...protectedPaths]);
  const keep = git(["ls-tree", "-rz", "--name-only", head, "--", ...protectedPaths]);
  git(
    [
      "--literal-pathspecs",
      "restore",
      "--source=" + head,
      "--staged",
      "--worktree",
      "--pathspec-from-file=-",
      "--pathspec-file-nul",
    ],
    { input: keep },
  );
  // Resolve repetitive catalog edits by key. Leave genuine conflicts in the Git index for DSH.
  const unresolved = () =>
    git(["diff", "--name-only", "--diff-filter=U", "-z"]).split("\0").filter(Boolean);
  for (const name of unresolved()) {
    if (
      name === "apps/server/src/telemetry/FeatureUsage.ts" &&
      !git(["ls-tree", head, "--", name])
    ) {
      git(["rm", "-f", "--", name]);
    } else if (catalog.test(name)) {
      const entries = git(["ls-files", "-u", "--", name]);
      if (entries.split("\n").length !== 3) continue;
      const merged = mergeCatalog([1, 2, 3].map((i) => git(["show", ":" + i + ":" + name]) + "\n"));
      if (merged) {
        NodeFS.writeFileSync(NodePath.join(db.cwd, name), merged);
        git(["add", "--", name]);
      }
    }
  }
  const conflicts = unresolved();
  git(["remote", "remove", "origin"]);
  return { base, conflicts };
}

// Snapshot files with the trusted checkout's Git and an external index. Never read
// the agent's Git config, hooks, refs or staging decisions when authorizing a push.
export function snapshot(db, work, head, upstream, index) {
  const env = {
    GIT_INDEX_FILE: index,
    GIT_DIR: db.git(["rev-parse", "--absolute-git-dir"]),
    GIT_WORK_TREE: work,
  };
  const git = (args, opts = {}) =>
    db.git(
      [
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.longpaths=true",
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      { env, ...opts },
    );
  git(["read-tree", head]);
  git(["add", "-A", "--", ":/"]);
  const protectedDiff = git(["diff", "--cached", "--name-only", head, "--", ...protectedPaths]);
  if (protectedDiff)
    throw new Error("Protected workflow or sync control changed: " + protectedDiff);
  git(["update-index", "--add", "--cacheinfo", "100644", db.hash(upstream + "\n"), marker]);
  const tree = git(["write-tree"]);
  const patch = db.invoke([
    "diff",
    "--binary",
    "--full-index",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    head,
    tree,
  ]).stdout;
  return { tree, patch };
}

export function inspect(db, head, upstream, tree, policy = checks) {
  if (![head, upstream, tree].every((id) => sha.test(id))) throw new Error("Invalid candidate");
  const { git } = db;
  if (
    git(["show", tree + ":" + marker]) !== upstream ||
    git(["diff", "--name-only", head, tree, "--", ...protectedPaths.slice(0, -1)])
  )
    throw new Error("Protected workflow or sync control changed");
  const files = db.tree(tree);
  for (const path of policy.tests)
    if (!files.has(path)) throw new Error("Required suite removed: " + path);
  const review = new Set();
  const changed = git(["diff", "--name-only", "--no-renames", "-z", head, tree])
    .split("\0")
    .filter(Boolean);
  const base = git(["show", head + ":" + marker]);
  const incoming = new Set(
    git(["diff", "--name-only", "--no-renames", "-z", base, upstream]).split("\0"),
  );
  const proposed = db.tree(upstream);
  const previous = db.tree(head);
  const custom = [];
  for (const path of changed) {
    if (path === marker) continue;
    const file = files.get(path);
    if (
      /(^|\/)(?:node_modules|\.git|\.dsh|\.env(?:\..*)?|\.npmrc|id_rsa|.*\.pem)(?:\/|$)/i.test(
        path,
      ) ||
      /[\x00-\x1f\\:]/.test(path)
    )
      throw new Error("Unsafe candidate path");
    if (file && !["100644", "100755"].includes(file.mode) && file.id !== proposed.get(path)?.id)
      throw new Error("Unexpected link or submodule");
    if (file && file.id !== proposed.get(path)?.id) custom.push(path);
    const test = /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);
    if (test && previous.has(path) && (!file || file.id !== proposed.get(path)?.id)) {
      if (!file) review.add(path);
      else {
        const info = {
          local: db.blob(previous.get(path).id),
          upstream: proposed.has(path) ? db.blob(proposed.get(path).id) : null,
          base: git(["ls-tree", base, "--", path]) ? git(["show", base + ":" + path]) : null,
        };
        const problem = testProblem(info, db.blob(file.id));
        if (problem) throw new Error(problem + " in " + path);
      }
    }
    if (
      /^(?:\.|infra\/)|(?:^|\/)(?:package\.json|.*lock.*ya?ml|pnpm-.*|.*\.config\.[^/]+)$|auth|credentials?|permission|secret|security|\.(?:sh|ps1|cmd|exe)$/i.test(
        path,
      ) ||
      (!test && (path.startsWith("scripts/") || !incoming.has(path)))
    )
      review.add(path);
  }
  // An unchanged public upstream blob cannot contain an agent-introduced secret.
  // In particular, test vectors and generated assets routinely resemble API keys.
  for (let i = 0; i < custom.length; i += 64) {
    const diff = git([
      "--literal-pathspecs",
      "diff",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "-U0",
      head,
      tree,
      "--",
      ...custom.slice(i, i + 64),
    ]);
    const added = diff
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++ "))
      .map((l) => l.slice(1))
      .join("\n");
    if (!clean(added)) throw new Error("Conflict markers or possible credentials in edited files");
    if (
      /posthog|sentry|sendBeacon|analytics\.track|telemetry\.send|gitFetchInterval|autoFetchInterval/i.test(
        added,
      )
    )
      review.add("analytics or polling");
  }
  const registry = files.get("apps/web/src/components/settings/settingsSearch.ts");
  if (registry && /["'\x60]git-fetch-interval["'\x60]/.test(db.blob(registry.id)))
    throw new Error("Git polling setting restored");

  return { head, base, upstream, tree, review };
}

export function fromPatch(db, head, upstream, expected, patch, index, policy = checks) {
  const env = { GIT_INDEX_FILE: index };
  db.git(["read-tree", head], { env });
  db.git(["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], { input: patch, env });
  const tree = db.git(["write-tree"], { env });
  if (tree !== expected) throw new Error("Candidate does not match tested tree");
  return inspect(db, head, upstream, tree, policy);
}
