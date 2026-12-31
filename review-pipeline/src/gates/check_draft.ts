// check_draft <draft.md> --triggers T.tsv --expected E.tsv --wt <worktree> [--labels a,b]
// On #19233 every gate that existed was a WARNING or a human read; these are the checks that must stop the post.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { splitLines } from "../scan/git.ts";
import { PLANNED_EVENT } from "./build_payload.ts";
import { loadTriggers, pyRegex } from "../scan/triggers_config.ts";
import * as consumerImpact from "./consumer_impact.ts";
import { localPaths } from "./local_paths.ts";
import { escapeRe, head, readText, repr, reprList } from "./python.ts";
import { commentTable } from "./seen_from_table.ts";
import { byBytes } from "./shell.ts";
import { isMain } from "../is_main.ts";

export const DEFAULT_POINTS = ["Breaks current production behaviour", "Feature flag", "Serious bug", "Architecture", "Style and conventions", "AI misuse", "Hard to follow"];
export const POINTS = [...DEFAULT_POINTS];

// Every pattern keeps Python's meaning of \w and \b: the drafts are Vietnamese, which ASCII boundaries cut apart.
const re = (pattern: string) => pyRegex(pattern);
const all = (pattern: string, text: string) => {
  const one = pyRegex(pattern);
  return [...text.matchAll(new RegExp(one.source, `${one.flags}g`))];
};
const has = (pattern: string, text: string) => re(pattern).test(text);
const count = (text: string) => [...text].length;

// Keep in sync with "Voice of the review" and "House style" in
// /Users/hiiamtrong/Works/Sotatek/slive/swag-server-review/AGENTS.local.md
export const BANNED: [string, string][] = [
  ["—", "em dash"], [String.raw`(?i)\bmutants?\b`, '"mutant"'], [String.raw`\bApproving\.`, '"Approving."'],
  [String.raw`\bFlagging:`, '"Flagging:"'], ["(?i)I have tests for them if you want them", "câu kết cố định"],
  [String.raw`\d+ of \d+ mutants`, "thống kê mutant"], [String.raw`\(\d+ passed\)`, "thống kê pytest"],
  ["Clear in 30 seconds", "nhãn điểm 7 sai"], [String.raw`(?m)^\s*[🔴🟠🟡🟢]`, "prefix mức độ"],
  [String.raw`(?i)could potentially|it's worth noting`, "cụm AI"],
  // Added 20/10 after #18541: sentences that read as a report about the tooling, not as a colleague talking.
  [String.raw`(?i)\bin several ways\b`, 'kể công cụ: "in several ways"'],
  [String.raw`(?is)\bI broke\b[^\n]{0,200}\bcaught\b`, 'kể công cụ: "I broke ... caught"'],
  [String.raw`(?i)\b(?:which|as) we agreed\b`, "nhắc lại thoả thuận cũ"],
  // Added 23/12 after #20195: "I'd fix those two first." ranks them over findings the body never names.
  [String.raw`(?i)\bfix (?:those|these|them|both)\b[^.\n]{0,30}\bfirst\b(?=\s*(?:[.!,;)]|$))`, 'xếp thứ tự mà không nói trước cái gì: nói lý do của verdict'],
  [String.raw`(?i)\bapprovals? (?:was|were) dismissed\b`, "nhắc việc approval của người khác: báo Han trên Slack, không để trong review"],
];

export const bannedHits = (text: string) => BANNED.flatMap(([pattern, name]) => {
  const hit = text.match(re(pattern));
  return hit ? [[name, hit[0]] as const] : [];
});

export const results: string[] = [];
const POINTER = String.raw`https?://\S+|evidence/\S+|[\w./-]+\.\w+:\d+`;
// An agreement is read again from a URL, an evidence file, a file:line, a comment id, a commit, a PR/issue number or a dated note; "đã hỏi" alone is not.
const AGREE_POINTER = String.raw`https?://\S+|evidence/\S+|[\w./-]+\.\w+:\d+|(?<![\w.])\d{7,}(?![\w.])|\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b|#\d{2,}|\b\d{4}-\d{2}-\d{2}\b`;
const DELETER_WINDOW = 80;

let vocabulary: ReturnType<typeof loadTriggers> | undefined;
const vocab = () => (vocabulary ??= loadTriggers());

/** Compare sentences without caring about case, backticks, quotes, spacing or the final full stop. */
const norm = (text: string) => text.replace(/[`"'“”]/g, "").replace(/\s+/g, " ").trim().toLowerCase().replace(/[.,;:]+$/, "");

const strip = (text: string, chars: string) => {
  let from = 0;
  let to = text.length;
  while (from < to && chars.includes(text[from]!)) from++;
  while (to > from && chars.includes(text[to - 1]!)) to--;
  return text.slice(from, to);
};

export const quoteInBody = (quote: string, body: string) => !!strip(quote, '" `') && norm(body).includes(norm(quote));

/** The first run of n words that appears twice in the posted text (code blocks excluded), or null. */
export function repeatedPhrase(text: string, n = 8): string | null {
  const words = text.replace(/```[\s\S]*?```/g, " ").toLowerCase().match(/[a-z0-9_']+/g) ?? [];
  const seen = new Map<string, number>();
  for (let i = 0; i <= words.length - n; i++) {
    const gram = words.slice(i, i + n).join(" ");
    const first = seen.get(gram);
    if (first === undefined) seen.set(gram, i);
    else if (i - first >= n) return gram;
  }
  return null;
}

function say(status: string, code: string, message: string) {
  results.push(status);
  console.log(`DRAFT: ${status.padEnd(6)} ${code.padEnd(12)} ${message}`);
}

const section = (text: string, title: string) => text.match(re(String.raw`(?sm)^## ${escapeRe(title)}[^\n]*\n(.*?)(?=^## |\Z)`))?.[1] ?? null;

function table(body: string | null): string[][] {
  const rows = [];
  for (const line of splitLines(body ?? "")) {
    const cells = strip(line.trim(), "|").split("|").map((cell) => cell.trim());
    if (line.trim().startsWith("|") && [...cells[0]!].some((c) => !"-: ".includes(c)) && cells.length > 2) rows.push(cells);
  }
  return rows.slice(1);
}

function tsv(path: string, kind?: string): string[][] {
  const rows = splitLines(readText(path)).filter((line) => line && line !== "NONE").map((line) => line.split("\t"));
  return rows.filter((row) => kind === undefined || row[0] === kind);
}

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const isSymlink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/** VALUE_ORIGIN values with no line in the section that names them and cites a real write (file.py:line in the worktree, the
 *  name within 2 lines of it) or says there is none: a made-up `file.py:line` does not pass. */
export function originMissing(sec: string, rows: string[][], wt: string): string[] {
  const cited = (ident: string, line: string) =>
    all(String.raw`([\w./-]+\.py):(\d+)`, line).some(([, path, at]) => {
      let source: string[];
      try {
        source = splitLines(readText(resolve(wt, path!)));
      } catch {
        return false;
      }
      return has(String.raw`(?<![A-Za-z0-9])${escapeRe(ident)}`, source.slice(Math.max(0, Number(at) - 3), Number(at) + 2).join("\n"));
    });
  const idents = [...new Set(rows.map((row) => row[3]!.split(" | ")[0]!))];
  return idents.filter((ident) => !splitLines(sec).some((line) => has(String.raw`\b${escapeRe(ident)}\b`, line) && (line.includes("không có chỗ ghi") || cited(ident, line))));
}

// RULES is the project's rule dir and the global one joined by the path delimiter, the project first (the extension sets it).
function template(rules: string | null | undefined): string | undefined {
  return (rules ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, "draft_template.md")).find(isFile);
}

/** A project whose draft_template.md numbers its points is checked against those points, because this repo asks
 *  five and another asks seven. No template means this checker's own list. */
export function pointsFromTemplate(rules: string | null | undefined): string[] {
  const tpl = template(rules);
  const labels = tpl ? all(String.raw`(?m)^\d+\. (.+?): *$`, readText(tpl)).map((m) => m[1]!) : [];
  return labels.length ? labels : DEFAULT_POINTS;
}

/** The word limit a template sets with `<!-- body budget: N words -->`, or null when it sets none. */
export function bodyBudget(rules: string | null | undefined): number | null {
  const tpl = template(rules);
  const found = tpl ? readText(tpl).match(re(String.raw`<!--\s*body budget:\s*(\d+)\s*words?\s*-->`)) : null;
  return found ? Number(found[1]) : null;
}

export function checkLocalPaths(posted: string) {
  const hits = localPaths([posted]);
  say(hits.length ? "FAIL" : "PASS", "body-local-path", hits.length ? `text sẽ post trỏ đường dẫn chỉ máy này có: ${reprList(hits)}` : "không trỏ đường dẫn local nào");
}

export function checkBodyLength(body: string, rules: string | null | undefined) {
  const budget = bodyBudget(rules);
  if (budget === null) return say("MANUAL", "body-length", "template không đặt `body budget`: chỉ người kiểm");
  const n = body.split(/\s+/).filter(Boolean).length;
  say(n > budget ? "FAIL" : "PASS", "body-length", n > budget ? `body ${n} từ, hạn ${budget}: cắt bớt` : `body ${n} từ, trong hạn ${budget}`);
}

const answered = (body: string, i: number, label: string) => body.match(re(String.raw`(?m)^${i}\. ${escapeRe(label)}: (Yes|No issue|No|N/A)\b`))?.[1] ?? null;
const yesPoints = (body: string, labels: string[]) => labels.flatMap((label, k) => (has(String.raw`(?m)^${k + 1}\. ${escapeRe(label)}: Yes\b`, body) ? [k + 1] : []));

export function checkPoints(body: string, event: string | null) {
  const missing = POINTS.flatMap((label, k) => (answered(body, k + 1, label) === null ? [k + 1] : []));
  say(missing.length ? "FAIL" : "PASS", "7points", missing.length ? `thiếu/sai nhãn điểm ${reprList(missing)}` : "đủ 7 điểm, đúng nhãn");
  const yes = yesPoints(body, POINTS);
  say(yes.length && event !== "REQUEST_CHANGES" ? "FAIL" : "PASS", "yes=>RC", `Yes ở ${yes.length ? reprList(yes) : "không điểm nào"}, event ${event ?? "None"}`);
}

export const SUMMARY = "Tóm tắt cho người duyệt";
export const AUTHOR_TODO = "Để được approve, tác giả cần làm:";
export const AFTER_DEPLOY = "Sau khi merge và deploy lên dev";
export const FOR_THEO = "Cần Theo quyết hoặc biết:";

/** Text of the `**label**` block up to the next bold label line, or null when the label is missing. */
const labelled = (sec: string, label: string) =>
  sec.match(re(String.raw`(?ms)^\*\*${escapeRe(label)}[^\n]*\n(.*?)(?=^\*\*[^\n]*:\*\*[ \t]*$|\Z)`))?.[1] ?? null;

/** Only a project whose draft_template.md has the Tóm tắt section is held to it: the other projects share this checker. */
export function summaryRequired(): boolean {
  const tpl = template(process.env.RULES);
  return !!tpl && readText(tpl).includes(`## ${SUMMARY}`);
}

/** The last approver reads the draft top-down: verdict, what the author must do, what waits for dev. Evidence tables come after it. */
export function checkSummary(text: string, body: string, event: string | null) {
  const sec = section(text, SUMMARY);
  if (sec === null) return say("FAIL", "summary", `thiếu mục "## ${SUMMARY}" (đầu bản nháp, ngay sau header): kết luận, việc của tác giả, việc sau deploy`);
  const blocks = new Map([AUTHOR_TODO, AFTER_DEPLOY, FOR_THEO].map((label) => [label, labelled(sec, label)]));
  const absent = [...blocks].filter(([, block]) => block === null).map(([label]) => label);
  if (absent.length) return say("FAIL", "summary", `mục tóm tắt thiếu nhãn in đậm: ${reprList(absent)}`);
  const todo = all(String.raw`(?m)^- \[[ x]\] (.+)$`, blocks.get(AUTHOR_TODO)!).map((m) => m[1]!);
  const loose = todo.filter((item) => !has(POINTER, item));
  const yes = yesPoints(body, POINTS);
  // A COMMENT for a risk nobody could verify has nothing to ask of the author: it says so, and names the risk for the approver.
  const openRisk = event === "COMMENT" && !yes.length && blocks.get(AUTHOR_TODO)!.includes("Không còn việc nào chặn merge.") && !/^[\s-]*Không có[\s.]*$/.test(blocks.get(FOR_THEO)!);
  if (event !== "APPROVE" && !todo.length && !openRisk) say("FAIL", "summary-todo", `event ${event ?? "None"} mà "${AUTHOR_TODO}" không có dòng "- [ ] ..." nào: tác giả phải biết làm gì thì mới được approve`);
  else if (loose.length) say("FAIL", "summary-todo", `việc của tác giả phải trỏ file:dòng, URL hay evidence/: "${head(loose[0]!, 60)}..."`);
  else say("PASS", "summary-todo", todo.length ? `${todo.length} việc của tác giả` : "không còn việc nào chặn merge");
  for (const label of [AFTER_DEPLOY, FOR_THEO])
    if (!blocks.get(label)!.trim()) say("FAIL", "summary", `"${label}" để trống: ghi các dòng "- [ ] ..." hoặc "Không có."`);
  const rows = new Map(all(String.raw`(?m)^\|\s*(\d)\s*\|[^|\n]*\|\s*(Yes|No issue|No|N/A)\s*\|`, sec).map((m) => [m[1]!, m[2]!]));
  const mismatch = POINTS.flatMap((label, k) => {
    const said = body.match(re(String.raw`(?m)^${k + 1}\. ${escapeRe(label)}: (Yes|No issue|No|N/A)\b`))?.[1];
    return said && rows.get(String(k + 1)) !== said ? [`${k + 1}: tóm tắt ${rows.get(String(k + 1)) ?? "None"}, body ${said}`] : [];
  });
  say(mismatch.length ? "FAIL" : "PASS", "summary-points", mismatch.length ? `bảng 7 điểm trong tóm tắt lệch body (${mismatch[0]})` : "bảng 7 điểm trong tóm tắt khớp body");
  if (todo.length < yes.length) say("MANUAL", "summary-yes", `${yes.length} điểm Yes nhưng chỉ ${todo.length} việc cho tác giả: mỗi điểm Yes cần được một việc phủ (một việc phủ hai điểm thì bỏ qua)`);
}

// Same shape as the block build_payload turns into an inline comment; a heading that does not match is dropped without a word.
const INLINE_BLOCK = String.raw`(?sm)^### \d+\. ` + "`([^`]+)`" + String.raw` L(\d+)(?:-L(\d+))? \((?:RIGHT|LEFT)\)\s*\n\n\*\*Comment \(EN, sẽ post\):\*\*\n\n(.*?)\n\n\*\*Vì sao`;
const CODE_LINE = "`" + String.raw`[\w./-]+\.(?:py|go|tsx?|jsx?|sql|sh|ya?ml|json|toml|md|java|rb|rs|html|css):\d+(?:-\d+)?` + "`";
// A line the author fills in to say why this review has no inline comment (a PR-level finding, or the reviewer already commented the lines); the template's own `<...>` placeholder does not count.
const INLINE_WAIVER = String.raw`(?m)^\*\*Không inline vì:\*\*[ \t]*([^\s<].*)$`;

/** `<!-- inline: required -->` in the template turns a missing inline comment from MANUAL into FAIL; a project without it keeps MANUAL. */
export function inlineRequired(rules: string | null | undefined): boolean {
  const tpl = template(rules);
  // On a line of its own, so prose that quotes it does not switch the gate on.
  return !!tpl && has(String.raw`(?m)^<!--\s*inline:\s*required\s*-->\s*$`, readText(tpl));
}

/** A finding tied to a line goes in an inline comment the author can apply with a click, not only in the body (#19323: a type-hint
 *  finding on four lines sat in the body of four reviews with no inline comment). */
export function checkInline(text: string, body: string, event: string | null = null, required = false) {
  const marked = all(String.raw`(?m)^\*\*Comment \(EN, sẽ post\):\*\*`, text).length;
  const blocks = all(INLINE_BLOCK, text);
  if (marked !== blocks.length) say("FAIL", "inline-form", `${marked} khối "Comment (EN, sẽ post)" nhưng build_payload chỉ đọc được ${blocks.length}: heading phải là "### N. \`path\` L12 (RIGHT)" rồi dòng trống, "**Comment (EN, sẽ post):**", "**Vì sao"`);
  // shortcut: one block passes whatever the number of Yes (one block can cover several), count findings per file if agents start adding a token block
  if (blocks.length) return say("PASS", "inline", `${blocks.length} inline comment trong ${new Set(blocks.map((b) => b[1])).size} file`);
  const yes = yesPoints(body, POINTS.slice(0, 6));
  const cited = all(CODE_LINE, body).map((m) => m[0]);
  if (!yes.length && !cited.length && event !== "REQUEST_CHANGES") return say("PASS", "inline", "không có finding nào cần gắn dòng");
  const reasons = [];
  if (yes.length) reasons.push(`điểm ${reprList(yes)} trả lời Yes`);
  if (cited.length) reasons.push(`body trỏ ${cited[0]}`);
  if (event === "REQUEST_CHANGES") reasons.push("event REQUEST_CHANGES");
  const why = reasons.join(", ");
  if (!required) return say("MANUAL", "inline", `không có inline comment mà ${why}: finding gắn dòng nên là inline kèm \`suggestion\` (AGENTS.local.md:197, :426); bỏ qua nếu là finding cấp PR (mô tả, nhãn, stack)`);
  // A quoted example is not a waiver.
  const waiver = text.replace(/```[\s\S]*?```/g, "").match(re(INLINE_WAIVER));
  if (waiver) say("MANUAL", "inline", `không có inline comment, draft nói: ${head(waiver[1]!.trim(), 120)}: Theo đọc lý do`);
  else say("FAIL", "inline", `không có inline comment mà ${why}: viết khối inline kèm \`suggestion\`, hoặc điền dòng "**Không inline vì:** <lý do>" nếu finding là cấp PR hay dòng đó đã có người comment`);
}

export function checkRisk(text: string, event: string | null, override: boolean) {
  const txt = text.match(re(String.raw`(?m)^- \*\*Rủi ro chưa kiểm:\*\*[ \t]*(.*)$`))?.[1]!.trim() ?? "";
  const risky = !!txt && !has(String.raw`(?i)^(?:không|không có|none|n/a)\.?\Z`, txt);
  const bad = event === "APPROVE" && risky && !override;
  say(bad ? "FAIL" : "PASS", "risk", bad ? `APPROVE khi "Rủi ro chưa kiểm" = ${repr(head(txt, 70))} (AGENTS.local.md:322)` : `rủi ro chưa kiểm: ${risky ? "có" : "không"}, event ${event ?? "None"}`);
  const unchecked = all(String.raw`(?m)^\|[^|\n]*\|[^|\n]*\|[^|\n]*\|\s*\**chưa kiểm`, section(text, "Comment đã có") ?? "");
  say(unchecked.length && event === "APPROVE" && !override ? "FAIL" : "PASS", "unchecked", `${unchecked.length} comment "chưa kiểm", event ${event ?? "None"}`);
}

/** git grep -P pattern for the definition of `name`: def, func, function, fn, fun, sub, a JS assignment, or a Java-style method. */
export function sourceDef(name: string): string {
  const n = escapeRe(name);
  return String.raw`(?:\b(?:def|func|function|fn|fun|sub)\s+(?:\([^)]*\)\s*)?${n}\b` +
    String.raw`|\b${n}\s*[:=]\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>)` +
    String.raw`|\b(?:public|private|protected|static|internal)[\w<>\[\], ?]*\s+${n}\s*\()`;
}

const git = (wt: string, ...args: string[]) => spawnSync("git", ["-C", wt, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout ?? "";

const definitions = (wt: string, name: string): [string, number][] =>
  splitLines(git(wt, "grep", "-n", "-P", sourceDef(name), "HEAD")).map((row) => [row.split(":")[1]!, Number(row.split(":")[2])]);

// A function named as the deleter at the source must itself call something that removes data (the repo's `delete` vocabulary).
const deletesSomething = (wt: string, name: string) =>
  definitions(wt, name).some(([path, line]) => vocab().delete.test(splitLines(git(wt, "show", `HEAD:${path}`)).slice(line, line + DELETER_WINDOW).join("\n")));

// A TTL index deletes by the database itself, so no function can be named. Accepted only when the row is that very
// delete site, the scanner saw `expireAfterSeconds` there, and the line at HEAD still says it.
function ttlIndex(wt: string, deletes: string[][], site: string, source: string): boolean {
  const cited = source.match(/\bTTL\b[^`]*`([^`\s]+):(\d+)`/);
  if (!cited) return false;
  const at = `${cited[1]}:${cited[2]}`;
  const ttl = "expireAfterSeconds";
  return strip(site, "` ") === at && deletes.some((one) => one[1] === at && one.slice(2).join(" ").includes(ttl))
    && (splitLines(git(wt, "show", `HEAD:${cited[1]}`))[Number(cited[2]) - 1]?.includes(ttl) ?? false);
}

export function checkDeletes(text: string, body: string, deletes: string[][], wt: string, root: string, event: string | null, override: boolean, final = true) {
  if (!deletes.length) return say("PASS", "data-delete", "diff không có điểm xoá");
  const rows = table(section(text, "Dữ liệu bị xoá"));
  const short = (row: string[]) => row[1]!.split("/").at(-1)!;
  if (!rows.length) return say("FAIL", "data-delete", `diff có ${deletes.length} điểm xoá (${deletes.map(short).join(", ")}) mà bản nháp không có bảng "## Dữ liệu bị xoá"`);
  const joined = rows.map((row) => row.join("|")).join("\n");
  for (const site of deletes) {
    const listed = joined.includes(short(site));
    say(listed ? "PASS" : "FAIL", "data-site", `${short(site)} (${site[2]}) ${listed ? "có" : "chưa có"} dòng trong bảng`);
  }
  for (const row of rows) {
    if (row.length < 8) {
      say("FAIL", "data-row", `dòng ${repr(row[0]!)} thiếu cột (cần 8)`);
      continue;
    }
    const [, , loses, , source, truth, sentence, proof] = row as [string, string, string, string, string, string, string, string];
    const fn = source.match(re("`(\\w+)`"))?.[1];
    const defined = !!fn && definitions(wt, fn).length > 0;
    // A row the draft marks `N/A:` claims there is no deleter (a false alarm of the scanner): the name still has to exist, it need not delete.
    const none = has(String.raw`(?i)^n/?a\b`, truth);
    const ttl = ttlIndex(wt, deletes, row[0]!, source);
    const real = ttl || (defined && (none || deletesSomething(wt, fn!)));
    const why = ttl ? "TTL index của database, dòng đó ở HEAD có expireAfterSeconds" : real
      ? none ? "có def, dòng N/A nên không cần lệnh xoá" : `có def và trong ${DELETER_WINDOW} dòng sau có lệnh xoá`
      : defined ? `có def nhưng không có lệnh xoá nào trong ${DELETER_WINDOW} dòng sau (khớp triggers.delete)` : "không tìm thấy def hay func (database tự xoá theo TTL thì ghi: TTL index `path:line`, đúng dòng ở cột điểm xoá)";
    say(real ? "PASS" : "FAIL", "data-source", `lệnh xoá ở nguồn ${repr(source)}: ${why}`);
    // Comparing with develop let #19233 pass: develop deleted even more. Only the source of truth can accept a loss.
    const agreed = has(String.raw`(?i)^đồng ý`, truth);
    const unsure = !truth || has(String.raw`(?i)^(chưa kiểm|không\b|\?)`, truth);
    say(unsure && event === "APPROVE" && !override ? "FAIL" : "PASS", "data-truth", `nguồn thật: ${repr(truth)}, event ${event ?? "None"}`);
    if (agreed && !has(AGREE_POINTER, truth)) say("FAIL", "data-agree", `"đồng ý" phải trỏ tới nơi đọc được (URL, evidence/..., file:dòng, id comment, commit, #PR hay ngày duyệt): ${repr(truth)}`);
    const counts = all(String.raw`(\d+)\s*(?:→|->)\s*(\d+)`, loses);
    const shrink = counts.some((m) => Number(m[2]) < Number(m[1]));
    // "The body then says what is deleted and why that is accepted": a loss the source agrees with is still stated.
    if (shrink && final) {
      const quote = strip(sentence, '" `');
      const ok = quoteInBody(quote, body);
      say(ok ? "PASS" : "FAIL", "data-body", `PR head giảm ${repr(loses)}; câu trong body: ${repr(head(quote, 50))} ${ok ? "có" : "không có"}`);
    }
    const probe = shrink && !agreed;
    const file = strip(proof, "` -") ? resolve(root, strip(proof, "` ")) : null;
    const exists = !!file && isFile(file);
    const evidence = exists ? readText(file) : "";
    const numbers = new Set(counts.flatMap((m) => [m[1]!, m[2]!]));
    const missing = shrink ? [...numbers].filter((n) => !has(String.raw`(?<!\d)${n}(?!\d)`, evidence)).sort(byBytes) : [];
    const ok = exists && !missing.length && (!probe || (evidence.includes("before") && evidence.includes("after")));
    const verdict = ok ? "có" : !exists ? "không có file" : missing.length ? `thiếu số ${reprList(missing)} của ${repr(loses)}` : "cần before/after";
    say(ok ? "PASS" : "FAIL", "data-evid", `${repr(proof)}: ${verdict}${probe && ok ? ", cần before/after vì mất mà nguồn chưa đồng ý" : ""}`);
  }
}

export function checkRollout(text: string, body: string, labels: string[], event: string | null, override: boolean, final = true) {
  const sec = section(text, "Bước chạy tay") ?? "";
  const keys = ["Ai chạy", "Con số an toàn", "Lệnh chứng minh đã xong"];
  const miss = keys.filter((key) => !has(String.raw`${key}:\**[ \t]*\S`, sec));
  say(miss.length ? "FAIL" : "PASS", "rollout", miss.length ? `diff có bước chạy tay; thiếu ${reprList(miss)} (#18729 bị revert vì thế)` : "đủ ba dòng");
  const unknown = keys.filter((key) => has(String.raw`${key}:\**[ \t]*chưa`, sec));
  say(unknown.length && event === "APPROVE" && !override ? "FAIL" : "PASS", "rollout-gap", `${unknown.length ? reprList(unknown) : "không dòng nào"} còn "chưa", event ${event ?? "None"} (#18729: approve chấp nhận bước viết tay không số, không lệnh kiểm)`);
  if (final && !labels.some((label) => label.startsWith("release/"))) {
    const ok = body.includes("release/") || override;
    say(ok ? "PASS" : "FAIL", "release-lbl", `nhãn ${reprList(labels)}, không có release/*; body ${ok ? "có" : "không"} nêu (AGENTS.local.md:212)`);
  }
}

const pathOf = (site: string) => (site.includes(":") ? site.slice(0, site.lastIndexOf(":")) : site);

/** A file that already talks to another service changed, but not necessarily the call: the draft says why that call is untouched, or follows it. */
export function checkCrossFile(text: string, rows: string[][], event: string | null, override: boolean) {
  const lines = splitLines(section(text, "Request thật qua service kia") ?? "");
  for (const row of rows) {
    const path = pathOf(row[1]!);
    const tail = path.split("/").slice(-2).join("/");
    const line = lines.find((l) => l.includes(tail)) ?? "";
    const ok = line.includes("evidence/") || has(String.raw`(?i)không (đụng|liên quan).{15,}`, line) || (line.includes("chưa kiểm") && event !== "APPROVE") || override;
    say(ok ? "PASS" : "FAIL", "cross-file", `${path} ${row[3]}: ${ok ? "đã nêu" : `chưa có dòng nêu "${tail}" với "không đụng đường gọi: <lý do>" hay evidence/`}`);
  }
}

export function checkConfig(text: string, rows: string[][], event: string | null, override: boolean) {
  const lines = splitLines(section(text, "Cấu hình khai báo mà code không đọc") ?? "");
  for (const row of rows) {
    const key = row[3]!;
    const line = lines.find((l) => has(String.raw`\b${escapeRe(key)}\b`, l)) ?? "";
    const unread = has("(?i)không ai đọc", line);
    const ok = unread || has(POINTER, line);
    say(ok ? "PASS" : "FAIL", "config-unread", `${row[1]} ${key}: ${ok ? 'có chỗ đọc, bằng chứng hay "không ai đọc"' : 'khai báo mà không thấy code đọc; nêu tên khoá cùng file:dòng đọc nó, URL, evidence/ hay "không ai đọc"'}`);
    if (unread && event === "APPROVE" && !override) say("FAIL", "config-gap", `${key}: "không ai đọc" mà vẫn APPROVE (swag-openim #66: khai báo không có nghĩa là được dùng)`);
  }
}

const realOrResolved = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));

// The evidence of one `checked |` line: a file under this PR's evidence folder that names the head, the path and one PASS result.
function sentryEvidence(ref: string, path: string, root: string, headSha: string, pr: string | null): boolean {
  if (!pr || !/^\d+$/.test(pr) || !headSha) return false;
  const evidenceRoot = join(root, "evidence");
  const base = join(evidenceRoot, pr);
  const file = realOrResolved(resolve(root, ref));
  if (isSymlink(evidenceRoot) || isSymlink(base) || !ref.startsWith(`evidence/${pr}/`) || !consumerImpact.inside(realOrResolved(base), file) || !isFile(file)) return false;
  const evidence = readText(file);
  const lines = splitLines(evidence);
  const found = all("(?m)^Result:.*$", evidence).map((m) => m[0]);
  return lines.includes(`Reviewed head: ${headSha}`) && lines.includes(`Sentry path: ${path}`) && found.length === 1 && has(String.raw`^Result: PASS .{10,}\Z`, found[0]!);
}

/** Require a per-file disposition; matching evidence is not proof the probe is correct. */
export function checkSentry(text: string, rows: string[][], event: string | null, root: string, headSha: string, pr: string | null) {
  const lines = splitLines(section(text, "Kiểm tra Sentry") ?? "");
  for (const row of rows) {
    const path = pathOf(row[1]!);
    const prefix = `- \`${path}\`: `;
    const values = lines.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
    let ok = false;
    if (values.length === 1) {
      const value = values[0]!;
      if (value.startsWith("not-applicable | ")) {
        const reason = value.slice("not-applicable | ".length).trim();
        ok = count(reason) >= 20 && !has(String.raw`(?i)^(chưa|unknown|n/a|không biết)`, reason);
      } else if (value.startsWith("checked | ")) {
        ok = sentryEvidence(strip(value.slice("checked | ".length).trim(), "`"), path, root, headSha, pr);
      }
    }
    say(ok ? "PASS" : event === "APPROVE" ? "FAIL" : "MANUAL", "sentry", `${path}: ${ok ? "có hồ sơ, cần người kiểm probe" : "thiếu hồ sơ Sentry hợp lệ, chưa thể APPROVE"}`);
  }
}

type Args = { triggers: string; expected: string; wt: string; draft: string; labels: string; pr: string | null; changed?: string };

const headOf = (wt: string) => git(wt, "rev-parse", "HEAD").trim();

function checkConsumers(a: Args, text: string, event: string | null, root: string, final: boolean) {
  const contract = tsv(a.triggers, "CONSUMER_CONTRACT").length > 0;
  if (!a.pr || !/^\d+$/.test(a.pr)) {
    if (contract) say("FAIL", "consumer", "cần --pr để kiểm consumer impact");
    return;
  }
  const path = join(root, "evidence", a.pr, "consumer-impact.json");
  const changed = a.changed ? consumerImpact.readChanged(a.changed) : undefined;
  const errors = consumerImpact.check(path, headOf(a.wt), contract, section(text, "Consumer impact") ?? "", event ?? undefined, a.wt, changed);
  for (const error of errors) say("FAIL", "consumer", error);
  if (errors.length || (!contract && !existsSync(path))) return;
  // Not named `consumer`: pipeline_ui files that name under step 04, and a step 04 that waits for a human is the bug this avoids.
  if (final) say("MANUAL", "consumer-review", "hồ sơ đủ cấu trúc; người kiểm citation, coverage và kết luận");
  else say("PASS", "consumer", "hồ sơ consumer đủ cấu trúc tại bước 04; truy vết và kết luận kiểm ở bước 05");
}

// The checks of step 04. `final` is false when the body is not written yet (gate 04): the checks that quote the body wait for gate 05.
function runOutside(a: Args, text: string, body: string, event: string | null, override: boolean, root: string, final: boolean) {
  checkDeletes(text, body, tsv(a.triggers, "DATA_DELETE"), a.wt, root, event, override, final);
  checkConsumers(a, text, event, root, final);
  if (tsv(a.triggers, "ROLLOUT_MANUAL").length) checkRollout(text, body, a.labels.split(",").filter(Boolean), event, override, final);
  if (final && tsv(a.triggers, "FLAG_SLACK").length) {
    say(body.includes("Heads up") ? "PASS" : "FAIL", "flag", "câu cờ migration/tiền trong body (AGENTS.local.md:209, :360)");
    say("MANUAL", "flag-slack", "đã báo trên Slack: chỉ người kiểm được");
  }
  if (tsv(a.triggers, "CROSS_SERVICE").length) {
    const sec = section(text, "Request thật qua service kia") ?? "";
    const ok = sec.includes("evidence/") || (sec.includes("chưa kiểm") && (event !== "APPROVE" || override));
    say(ok ? "PASS" : "FAIL", "cross", `theo request thật qua service kia (#19011, AGENTS.local.md:282): ${sec.includes("evidence/") ? "có bằng chứng" : sec ? "chưa kiểm" : "thiếu mục"}, event ${event ?? "None"}`);
  }
  let rows = tsv(a.triggers, "CROSS_FILE");
  if (rows.length) checkCrossFile(text, rows, event, override);
  rows = tsv(a.triggers, "CONFIG_UNREAD");
  if (rows.length) checkConfig(text, rows, event, override);
  rows = tsv(a.triggers, "SENTRY_REVIEW");
  if (rows.length && final) checkSentry(text, rows, event, root, headOf(a.wt), a.pr);
}

const posted = (label: string, text: string) => all(String.raw`(?s)\*\*${label} \(EN, sẽ post\):\*\*\n\n(.*?)\n\n\*\*Vì sao`, text).map((m) => m[1]!);

export function cli(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        triggers: { type: "string" }, expected: { type: "string" }, wt: { type: "string" }, labels: { type: "string" }, step: { type: "string" },
        rv: { type: "string" }, "evid-root": { type: "string" }, pr: { type: "string" }, changed: { type: "string" },
      },
    });
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  const { values, positionals } = parsed;
  const rv = values.rv ?? process.env.RV;
  if (positionals.length !== 1 || !values.triggers || !values.expected || !values.wt || rv === undefined || (values.step !== undefined && values.step !== "04")) {
    console.error("usage: check_draft <draft.md> --triggers T.tsv --expected E.tsv --wt <worktree> [--labels a,b] [--step 04] [--rv DIR] [--evid-root DIR] [--pr N] [--changed FILE]");
    return 2;
  }
  const a: Args = { triggers: values.triggers, expected: values.expected, wt: values.wt, draft: positionals[0]!, labels: values.labels ?? "", pr: values.pr ?? null, changed: values.changed };
  POINTS.splice(0, POINTS.length, ...pointsFromTemplate(process.env.RULES));
  const root = values["evid-root"] || `${rv}/reports/reviews`;
  const text = readText(a.draft);
  const override = has(String.raw`(?m)^- \*\*Theo ghi đè:\*\*[ \t]*[^\s<].*\b\d{1,2}[:h]\d{2}\b`, text);
  const event = text.match(PLANNED_EVENT)?.[1] ?? null;
  const exit = () => (results.includes("FAIL") ? 1 : 0);
  if (values.step === "04") {
    runOutside(a, text, "", event, override, root, false);
    return exit();
  }
  say(event === "APPROVE" || event === "REQUEST_CHANGES" || event === "COMMENT" ? "PASS" : "FAIL", "event", `Planned event = ${event ?? "None"}`);
  const drafted = text.match(re("Reviewed head: `([0-9a-f]{40})`"))?.[1];
  const current = headOf(a.wt);
  const same = !!drafted && drafted === current;
  say(same ? "PASS" : "FAIL", "head", `bản nháp review head ${drafted?.slice(0, 10) ?? "?"}, worktree ở ${current.slice(0, 10) || "?"}${same ? "" : ": head đã đổi hoặc chưa fetch, chạy lại bước 00 và các bước phụ thuộc head"}`);
  const body = text.match(re(String.raw`(?s)\*\*Body \(EN, sẽ post\):\*\*\n\n(.*?)\n\n\*\*Vì sao`))?.[1] ?? "";
  const outgoing = body + posted("(?:Comment|Reply)", text).join("\n");

  // Step 01 checked this table, but the draft is edited after it: a bad row must stop here, not at the post.
  const { errors } = commentTable(text);
  say(errors.length ? "FAIL" : "PASS", "comment-table", errors.length ? errors.join("; ") : "bảng Comment đã có hợp lệ");
  checkLocalPaths(outgoing);
  checkPoints(body, event);
  checkBodyLength(body, process.env.RULES);
  if (summaryRequired()) checkSummary(text, body, event);
  else say("PASS", "summary", "template của project này không có mục Tóm tắt: không kiểm");
  checkInline(text, body, event, inlineRequired(process.env.RULES));
  checkRisk(text, event, override);
  runOutside(a, text, body, event, override, root, true);
  const origins = tsv(a.triggers, "VALUE_ORIGIN");
  if (origins.length) {
    const miss = originMissing(section(text, "Giá trị có thể rỗng do ai ghi") ?? "", origins, a.wt);
    say(miss.length ? "FAIL" : "PASS", "origin", `${origins.length - miss.length}/${origins.length} giá trị đã truy về chỗ ghi${miss.length ? `; thiếu ${miss[0]}…: dòng phải nêu tên giá trị và trích file.py:dòng có thật, tên nằm trong 2 dòng quanh đó` : ""} (#19308: test dựng dữ liệu khác với activate_session thật)`);
    say("MANUAL", "origin-test", "test dựng dữ liệu qua đúng chỗ ghi đó, không tự dựng: chỉ người kiểm được");
  }
  const tests = tsv(a.expected);
  if (tests.length) {
    const sec = section(text, "Test có độc lập với code không") ?? "";
    const miss = tests.map((row) => row[1]!).filter((name) => !sec.includes(name));
    say(miss.length ? "FAIL" : "PASS", "test-indep", `${tests.length - miss.length}/${tests.length} test đã xếp loại${miss.length ? `; thiếu ${miss[0]}…` : ""}`);
  }
  const hits = bannedHits(outgoing);
  say(hits.length ? "FAIL" : "PASS", "voice", hits.length ? `text sẽ post có: [${hits.map(([name, found]) => `(${repr(name)}, ${repr(found)})`).join(", ")}]` : "không có cụm cấm");
  const dup = repeatedPhrase(outgoing);
  say(dup ? "FAIL" : "PASS", "voice-dup", dup ? `cùng một ý viết hai lần: ${repr(dup)}` : "không lặp ý");
  say("MANUAL", "voice-human", "giọng đồng nghiệp, một ý chính: Theo đọc");
  const refs = [...new Set(all(String.raw`evidence/[\w./-]+`, text).map((m) => m[0]))].sort(byBytes);
  const bad = refs.filter((ref) => !existsSync(resolve(root, ref.replace(/[.,)]+$/, ""))));
  say(bad.length ? "FAIL" : "PASS", "evid-refs", bad.length ? `không tồn tại: ${reprList(bad)}` : `${refs.length} đường dẫn bằng chứng đều tồn tại`);
  return exit();
}

if (isMain(import.meta)) process.exitCode = cli(process.argv.slice(2));
