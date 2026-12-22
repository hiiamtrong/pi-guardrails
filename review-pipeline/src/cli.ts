import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { CODES, type Code, type ErrorClass } from "./ledger/codes.ts";
import { importEvents, ledgerFile, readAll, record, summarize } from "./ledger/ledger.ts";

const USAGE = `usage:
  rv record --message M [--code C] [--pr N] [--step S] [--exit N] [--head H] [--component X] [--repo R]
  rv errors [--since 7d|24h|<epoch>] [--repo R] [--all] [--json] [--import-events <review-checkout> --repo R]`;

const number = (value: string | undefined) => (value !== undefined && value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : undefined);

// Run by hand, REPO is not exported: /review-pr wrote it beside rv. argv[1] keeps the tools-folder symlink, import.meta.url would not.
function envRepo(): string | undefined {
  if (process.env.REPO) return process.env.REPO;
  const file = join(dirname(process.argv[1]), ".pipeline-env");
  return existsSync(file) ? /^export REPO='([^']*)'$/m.exec(readFileSync(file, "utf8"))?.[1] : undefined;
}

// A failing record must never fail the step that reports into it: every problem here ends in exit 0 and no output.
function recordCommand(argv: string[]): void {
  try {
    const { values } = parseArgs({
      args: argv,
      options: { message: { type: "string" }, code: { type: "string" }, pr: { type: "string" }, step: { type: "string" }, exit: { type: "string" }, head: { type: "string" }, component: { type: "string" }, repo: { type: "string" } },
    });
    if (!values.message) return;
    record({
      message: values.message,
      code: values.code && Object.hasOwn(CODES, values.code) ? (values.code as Code) : undefined,
      repo: values.repo ?? envRepo(),
      pr: number(values.pr),
      step: values.step,
      exit: number(values.exit),
      head: values.head,
      component: values.component,
    });
  } catch {
    // bad arguments are not worth a broken pipeline
  }
}

function sinceTs(value: string): number | undefined {
  if (/^\d{9,}$/.test(value)) return Number(value);
  const match = /^(\d+)([mhd])$/.exec(value);
  return match ? Math.floor(Date.now() / 1000) - Number(match[1]) * { m: 60, h: 3600, d: 86400 }[match[2] as "m" | "h" | "d"] : undefined;
}

function errorsCommand(argv: string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: { since: { type: "string" }, repo: { type: "string" }, all: { type: "boolean" }, json: { type: "boolean" }, "import-events": { type: "string" } },
  });
  const file = ledgerFile();
  const importFrom = values["import-events"];
  if (importFrom !== undefined) {
    if (!values.repo) {
      console.error("rv errors --import-events needs --repo");
      return 2;
    }
    const evidence = join(importFrom, "reports", "reviews", "evidence");
    let added = 0;
    for (const name of existsSync(evidence) ? readdirSync(evidence) : []) {
      if (/^\d+$/.test(name)) added += importEvents(join(evidence, name, "gates", "events.jsonl"), values.repo, Number(name), file);
    }
    console.log(`imported ${added}`);
    return 0;
  }
  const since = values.since === undefined ? undefined : sinceTs(values.since);
  if (values.since !== undefined && since === undefined) {
    console.error(`--since: expected 30m, 24h, 7d or an epoch, got "${values.since}"`);
    return 2;
  }
  const classes: ErrorClass[] | undefined = values.all ? ["infra", "moved", "content"] : undefined;
  const rows = summarize(readAll(file), { sinceTs: since, repo: values.repo, classes });
  if (values.json) {
    console.log(JSON.stringify(rows));
    return 0;
  }
  const table = [["CODE", "CLASS", "COUNT", "PRS", "LAST", "EXAMPLE"], ...rows.map((row) => [row.code, row.class, String(row.count), String(row.prs), new Date(row.last * 1000).toISOString().slice(0, 16).replace("T", " "), row.example.replace(/\s+/g, " ").slice(0, 80)])];
  const widths = table[0].map((_, column) => Math.max(...table.map((line) => line[column].length)));
  for (const line of table) console.log(line.map((cell, column) => (column === line.length - 1 ? cell : cell.padEnd(widths[column]))).join("  "));
  return 0;
}

const [command, ...rest] = process.argv.slice(2);
if (command === "record") recordCommand(rest);
else if (command === "errors") process.exitCode = errorsCommand(rest);
else {
  console.error(USAGE);
  process.exitCode = 2;
}
