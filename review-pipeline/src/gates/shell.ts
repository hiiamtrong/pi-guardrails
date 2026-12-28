import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";

// A dead xdist worker ends pytest with rc 1 like any failing test, and takes the rest of the run with it.
export const CRASH = /node down: Not properly terminated|worker '?gw\d+'? crashed|Fatal Python error|Segmentation fault/;

export class Stop extends Error {
  code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

export function main(body: (args: string[]) => number) {
  try {
    process.exitCode = body(process.argv.slice(2));
  } catch (error) {
    // A crash is "the gate could not run" (2), never a verdict: 1 means FAIL, or unseen comments.
    if (!(error instanceof Stop) || error.message) console.error(error instanceof Stop ? error.message : error);
    process.exitCode = error instanceof Stop ? error.code : 2;
  }
}

// Output without its trailing newlines, as $(...) gave the shell scripts.
export function run(command: string, args: string[], stderr: "inherit" | "ignore" | "pipe" = "inherit") {
  const done = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", stderr], maxBuffer: 64 * 1024 * 1024 });
  const trim = (text: string | null) => (text ?? "").replace(/\n+$/, "");
  return { code: done.status ?? 127, out: trim(done.stdout), err: trim(done.stderr) };
}

export function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Stop(`set ${name}`, 1);
  return value;
}

export function needReview() {
  const rv = need("RV");
  const handbook = process.env.HANDBOOK;
  if (!handbook || !statSync(handbook, { throwIfNoEntry: false })?.isFile()) throw new Stop("ABORT: set RV, HANDBOOK and REVIEWER (the /review-pr extension does)", 2);
  return { rv, repo: need("REPO") };
}

// GitHub is read as the reviewer through a pinned token. Without one, gh would fall back to whatever account is active.
export function pinReviewer(stderr: "inherit" | "ignore" = "inherit", login = need("REVIEWER")): boolean {
  const token = run("gh", ["auth", "token", "-h", "github.com", "-u", login], stderr);
  if (token.code !== 0 || !token.out) return false;
  process.env.GH_TOKEN = token.out;
  return true;
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM means the process exists under another user, which still counts as alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  return true;
}

// A project's own scanner wins; a tools folder built before the scanners moved has no src/scan and uses the engine's.
export function scanner(tools: string, name: string): [string, string[]] {
  const own = `${tools}/${name}.py`;
  if (existsSync(own)) return ["python3.12", [own]];
  const dir = existsSync(`${tools}/src/scan`) ? `${tools}/src/scan` : join(import.meta.dirname, "..", "scan");
  return [process.execPath, [...process.execArgv, `${dir}/${name}.ts`]];
}

export const lines = (text: string) => text.split("\n").filter(Boolean);
export const indent = (rows: string[]) => rows.map((row) => `  ${[...row].slice(0, 150).join("")}`).join("\n");
export const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// A script's status as the shell reported it: 127 when it could not start, 128+n when a signal ended it.
export const statusOf = (done: { status: number | null; signal: NodeJS.Signals | null }) =>
  done.status ?? (done.signal ? 128 + constants.signals[done.signal] : 127);

// One line in the error ledger (`rv errors`). A recorder that is missing or broken never changes a verdict.
export function record(rvBin: string, rv: string, args: string[]) {
  spawnSync(rvBin, ["record", ...args], { stdio: "ignore", env: { ...process.env, RV: rv } });
}

export async function mainAsync(body: (args: string[]) => Promise<number>, crash = 2) {
  try {
    process.exitCode = await body(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof Stop) || error.message) console.error(error instanceof Stop ? error.message : error);
    process.exitCode = error instanceof Stop ? error.code : crash;
  }
}

// One word for a remote shell, the way bash's printf %q writes it. A newline cannot be backslash-escaped, so it is single-quoted.
export const quote = (arg: string) => {
  if (arg === "") return "''";
  if (arg.includes("\n")) return `'${arg.replaceAll("'", "'\\''")}'`;
  return arg.replace(/[^A-Za-z0-9_\-./:=,@%+]/gu, "\\$&");
};
