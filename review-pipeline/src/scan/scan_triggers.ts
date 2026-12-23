// Turns on the mandatory draft sections from the diff, not from the description: #19233 called itself "keep conversations" and still
// deleted data. The description may only add triggers: the manual index step of #18729 was only in its Rollout Plan.
//
// Usage: node scan_triggers.ts <worktree> <base> <head> [description.txt]   (read-only git: diff, show, grep)
// TSV: trigger, path:line, enclosing function, code. NONE when there is nothing.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { changedNames, git, newPath, splitLines } from "./git.ts";
import { docstringLines } from "./python.ts";
import { ext, isTest, loadTriggers, pyRegex, type Vocabulary } from "./triggers_config.ts";
import { isMain } from "../is_main.ts";

type Row = [trigger: string, location: string, func: string, code: string];
type Change = [kind: string, line: number, text: string];
type Seen = { source: Map<string, string[]>; contract: Set<string>; sentry: Set<string>; flags: Map<string, number> };

const FUNCTION = pyRegex(
  String.raw`^\s*(?:export\s+|default\s+|public\s+|private\s+|protected\s+|static\s+|async\s+|final\s+|override\s+|suspend\s+)*` +
    String.raw`(?:def|func|function|fn|fun|sub)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)` +
    String.raw`|^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>`,
);
const FLAG_ROWS_PER_FILE = 3;
const SETTING = pyRegex(String.raw`^(?:[A-Z][A-Z0-9_]{3,}|[a-z][a-z0-9]*(?:_[a-z0-9]+)+|[a-z]+(?:[A-Z][a-z0-9]+)+)$`);
const CONFIG_KEY = pyRegex(String.raw`^\s*(?:export\s+)?["']?([A-Za-z_][\w.]*)["']?\s*[:=]`);
const CONFIG_SKIP = pyRegex(String.raw`(^|/)(\.github/|\.gitlab-ci|docker-compose|compose\.ya?ml|Chart\.ya?ml|node_modules/)|\.lock$`);

// A line that reads a value and then handles emptiness or sets a default: where an assumption about real data lives.
const GUARD = pyRegex(String.raw`(?x)
    \bor\s+(?:['"\d\[\{]|None\b|True\b|False\b|[A-Z]\w*\.[A-Z_]+)
  | \band\b
  | \bif\b.+\belse\b
  | \.get\(\s*['"]\w+['"]\s*,
  | getattr\([^,()]+,\s*['"]\w+['"]\s*,
  | \bis\s+(?:not\s+)?None\b
  | \bOptional\[
  | \|\s*None\b
  | =\s*None\b
  | nullable\s*=\s*True
`);
const KEYED = new RegExp(pyRegex(String.raw`(?:\[\s*['"]|\.get\(\s*['"]|getattr\([^,()]+,\s*['"])([A-Za-z_]\w{2,})\b`), "gu");
const CHAIN = new RegExp(pyRegex(String.raw`\b[A-Za-z_]\w*((?:\.[A-Za-z_]\w*)+)`), "gu");
const GENERIC = new Set(["self", "cls", "get", "items", "keys", "values", "datetime"]);
const CODE_SKIP = ["#", "//", "/*", "* ", "--", '"', "'", "def ", "async def ", "func ", "function ", "fn ", "fun "];

// Python slices by code point, so a cut never splits a surrogate pair.
const cut = (text: string, length: number) => [...text].slice(0, length).join("");
const matchStart = (pattern: RegExp, text: string) => new RegExp(pattern, `${pattern.flags}y`).exec(text);
const afterRev = (row: string, rev: string) => (row.startsWith(`${rev}:`) ? row.slice(rev.length + 1) : row);
const newStart = (hunkHeader: string) => Number(/^@@ -\S+ \+(\d+)/.exec(hunkHeader)![1]);
const byPath = (a: string, b: string) => Number(a > b) - Number(a < b);

function codePart(line: string): string {
  const s = line.trim();
  return CODE_SKIP.some((prefix) => s.startsWith(prefix)) ? "" : s.split("  #")[0];
}

function enclosing(lines: string[], n: number): string {
  for (let i = Math.min(n, lines.length) - 1; i >= 0; i--) {
    const m = FUNCTION.exec(lines[i]);
    if (m) return m[1] || m[2];
  }
  return "-";
}

function scanFile(V: Vocabulary, path: string, src: string[], hunk: Change[], seen: Seen, out: Row[]): void {
  // Heuristic: sensitive data elsewhere in the file can reach a newly changed error path too.
  // It cannot follow values across files; upgrade to data-flow analysis when available.
  const removed = hunk.filter(([k]) => k === "-").map(([, , t]) => t).join("\n");
  // Changed code near a contract term can change the response without changing the term itself.
  if (hunk.some(([k, , t]) => k !== " " && t.trim()) && V.contract?.test(hunk.map(([, , t]) => t).join("\n")) && !seen.contract.has(path)) {
    seen.contract.add(path);
    out.push(["CONSUMER_CONTRACT", `${path}:1`, "-", "(contract heuristic, inspect consumers)"]);
  }
  if (V.sentry && !seen.sentry.has(path) && V.sentry.test(`${src.join("\n")}\n${removed}`)) {
    const changed = hunk.find(([k, , t]) => k !== " " && t.trim());
    if (changed) {
      const [k, n] = changed;
      seen.sentry.add(path);
      out.push(["SENTRY_REVIEW", k === "+" ? `${path}:${n}` : `${path}:-${n}`, "-", "(sensitive data or Sentry in changed file)"]);
    }
  }
}

function scanHunk(V: Vocabulary, wt: string, head: string, path: string, hunk: Change[], seen: Seen, out: Row[]): void {
  if (isTest(path)) return;
  let src = seen.source.get(path);
  if (!src) seen.source.set(path, (src = splitLines(git(wt, "show", `${head}:${path}`))));
  scanFile(V, path, src, hunk, seen, out);
  const cross = V.crossByExt.get(ext(path)) ?? V.cross;
  hunk.forEach(([k, n, t], i) => {
    const c = codePart(t);
    if (!c) return;
    const fn = k !== "-" ? enclosing(src, n) : "-";
    const loc = k !== "-" ? `${path}:${n}` : `${path}:-${n}`;
    if (k !== " " && V.delete.test(c)) out.push(["DATA_DELETE", loc, fn, cut(c, 120)]);
    // An unchanged delete under a changed condition still changes what gets deleted.
    if (k === " " && V.delete.test(c) && hunk.slice(Math.max(0, i - 3), i).some(([kk, , tt]) => kk === "+" && codePart(tt)))
      out.push(["DATA_DELETE", loc, fn, `(guarded by a changed line) ${cut(c, 100)}`]);
    if (k === "+" && V.rolloutLine.test(c)) out.push(["ROLLOUT_MANUAL", loc, fn, cut(c, 120)]);
    if (k !== " " && cross?.test(c)) out.push(["CROSS_SERVICE", loc, fn, cut(c, 120)]);
    const flagged = seen.flags.get(path) ?? 0;
    if (k !== " " && V.flag.test(c) && flagged < FLAG_ROWS_PER_FILE) {
      seen.flags.set(path, flagged + 1);
      out.push(["FLAG_SLACK", loc, fn, cut(c, 120)]);
    }
  });
}

/** Attribute paths without their first variable: `session.mode.nbf` gives `mode` and `mode.nbf`, so a `show.nbf` elsewhere does not hide it. */
export function reads(text: string): Set<string> {
  const keys = new Set([...text.matchAll(KEYED)].map((m) => m[1]));
  for (const m of text.matchAll(CHAIN)) {
    let parts = m[1].split(".").slice(1);
    if (text[m.index + m[0].length] === "(") parts = parts.slice(0, -1);
    for (let i = 1; i <= parts.length; i++) keys.add(parts.slice(0, i).join("."));
  }
  return new Set(
    [...keys].filter((k) => {
      const last = k.split(".").at(-1)!;
      return [...last].length >= 3 && !GENERIC.has(last) && !/^\p{Lu}/u.test(last);
    }),
  );
}

function show(wt: string, rev: string, path: string): string {
  try {
    return git(wt, "show", `${rev}:${path}`);
  } catch {
    return ""; // a file the PR adds does not exist at base
  }
}

/** Places that write `ident` outside tests. Database writes (`set_on_insert__mode=`) come first, then files beside the one at hand:
 * a value such as `mode` has dozens of writers, and the one that creates a new record is the one to open. */
function writers(wt: string, head: string, ident: string, near: string, skip: Set<string>): string[] {
  const pattern = pyRegex(String.raw`(?:(?<!\w)|(?<=__))${ident}(?:__\w+)?\s*=[^=]|['"]${ident}['"]\s*:`);
  const persist = pyRegex(String.raw`__${ident}(?:__\w+)?\s*=[^=]`);
  const prefix = near.split("/").slice(0, 3).join("/");
  const found: { file: string; line: number; persisted: boolean; near: boolean }[] = [];
  for (const row of splitLines(git(wt, "grep", "-z", "-n", "-F", ident, head, "--", "*.py", ":!tests"))) {
    const m = /^([^\0]*)\0(\d+)\0(.*)$/s.exec(afterRev(row, head));
    if (!m) continue;
    const [, file, line, text] = m;
    if (!skip.has(`${file}:${Number(line)}`) && pattern.test(text))
      found.push({ file, line: Number(line), persisted: persist.test(text), near: file.startsWith(prefix) });
  }
  found.sort((a, b) => Number(b.persisted) - Number(a.persisted) || Number(b.near) - Number(a.near) || byPath(a.file, b.file) || a.line - b.line);
  return found.map((w) => `${w.file}:${w.line}`);
}

function addedLines(wt: string, base: string, head: string): [path: string, line: number, text: string][] {
  let path: string | null = null;
  let n = 0;
  const out: [string, number, string][] = [];
  for (const line of splitLines(git(wt, "diff", "-U0", base, head, "--", "*.py"))) {
    if (line.startsWith("+++ ")) path = newPath(line);
    else if (line.startsWith("@@")) n = newStart(line);
    else if (path && line.startsWith("+")) {
      if (!path.startsWith("tests/")) out.push([path, n, line.slice(1)]);
      n++;
    }
  }
  return out;
}

/** Values the PR starts reading in a file, on a line that handles emptiness or a default, with where other code writes them.
 * #19308 read session.mode.nbf while its test built a session without a mode; nobody opened activate_session, which always writes one.
 * A heuristic that forces tracing back to the writer, not a verdict. */
export async function valueOrigins(wt: string, base: string, head: string): Promise<Row[]> {
  const rows = addedLines(wt, base, head);
  const skip = new Set(rows.map(([p, n]) => `${p}:${n}`));
  const files = new Map<string, { src: string; docs: Set<number>; old: Set<string> }>();
  const seen = new Map<string, [path: string, line: number, code: string]>();
  for (const [path, n, text] of rows) {
    let file = files.get(path);
    if (!file) {
      const src = show(wt, head, path);
      files.set(path, (file = { src, docs: new Set(await docstringLines(src)), old: reads(show(wt, base, path)) }));
    }
    const c = text.trim().split("  #")[0];
    if (!c || c.startsWith("#") || file.docs.has(n) || !GUARD.test(c)) continue;
    for (const key of [...reads(c)].filter((k) => !file.old.has(k)).sort()) {
      const ident = key.split(".").at(-1)!;
      if (!seen.has(ident)) seen.set(ident, [path, n, c]);
    }
  }
  return [...seen].map(([ident, [path, n, c]]) => {
    const found = writers(wt, head, ident, path, skip);
    const more = found.length > 3 ? ` (+${found.length - 3})` : "";
    const where = found.length ? `ghi ở ${found.slice(0, 3).join(", ")}${more}` : "không có chỗ ghi trong code";
    return ["VALUE_ORIGIN", `${path}:${n}`, enclosing(splitLines(files.get(path)!.src), n), `${ident} | ${where} | ${cut(c, 80)}`];
  });
}

function usedElsewhere(V: Vocabulary, wt: string, head: string, key: string, own: string): boolean {
  const r = spawnSync("git", ["-C", wt, "grep", "-z", "-l", "-F", "-w", "-I", key, head], { encoding: "utf8", maxBuffer: Infinity });
  if (r.status === null || r.status > 1) throw new Error(`scan_triggers: git grep '${key}' failed: ${cut(String(r.stderr || r.error).trim(), 200)}`);
  return r.stdout.split("\0").filter(Boolean).some((row) => {
    const path = afterRev(row, head);
    // Another config file repeating the key is not a reader; a template that renders it is.
    return path !== own && (!V.configExt.has(ext(path)) || path.includes("/templates/"));
  });
}

function addedSettings(wt: string, base: string, head: string, path: string): Map<string, number> {
  let n = 0;
  const settings = new Map<string, number>();
  for (const line of splitLines(git(wt, "diff", "-U0", base, head, "--", path))) {
    if (line.startsWith("@@")) n = newStart(line);
    else if (line.startsWith("+") && !line.startsWith("+++")) {
      const key = CONFIG_KEY.exec(line.slice(1))?.[1].split(".").at(-1);
      if (key && SETTING.test(key) && !settings.has(key)) settings.set(key, n);
      n++;
    }
  }
  return settings;
}

/** A setting the PR adds to a config file that no code reads: declared is not used (swag-openim #66). */
function configUnread(V: Vocabulary, wt: string, base: string, head: string, out: Row[]): void {
  for (const p of changedNames(wt, "d", base, head)) {
    if (!V.configExt.has(ext(p)) || CONFIG_SKIP.test(p)) continue;
    for (const [key, line] of [...addedSettings(wt, base, head, p)].slice(0, 30)) {
      if (!usedElsewhere(V, wt, head, key, p)) out.push(["CONFIG_UNREAD", `${p}:${line}`, "-", key]);
    }
  }
}

function scanPaths(V: Vocabulary, wt: string, base: string, head: string, out: Row[]): void {
  for (const p of changedNames(wt, "d", base, head)) {
    if (matchStart(V.rolloutPath, p)) out.push(["ROLLOUT_MANUAL", `${p}:1`, "-", "(deploy file)"]);
    if (V.flagPaths && matchStart(V.flagPaths, p)) out.push(["FLAG_SLACK", `${p}:1`, "-", `(path matches ${V.flagPathsText})`]);
    const source = V.sourceExt.has(ext(p)) && !isTest(p);
    // #19011 changed only lines inside a file that already calls Go; the changed lines named nothing cross-service.
    const m = source && V.crossFile?.exec(git(wt, "show", `${head}:${p}`));
    if (m) out.push(["CROSS_FILE", `${p}:1`, "-", `(file uses ${m[0]})`]);
    if (source && V.crossDirs && matchStart(V.crossDirs, p)) out.push(["CROSS_SERVICE", `${p}:1`, "-", "(a cross-service client)"]);
  }
}

function scanDescription(V: Vocabulary, desc: string, out: Row[]): void {
  splitLines(readFileSync(desc, "utf8")).forEach((line, i) => {
    if (V.contract?.test(line)) out.push(["CONSUMER_CONTRACT", `description:${i + 1}`, "-", cut(line.trim(), 120)]);
    if (V.descRollout.test(line)) out.push(["ROLLOUT_MANUAL", `description:${i + 1}`, "-", cut(line.trim(), 120)]);
  });
}

function scanDeleted(V: Vocabulary, wt: string, base: string, head: string, out: Row[]): void {
  if (!V.sentry) return;
  for (const p of changedNames(wt, "D", base, head)) {
    if (V.sourceExt.has(ext(p)) && !isTest(p) && V.sentry.test(git(wt, "show", `${base}:${p}`)))
      out.push(["SENTRY_REVIEW", `${p}:-1`, "-", "(sensitive data or Sentry in deleted file)"]);
  }
}

function scanDiff(V: Vocabulary, wt: string, base: string, head: string, out: Row[]): void {
  const seen: Seen = { source: new Map(), contract: new Set(), sentry: new Set(), flags: new Map() };
  let path: string | null = null;
  let hunk: Change[] = [];
  let newNo = 0;
  let oldNo = 0;
  const flush = () => {
    if (path && hunk.length) scanHunk(V, wt, head, path, hunk, seen, out);
    hunk = [];
  };
  const globs = [...V.sourceExt].sort().map((e) => `*.${e}`);
  for (const line of splitLines(git(wt, "diff", "-U3", base, head, "--", ...globs))) {
    if (line.startsWith("diff --git")) {
      flush();
      path = null;
    } else if (line.startsWith("+++ ")) path = newPath(line);
    else if (line.startsWith("--- ")) continue;
    else if (line.startsWith("@@")) {
      flush();
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)!;
      [oldNo, newNo] = [Number(m[1]), Number(m[2])];
    } else if (path && line.startsWith("-")) hunk.push(["-", oldNo++, line.slice(1)]);
    else if (path && (line.startsWith("+") || line.startsWith(" "))) {
      hunk.push([line[0], newNo++, line.slice(1)]);
      if (line[0] === " ") oldNo++;
    }
  }
  flush();
}

export async function scanTriggers(wt: string, base: string, head: string, desc?: string): Promise<Row[]> {
  // Loaded before any git work: a bad pipeline.json stops the run before any output.
  const V = loadTriggers();
  const out: Row[] = [];
  scanPaths(V, wt, base, head, out);
  if (desc) scanDescription(V, desc, out);
  configUnread(V, wt, base, head, out);
  scanDeleted(V, wt, base, head, out);
  scanDiff(V, wt, base, head, out);
  out.push(...(await valueOrigins(wt, base, head)));
  return out;
}

export function formatRows(rows: Row[]): string {
  if (!rows.length) return "NONE\n";
  const unique = new Map<string, Row>();
  for (const row of rows) {
    const key = `${row[0]}\t${row[1]}`;
    if (!unique.has(key)) unique.set(key, row);
  }
  return [...unique.values()].map((row) => `${row.join("\t")}\n`).join("");
}

if (isMain(import.meta)) {
  const [wt, base, head, desc] = process.argv.slice(2);
  try {
    process.stdout.write(formatRows(await scanTriggers(wt, base, head, desc)));
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
