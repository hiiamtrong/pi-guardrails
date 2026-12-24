import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import lockfile from "proper-lockfile";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { classify, CODES, type Code, type ErrorClass } from "./codes.ts";

export interface LedgerInput {
  message: string;
  code?: Code;
  repo?: string;
  pr?: number;
  step?: string;
  exit?: number;
  head?: string;
  component?: string;
}

export interface LedgerEntry extends LedgerInput {
  ts: number;
  code: Code;
  class: ErrorClass;
}

export interface Row {
  code: Code;
  class: ErrorClass;
  count: number;
  prs: number;
  last: number;
  example: string;
}

// shortcut: 2000 characters keep a line near one 4 KiB page so a single O_APPEND write stays whole; multi-byte text can exceed it, revisit if lines tear.
const MAX_MESSAGE = 2000;

// Same rule as rulesHome() in extensions/review-pipeline/review-pipeline.ts.
export function ledgerFile(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.REVIEW_PIPELINE_HOME || join(resolve(env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent")), "review-pipeline");
  return join(home, "errors.jsonl");
}

// One spelling per repo ("owner/name" and "name" are the same), or filters, dedup and PR counts split.
const shortRepo = (repo: unknown) => (typeof repo === "string" ? repo.split("/").pop() || undefined : undefined);

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function append(file: string, entry: LedgerEntry): void {
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, "a+");
  try {
    // A killed writer can leave a torn line or stale lock. Serialize the tail check
    // with the append, and bound the wait so a broken ledger cannot hang a gate.
    const deadline = Date.now() + 6500;
    let release: () => void;
    for (;;) {
      try {
        release = lockfile.lockSync(file, { stale: 5000 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= deadline) throw error;
        Atomics.wait(sleepCell, 0, 0, 10);
      }
    }
    try {
      const size = fstatSync(fd).size;
      const last = Buffer.alloc(1);
      if (size) readSync(fd, last, 0, 1, size - 1);
      appendFileSync(fd, `${size && last[0] !== 10 ? "\n" : ""}${JSON.stringify(entry)}\n`);
    } finally {
      release();
    }
  } finally {
    closeSync(fd);
  }
}

// Never throws and never prints: a broken ledger must not break the pipeline step that reports into it.
export function record(input: LedgerInput, env: NodeJS.ProcessEnv = process.env): LedgerEntry | undefined {
  try {
    const code = input.code ?? classify(input.message, input.exit);
    const entry: LedgerEntry = { ts: Math.floor(Date.now() / 1000), ...input, repo: shortRepo(input.repo), message: input.message.slice(0, MAX_MESSAGE), code, class: CODES[code] };
    append(ledgerFile(env), entry);
    if (env.RV && input.pr !== undefined) {
      try {
        append(join(env.RV, "reports", "reviews", "evidence", String(input.pr), "gates", "errors.jsonl"), entry);
      } catch {
        // the per-PR copy is a convenience: the main ledger already has the line
      }
    }
    return entry;
  } catch {
    return undefined;
  }
}

export function readAll(file: string): LedgerEntry[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const entries: LedgerEntry[] = [];
  for (const line of text.split("\n")) {
    try {
      const parsed = JSON.parse(line) as LedgerEntry | null;
      if (typeof parsed?.code !== "string" || typeof parsed.message !== "string" || !Number.isFinite(parsed.ts)) continue;
      const code: Code = Object.hasOwn(CODES, parsed.code) ? parsed.code : "UNCLASSIFIED";
      entries.push({ ...parsed, code, class: CODES[code], repo: shortRepo(parsed.repo) });
    } catch {
      // a torn last line (process killed mid-write) or a blank line
    }
  }
  return entries;
}

export function summarize(entries: LedgerEntry[], f: { sinceTs?: number; repo?: string; classes?: ErrorClass[] } = {}): Row[] {
  const classes = f.classes ?? ["infra", "moved"];
  const repo = shortRepo(f.repo);
  const groups = new Map<Code, { entries: LedgerEntry[]; prs: Set<string> }>();
  for (const entry of entries) {
    if (!classes.includes(entry.class) || (f.sinceTs !== undefined && entry.ts < f.sinceTs) || (repo !== undefined && shortRepo(entry.repo) !== repo)) continue;
    const group = groups.get(entry.code) ?? { entries: [], prs: new Set() };
    group.entries.push(entry);
    if (entry.pr !== undefined) group.prs.add(`${shortRepo(entry.repo)}|${entry.pr}`);
    groups.set(entry.code, group);
  }
  return [...groups]
    .map(([code, { entries: rows, prs }]) => {
      const latest = rows.reduce((a, b) => (b.ts >= a.ts ? b : a));
      return { code, class: CODES[code], count: rows.length, prs: prs.size, last: latest.ts, example: latest.message };
    })
    .sort((a, b) => b.count - a.count);
}

// A gate records an ABORT live with that prefix, a few seconds before the event it writes to events.jsonl.
const SAME_EVENT_SECONDS = 60;
const key = (entry: Pick<LedgerEntry, "repo" | "pr" | "step" | "message">) =>
  `${entry.repo}|${entry.pr}|${entry.step}|${entry.message.replace(/^ABORT: /, "").slice(0, MAX_MESSAGE - "ABORT: ".length)}`;

// Backfill from a PR's events.jsonl: every ABORT item, and every FAIL item whose text names an infrastructure cause.
// A FAIL that classify cannot place is the gate doing its job on the review, so it stays out.
export function importEvents(eventsFile: string, repo: string, pr: number, ledger: string): number {
  let text: string;
  try {
    text = readFileSync(eventsFile, "utf8");
  } catch {
    return 0;
  }
  // Each ledger line accounts for one event only, so two real failures close together stay two.
  const unmatched = new Map<string, number[]>();
  for (const entry of readAll(ledger)) unmatched.set(key(entry), [...(unmatched.get(key(entry)) ?? []), entry.ts]);
  let added = 0;
  for (const line of text.split("\n")) {
    let event: { ts?: number; step?: string; items?: { st?: string; msg?: string }[] };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    for (const item of event.items ?? []) {
      if (typeof item.msg !== "string" || typeof event.ts !== "number") continue;
      const code = item.st === "ABORT" ? classify(`ABORT: ${item.msg}`) : item.st === "FAIL" ? classify(item.msg) : "UNCLASSIFIED";
      if (code === "UNCLASSIFIED") continue;
      const entry: LedgerEntry = { ts: Math.floor(event.ts), repo: shortRepo(repo), pr, step: event.step, component: "gate", message: item.msg.slice(0, MAX_MESSAGE), code, class: CODES[code] };
      const times = unmatched.get(key(entry)) ?? [];
      const match = times.findIndex((ts) => Math.abs(ts - entry.ts) <= SAME_EVENT_SECONDS);
      if (match >= 0) {
        times.splice(match, 1);
        continue;
      }
      append(ledger, entry);
      added++;
    }
  }
  return added;
}
