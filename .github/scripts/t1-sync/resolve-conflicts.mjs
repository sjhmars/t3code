import * as NodeFS from "node:fs";
export const checks = JSON.parse(
  NodeFS.readFileSync(new URL("./t1-protection.json", import.meta.url)),
);
export const instructions = NodeFS.readFileSync(
  new URL("../../T1_RULES.md", import.meta.url),
  "utf8",
).trim();
export const catalog = /^apps\/(web|desktop|mobile)\/src\/i18n\/translations\/[\w-]+\.json$/;
const markers = /^(?:<{7}|\|{7}|={7}|>{7})/m;
const confidential =
  /-----BEGIN [\w ]*PRIVATE KEY-----|(?:sk-|github_pat_|gh[pousr]_)[\w-]{18,}|AKIA[A-Z\d]{16}|(?:password|api[_-]?key|secret|token)\s*[:=]\s*["'][^"'\n]{12,}["']|Bearer\s+[\w.-]{18,}/i;
export const clean = (text) =>
  typeof text === "string" &&
  !text.includes("\0") &&
  !markers.test(text) &&
  !confidential.test(text);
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

// Keep both sides’ tests without restricting which suites the agent may adapt.
const bypass =
  /\b(?:it|test|describe|suite)(?:\s*\.\s*[\w$]+)*?\s*\.\s*(?:only|skip|skipIf|runIf|todo|fails)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(|\b(?:ctx|context|t)\.skip\s*\(/g;
const title =
  /\b(?:it|test)(?:\.(?:effect|live|concurrent|sequential|serial))*\s*\(\s*(["'`])([^\n]+?)\1\s*,/g;
export function testProblem(info, text) {
  const { base, local, upstream } = info;
  if (!text) return "cannot remove a related test";
  const count = (s, re) => s?.match(re)?.length ?? 0;
  if (
    count(text, bypass) > Math.max(count(local, bypass), count(upstream, bypass)) ||
    /\b(?:it|test|describe|suite)\.only\b/.test(text)
  )
    return "new skipped, focused or disabled test";
  const names = (s) => new Set(Array.from((s ?? "").matchAll(title), (m) => m[2]));
  const before = names(base),
    after = names(text),
    ours = names(local),
    theirs = names(upstream);
  for (const name of new Set([...ours, ...theirs])) {
    if ((!before.has(name) || (ours.has(name) && theirs.has(name))) && !after.has(name))
      return "missing test case " + name.slice(0, 120);
  }
  const assertion = /\b(?:expect(?:\.soft)?\s*\(|assert[.(])/g;
  if ((count(local, assertion) || count(upstream, assertion)) && !count(text, assertion))
    return "missing assertions";
  const constant =
    /\b(?:expect\s*\(\s*(true|false)\s*\)\s*\.to(?:Be|Equal)\(\s*\1\s*\)|assert(?:\.ok)?\(\s*true\s*[,)]|expect\s*\(\s*true\s*\)\s*\.toBeTruthy\()/g;
  if (count(text, constant) > Math.max(count(local, constant), count(upstream, constant)))
    return "new constant assertion";
  return "";
}
