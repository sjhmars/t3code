import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

export const checks = JSON.parse(
  NodeFS.readFileSync(new URL("./t1-protection.json", import.meta.url)),
);
export const instructions = NodeFS.readFileSync(
  new URL("../../T1_RULES.md", import.meta.url),
  "utf8",
).trim();
export const digest = (value) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const catalog = /^apps\/(web|desktop|mobile)\/src\/i18n\/translations\/[\w-]+\.json$/;
const markers = /^(?:<{7}|\|{7}|={7}|>{7})/m;
const confidential =
  /-----BEGIN [\w ]*PRIVATE KEY-----|(?:sk-|github_pat_|gh[pousr]_)[\w-]{18,}|AKIA[A-Z\d]{16}|(?:password|api[_-]?key|secret|token)\s*[:=]\s*["'][^"'\n]{12,}["']|Bearer\s+[\w.-]{18,}/i;
export function editable(path) {
  return (
    !path.split("/").some((piece) => !piece || piece.startsWith(".")) &&
    /^(apps|packages|scripts|docs)\/[a-z0-9_@.()[\]/+-]+\.(?:[cm]?[jt]sx?|md|css)$/i.test(path) &&
    !/(?:^|\/)(?:\.{1,2}|__tests__|tests?|fixtures?|__snapshots__|node_modules|\.git|secrets?)(?:\/|$)|\.(?:test|spec|config|fixture|snap)\.|(?:^|\/)(?:vite|vitest|jest|knip|check-changed|lint-staged|i18n-check|credentials?)(?:[.-]|$)/i.test(
      path,
    )
  );
}
export const clean = (text) =>
  typeof text === "string" &&
  !text.includes("\0") &&
  !markers.test(text) &&
  !confidential.test(text);
export function pack(data) {
  const bytes = Buffer.from(JSON.stringify(data));
  const result = NodeZlib.gzipSync(bytes).toString("base64");
  if (bytes.length > 2000000 || result.length > 110000)
    throw new Error("Sync state too large for Actions");
  return result;
}
export const unpack = (s) =>
  JSON.parse(
    NodeZlib.gunzipSync(Buffer.from(s, "base64"), { maxOutputLength: 2000000 }).toString("utf8"),
  );

// Keep the original formatting of individual GT entries, including multiline ICU expressions.
function entries(raw) {
  const data = JSON.parse(raw);
  const marks = [...raw.matchAll(/^  "([0-9a-f]{16})": /gm)];
  if (
    Object.keys(data).length !== marks.length ||
    !raw.startsWith("{\n") ||
    !raw.trimEnd().endsWith("\n}")
  )
    throw new Error("Unsupported translation layout");
  const result = new Map();
  for (const [i, m] of marks.entries()) {
    const entry = raw
      .slice(m.index, marks[i + 1]?.index ?? raw.lastIndexOf("\n}"))
      .trimEnd()
      .replace(/,$/, "");
    if (
      result.has(m[1]) ||
      JSON.stringify(JSON.parse("{" + entry + "}")[m[1]]) !== JSON.stringify(data[m[1]])
    )
      throw new Error("Ambiguous translation");
    result.set(m[1], { entry, value: data[m[1]], key: JSON.stringify(data[m[1]]) });
  }
  return result;
}

export function mergeCatalog(texts) {
  const [b, h, u] = texts.map(entries);
  const output = [];
  for (const id of new Set([...u.keys(), ...h.keys()])) {
    const [old, local, upstream] = [b.get(id), h.get(id), u.get(id)];
    // Do not resurrect locally removed messages solely because a translation changed.
    if (old && !local) continue;
    let pick;
    if (local?.key === upstream?.key || old?.key === upstream?.key) pick = local;
    else if (old?.key === local?.key) pick = upstream;
    else return null;
    if (pick) output.push(pick.entry);
  }
  return "{\n" + output.join(",\n") + "\n}\n";
}

// Generated text is never copied into the candidate. Only restore entries from pinned Git blobs.
export function restoreEntries(current, source, ids) {
  const old = entries(current);
  const upstream = entries(source);
  const output = Array.from(old.values(), (item) => item.entry);
  for (const id of ids) {
    if (old.has(id)) throw new Error("Cannot overwrite an existing translation");
    if (!upstream.has(id)) throw new Error("Missing upstream translation " + id);
    output.push(upstream.get(id).entry);
  }
  return "{\n" + output.join(",\n") + "\n}\n";
}
