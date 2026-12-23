// review_board [--repo OWNER/NAME] [--reviewer LOGIN] [--author-pattern REGEX] [--no-color] [--json] [--ack N [N ...]]
//
// One terminal screen for "which PR needs me next": every open PR the reviewer has reviewed or was asked to review, grouped by the next
// action. Read-only on GitHub (GET only). A review is stale when the PR head moved since it (the repo dismisses approvals on push, so
// DISMISSED counts too); replies are counted after the reviewer's last review or after the last acknowledgement, whichever is later.
//
// `--ack` records in reports/reviews/.board-ack.json that the replies on those PRs have been read. A later reply or commit brings a PR back.
//
// Settings come from the flags, then REPO / REVIEWER / AUTHOR_PATTERN in the environment, then reports/reviews/tools/.pipeline-env in the
// current directory (written by /review-pr).
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs, promisify } from "node:util";
import { isMain } from "./is_main.ts";
import { pyRegex } from "./scan/triggers_config.ts";

type User = { login: string; type?: string } | null;
export type Note = { user: User; body: string | null; submitted_at?: string; created_at?: string };
export type Review = Note & { state: string; commit_id: string };
export type Pull = { number: number; user: User; title: string; draft: boolean; head: { sha: string } };
export type Row = {
  number: number;
  author: string;
  title: string;
  draft: boolean;
  head: string;
  state: string | null;
  at: string | null;
  behind: number | null;
  human: number;
  bots: number;
  reply_at: string | null;
  bucket: string;
};
export type Failed = { number: number; error: string };
export type Gh = (...args: string[]) => Promise<string>;

// What could not be read from GitHub: it becomes an error row or a message, any other error is a bug and crashes.
export class GhError extends Error {}

const BUCKETS = [
  ["stale", "Review lại", "Review lại: có commit mới hoặc review bị dismiss", "31"],
  ["unreviewed", "Chưa review", "Chưa review", "33"],
  ["reply", "Có phản hồi", "Có phản hồi mới sau review của bạn", "35"],
  ["waiting", "Chờ tác giả", "Chờ tác giả", "36"],
  ["done", "Xong", "Xong: approve trên đúng head", "32"],
] as const;
const SHORT_STATE: Record<string, string> = { APPROVED: "APPROVED", CHANGES_REQUESTED: "CHANGES", COMMENTED: "COMMENTED", DISMISSED: "DISMISSED" };
const ACK_FILE = "reports/reviews/.board-ack.json";
const ENV_FILE = "reports/reviews/tools/.pipeline-env";

// GitHub sends user: null for a deleted account.
const login = (item: { user: User }) => item.user?.login;
const isBot = (item: Note) => item.user?.type === "Bot";
const stamp = (item: Note) => item.submitted_at || item.created_at!;
const latest = (times: string[]) => times.reduce((a, b) => (b > a ? b : a), "") || null;
const newest = (reviews: Review[]) => reviews.reduce<Review | null>((a, b) => (!a || b.submitted_at! > a.submitted_at! ? b : a), null);

// An empty review body is only the wrapper of an inline reply, which is counted on its own.
const others = (me: string, ...lists: Note[][]) => lists.flat().filter((x) => login(x) !== me && (x.body ?? "").trim());

export function classify(pr: Pull, reviews: Review[], inline: Note[], conversation: Note[], commits: { sha: string }[], me: string, acked?: string): Row {
  // Replying in a thread makes GitHub add an empty COMMENTED review on the current commit; it is not a verdict and would hide a stale approve.
  // shortcut: so my own inline-only review (empty body) reads as unreviewed, upgrade if I start sending those.
  const mine = reviews.filter((r) => login(r) === me && r.state !== "PENDING" && (r.state !== "COMMENTED" || (r.body ?? "").trim()));
  let last = newest(mine);
  const head = pr.head.sha;
  // A dismissed duplicate does not end my review while another of mine still stands on this head: the approve posted first is still in force.
  if (last?.state === "DISMISSED") last = newest(mine.filter((r) => r.state !== "DISMISSED" && r.commit_id === head)) ?? last;
  const row: Row = {
    number: pr.number, author: login(pr) ?? "ghost", title: pr.title, draft: pr.draft, head,
    state: last?.state ?? null, at: last?.submitted_at ?? null, behind: 0, human: 0, bots: 0, reply_at: null, bucket: "unreviewed",
  };
  if (!last) return row;
  const seenUntil = latest([last.submitted_at!, acked ?? ""])!;
  const newer = others(me, reviews, inline, conversation).filter((x) => stamp(x) > seenUntil);
  row.bots = newer.filter(isBot).length;
  row.human = newer.length - row.bots;
  // The count falls back to 0 after an ack, so only the time tells whether a reply is a new one.
  row.reply_at = latest(newer.filter((x) => !isBot(x)).map(stamp));
  const at = commits.findIndex((c) => c.sha === last.commit_id);
  // null = the reviewed commit is gone from the branch (force-push or rebase).
  row.behind = at < 0 ? null : commits.length - 1 - at;
  if (last.state === "DISMISSED" || last.commit_id !== head) row.bucket = "stale";
  else if (row.human) row.bucket = "reply";
  else row.bucket = last.state === "APPROVED" ? "done" : "waiting";
  return row;
}

export function age(timestamp: string | null, now: Date): string {
  if (!timestamp) return "";
  const seconds = (now.getTime() - Date.parse(timestamp)) / 1000;
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`;
  return seconds >= 3600 ? `${Math.floor(seconds / 3600)}h` : `${Math.floor(seconds / 60)}m`;
}

// Commits pushed after my review: - never reviewed, = none, +? the reviewed commit was force-pushed away.
function distance(row: Row): string {
  if (row.state === null) return "-";
  if (row.behind === null) return "+?";
  return row.behind ? `+${row.behind}` : "=";
}

export function render(rows: Row[], now: Date, color: boolean, width: number, header: string): string {
  const paint = (code: string, text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const counts = BUCKETS.flatMap(([key, short]) => {
    const n = rows.filter((r) => r.bucket === key).length;
    return n ? [`${short} ${n}`] : [];
  }).join(" · ");
  const out = [paint("1", header), counts || "không có PR nào", ""];
  for (const [key, , label, code] of BUCKETS) {
    const group = rows.filter((r) => r.bucket === key).sort((a, b) => a.number - b.number);
    if (!group.length) continue;
    out.push(paint(`1;${code}`, `${label} (${group.length})`));
    for (const r of group) {
      const replies = `${r.human}${r.bots ? ` +${r.bots}bot` : ""}`;
      const start =
        `  #${String(r.number).padEnd(6)}${r.author.replace(/^Sotatek-/, "").slice(0, 13).padEnd(14)}${(SHORT_STATE[r.state!] ?? "-").padEnd(10)}` +
        `${age(r.at, now).padStart(4)} ${distance(r).padStart(3)} ${replies.padStart(9)}  ${r.draft ? "DRAFT " : ""}`;
      out.push(start + [...r.title].slice(0, Math.max(10, width - start.length)).join(""));
    }
    out.push("");
  }
  out.push(paint("2", "cột: PR, tác giả, review cuối của bạn, tuổi, commit mới sau đó (= không có, +? bị force-push), phản hồi mới"));
  return out.join("\n");
}

// The first shell word of each `export KEY=...` line, quoted the way the extension writes it.
export function readEnvFile(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const found = /^export ([^=]*)=(.*)$/.exec(line);
    if (found) values[found[1]] = firstWord(found[2]);
  }
  return values;
}

function firstWord(text: string): string {
  const part = /\s*(?:'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)|([^\s'"\\]+))/y;
  let word = "";
  let end = 0;
  for (let found = part.exec(text); found; found = part.exec(text)) {
    if (end && /^\s/.test(found[0])) return word;
    const [, single, double, escaped, bare] = found;
    word += single ?? double?.replace(/\\(["\\])/g, "$1") ?? escaped ?? bare;
    end = part.lastIndex;
  }
  if (text.slice(end).trim()) throw new Error(`unbalanced quote in ${ENV_FILE}: ${text}`);
  return word;
}

const exec = promisify(execFile);

async function ghCli(...args: string[]): Promise<string> {
  try {
    return (await exec("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).stdout;
  } catch (error) {
    const { stderr, message } = error as { stderr?: string; message: string };
    throw new GhError(`gh ${args.slice(0, 2).join(" ")}: ${(stderr || message).trim()}`);
  }
}

// gh can exit 0 with a warning or an HTML page on stdout; one unparseable line must read as "cannot read this" (an error row), not a crash.
function parse<T>(endpoint: string, text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new GhError(`gh api ${endpoint}: JSON lỗi (${(error as Error).message})`);
  }
}

async function ghList<T>(gh: Gh, endpoint: string): Promise<T[]> {
  const out = await gh("api", "--paginate", endpoint, "--jq", ".[]");
  return out.split("\n").filter((line) => line.trim()).map((line) => parse<T>(endpoint, line));
}

async function fetchReplies(gh: Gh, repo: string, number: number): Promise<[Review[], Note[], Note[]]> {
  const base = `repos/${repo}`;
  return [
    await ghList<Review>(gh, `${base}/pulls/${number}/reviews?per_page=100`),
    await ghList<Note>(gh, `${base}/pulls/${number}/comments?per_page=100`),
    await ghList<Note>(gh, `${base}/issues/${number}/comments?per_page=100`),
  ];
}

export function readAcks(path = ACK_FILE): Record<string, string> {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

// Remember the newest reply on each PR; later replies still count. False when a PR could not be read.
export async function ack(gh: Gh, repo: string, numbers: number[], me: string, path = ACK_FILE): Promise<boolean> {
  const acks = readAcks(path);
  let complete = true;
  for (const number of numbers) {
    // One PR that cannot be read must not drop the acks of the others.
    let time: string | null;
    try {
      time = latest(others(me, ...(await fetchReplies(gh, repo, number))).map(stamp));
    } catch (error) {
      if (!(error instanceof GhError)) throw error;
      console.error(`#${number}: không đọc được (${error.message})`);
      complete = false;
      continue;
    }
    if (time) acks[`${repo}#${number}`] = time;
    console.log(`#${number}: ${time ? `đã ghi nhận phản hồi đến ${time}` : "chưa có phản hồi nào của người khác"}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  // Replace, not rewrite: a run killed mid-write must not leave a half file that stops every later board run.
  const sorted = Object.fromEntries(Object.entries(acks).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(`${path}.tmp`, `${JSON.stringify(sorted, null, 1)}\n`);
  renameSync(`${path}.tmp`, path);
  return complete;
}

// fetched comes from the candidacy check when it already read the reviews: the same list twice per PR per poll is waste.
export async function load(gh: Gh, repo: string, number: number, me: string, acks: Record<string, string> = {}, fetched?: Review[]): Promise<Row | Failed> {
  const base = `repos/${repo}`;
  // One PR that cannot be read (deleted, timeout) must not blank the whole board.
  try {
    const reviews = fetched ?? (await ghList<Review>(gh, `${base}/pulls/${number}/reviews?per_page=100`));
    const pr = parse<Pull>(`${base}/pulls/${number}`, await gh("api", `${base}/pulls/${number}`));
    const inline = await ghList<Note>(gh, `${base}/pulls/${number}/comments?per_page=100`);
    const conversation = await ghList<Note>(gh, `${base}/issues/${number}/comments?per_page=100`);
    const commits = await ghList<{ sha: string }>(gh, `${base}/pulls/${number}/commits?per_page=100`);
    return classify(pr, reviews, inline, conversation, commits, me, acks[`${repo}#${number}`]);
  } catch (error) {
    if (!(error instanceof GhError)) throw error;
    return { number, error: error.message };
  }
}

async function inBatches<T, R>(items: T[], size: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await task(items[i]);
    }
  }));
  return results;
}

function options(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      reviewer: { type: "string" },
      "author-pattern": { type: "string" },
      "no-color": { type: "boolean" },
      json: { type: "boolean" },
      ack: { type: "boolean" },
    },
  });
  const numbers = positionals.map(Number);
  if (values.ack ? !numbers.length || !numbers.every(Number.isInteger) : numbers.length) {
    throw new Error("usage: review_board [--ack N [N ...]] takes PR numbers, and only after --ack");
  }
  return { ...values, numbers };
}

const pad = (n: number) => String(n).padStart(2, "0");

export async function main(argv: string[], gh: Gh = ghCli): Promise<number> {
  let args: ReturnType<typeof options>;
  try {
    args = options(argv);
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  const saved = existsSync(ENV_FILE) ? readEnvFile(ENV_FILE) : {};
  const pick = (flag: string | undefined, key: string) => flag || process.env[key] || saved[key];
  const repo = pick(args.repo, "REPO");
  const me = pick(args.reviewer, "REVIEWER");
  const pattern = pick(args["author-pattern"], "AUTHOR_PATTERN");
  if (!repo || !me) {
    console.error("thiếu REPO và REVIEWER: truyền --repo/--reviewer, hoặc chạy trong thư mục review đã có reports/reviews/tools/.pipeline-env");
    return 1;
  }
  const found = new Map<number, { author: string; requested: boolean }>();
  try {
    // A pod has no gh login, only the token it was given.
    process.env.GH_TOKEN ||= (await gh("auth", "token", "-h", "github.com", "-u", me)).trim();
    if (args.ack) return (await ack(gh, repo, args.numbers, me)) ? 0 : 1;
    // One open-PR listing answers both questions. The search API used to answer them, but a fine-grained token, which is the only read-only
    // token for a private repo, is often refused there (403), and every row is fetched anyway.
    for (const item of await ghList<Pull & { requested_reviewers: { login: string }[] }>(gh, `repos/${repo}/pulls?state=open&per_page=100`)) {
      found.set(item.number, { author: login(item) ?? "ghost", requested: item.requested_reviewers.some((u) => u.login === me) });
    }
  } catch (error) {
    if (!(error instanceof GhError)) throw error;
    console.error(error.message);
    return 1;
  }
  // Reviewed or review-requested PRs, by author; the board then shows each one's bucket, which is where "already reviewed" shows too.
  // The author filter runs first, so an author this reviewer never touches costs no request at all.
  const authors = pattern ? pyRegex(pattern) : null;
  const numbers: number[] = [];
  const seen = new Map<number, Review[]>();
  const unread: Failed[] = [];
  for (const [number, { author, requested }] of [...found].sort(([a], [b]) => a - b)) {
    if (authors && !authors.test(author)) continue;
    if (!requested) {
      let reviews: Review[];
      try {
        reviews = await ghList<Review>(gh, `repos/${repo}/pulls/${number}/reviews?per_page=100`);
      } catch (error) {
        if (!(error instanceof GhError)) throw error;
        // A PR that cannot be read must not look like a PR I never reviewed, or it leaves the board unannounced.
        unread.push({ number, error: error.message });
        continue;
      }
      if (!reviews.some((r) => login(r) === me && r.state !== "PENDING")) continue;
      seen.set(number, reviews);
    }
    numbers.push(number);
  }
  const acks = readAcks();
  const loaded = [...(await inBatches(numbers, 8, (n) => load(gh, repo, n, me, acks, seen.get(n)))), ...unread];
  const rows = loaded.filter((r): r is Row => !("error" in r));
  const failed = loaded.filter((r): r is Failed => "error" in r);
  if (args.json) console.log(JSON.stringify(rows));
  else {
    const now = new Date();
    const header = `${repo} · ${me} · ${pad(now.getDate())}/${pad(now.getMonth() + 1)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const color = !!process.stdout.isTTY && !args["no-color"] && !("NO_COLOR" in process.env);
    console.log(render(rows, now, color, Number(process.env.COLUMNS) || process.stdout.columns || 120, header));
  }
  for (const r of failed) console.error(`#${r.number}: không đọc được (${r.error})`);
  // An empty list must mean "nothing to review", not "every PR failed to load".
  return args.json && failed.length ? 1 : 0;
}

if (isMain(import.meta)) process.exitCode = await main(process.argv.slice(2));
