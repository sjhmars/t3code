import { checks, clean, editable } from "./resolve-conflicts.mjs";

export function verificationTests(plan, state) {
  const edited = Object.keys(state.files).filter(testPath);
  return [...new Set([...checks.tests, ...edited, ...(plan.review.size ? [] : plan.changedTests)])];
}

const suite = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
export function testPath(path) {
  return (
    /^(?:apps|packages|scripts)\//.test(path) &&
    suite.test(path) &&
    editable(path.replace(/\.(?:test|spec)\./, "."))
  );
}

// Match a co-located suite to its implementation, not to an entire package.
function owner(path) {
  return path
    .replace(suite, "")
    .replace(/\.[cm]?[jt]sx?$/, "")
    .replace(/\.browser$/, "");
}

export function relatedTests(base, local, upstream, required) {
  const customized = new Set(),
    incoming = new Set(),
    related = new Set();
  for (const path of new Set([...base.keys(), ...local.keys(), ...upstream.keys()])) {
    if (!editable(path) || !/\.[cm]?[jt]sx?$/.test(path)) continue;
    const original = base.get(path)?.id;
    if (original !== local.get(path)?.id) customized.add(owner(path));
    if (original !== upstream.get(path)?.id) incoming.add(owner(path));
  }
  for (const [path, next] of upstream) {
    if (!testPath(path)) continue;
    const original = base.get(path)?.id;
    const ours = local.get(path)?.id;
    if (!ours && original) continue;
    const feature = owner(path);
    const forkTest = original !== ours || required.includes(path);
    if ((next.id !== original || incoming.has(feature)) && (forkTest || customized.has(feature)))
      related.add(path);
  }
  return related;
}

// Only standalone fixture literals shared by all three versions can be hidden.
// A quoted element can contain several simulated credentials, so hide the whole string.
const fixture =
  /^(?:[ \t]*const (?:secret|apiKey|token|password) = "[^"\n]{12,}";|[ \t]*"(?=[^\r\n]*(?:\b(?:Bearer|Basic) +|(?:api[_-]?key|password|token|cookie|authorization) *[:=]))(?:[^"\\\r\n]|\\.)+",)[ \t]*$/gim;
const reserved = /T1MASK\d+/;
export function testContext(path, versions) {
  const original = versions.map((text) => text ?? "");
  if (original.some((text) => reserved.test(text))) return null;
  const lines = original[0].match(fixture) ?? [];
  if (original.some((text) => JSON.stringify(text.match(fixture) ?? []) !== JSON.stringify(lines)))
    return null;
  const masked = lines.map((line, i) => line.replace(/".*"/, '"T1MASK' + i + '"'));
  const mask = (text) => {
    if (text === null || masked.length === 0) return text;
    let i = 0;
    return text.replace(fixture, (line) => (line === lines[i] ? masked[i++] : line));
  };
  const [base, local, upstream] = versions.map(mask);
  if (![base, local, upstream].every((text) => text === null || clean(text))) return null;
  function maskDiff(diff) {
    if (!lines.length) return diff;
    // A diff can include only a subset of the fixtures, each with a Git line prefix.
    return diff.replace(/^([-+ ])(.*)$/gm, (row, prefix, line) => {
      const index = lines.indexOf(line);
      return index < 0 ? row : prefix + masked[index];
    });
  }
  function restore(text) {
    let i = 0;
    const result = text.replace(/^.*T1MASK\d+.*$/gm, (line) =>
      line === masked[i] ? lines[i++] : line,
    );
    if (i !== lines.length || reserved.test(result))
      throw new Error("Changed protected fixture in " + path);
    return result;
  }
  return { path, base, local, upstream, mask, maskDiff, restore };
}

// Reject new bypasses even when a restored artifact skipped the editing loop.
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
