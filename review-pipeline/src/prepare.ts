// prepare <PR>: runs the repeatable collection, records the configured checks as blocked, and writes evidence/<PR>/prepare/manifest.json
// with one raw log per operation. It collects only: no step is passed, no head is recorded, and the gates stay the verdict.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { alive, need, needReview, pinReviewer, run, scanner, Stop } from "./gates/shell.ts";

export type Status = "pass" | "fail" | "abort" | "timeout" | "head_moved" | "infra" | "skipped" | "interrupted";
export type Operation = { name: string; command: string[]; status: Status; exit: number | null; startedAt: string; ms: number; log: string; artifacts: string[] };

const HEAD_MOVED = 5;
const RED_GATE = 10;

function seconds(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback);
  if (!Number.isFinite(value) || value <= 0) throw new Stop(`ABORT: ${name} phải là số`, 2);
  return value * 1000;
}

// Exit codes of the k3s runner and run_tests_rc: 123 head moved, 124 timeout, 125 no infrastructure, 3 void.
function scriptStatus(code: number): Status {
  if (code === 0) return "pass";
  if (code === 2) return "abort";
  if (code === 123) return "head_moved";
  if (code === 124) return "timeout";
  if (code === 125 || code === 3) return "infra";
  return "fail";
}

function parseChecks(text: string | undefined): string[][] {
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const valid = Array.isArray(parsed) && parsed.every((check) => Array.isArray(check) && check.every((part) => typeof part === "string") && /^[\w.-]+$/.test(check[0] ?? ""));
  if (!valid) throw new Stop("ABORT: CHECKS không đúng dạng [[script, tham số...]]", 2);
  return parsed as string[][];
}

// One prepare per PR and checkout: a second run would rename the folder the first one is still writing into.
function lockRun(file: string, pr: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const take = () => writeFileSync(file, String(process.pid), { flag: "wx" });
  try {
    take();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let holder: number;
    try {
      holder = Number(readFileSync(file, "utf8"));
    } catch (readError) {
      if ((readError as NodeJS.ErrnoException).code !== "ENOENT") throw readError;
      throw new Stop(`ABORT: prepare của #${pr} đang khôi phục lock`, 3);
    }
    // An empty file is a holder between creating it and writing its pid.
    if (!holder || alive(holder)) throw new Stop(`ABORT: prepare của #${pr} đang chạy (pid ${holder || "?"}). Nếu không còn process nào, xoá ${file}`, 3);
    const marker = `${file}.takeover-${holder}`;
    // shortcut: if recovery is killed, the marker needs manual removal after checking no recovery is running.
    try {
      mkdirSync(marker);
    } catch (markerError) {
      if ((markerError as NodeJS.ErrnoException).code !== "EEXIST") throw markerError;
      throw new Stop(`ABORT: prepare của #${pr} đang khôi phục lock ${marker}. Nếu không còn tiến trình khôi phục, xoá marker này.`, 3);
    }
    try {
      let current: number;
      try {
        current = Number(readFileSync(file, "utf8"));
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code !== "ENOENT") throw readError;
        throw new Stop(`ABORT: prepare của #${pr} đang khôi phục lock`, 3);
      }
      if (current !== holder) throw new Stop(`ABORT: prepare của #${pr} đang chạy`, 3);
      rmSync(file);
      try {
        take();
      } catch (takeError) {
        if ((takeError as NodeJS.ErrnoException).code !== "EEXIST") throw takeError;
        throw new Stop(`ABORT: prepare của #${pr} đang chạy`, 3);
      }
    } finally {
      rmSync(marker, { recursive: true });
    }
  }
  process.once("exit", () => rmSync(file, { force: true }));
}

export async function prepare(tools: string, pr: string): Promise<number> {
  if (!/^[0-9]+$/.test(pr)) throw new Stop(`ABORT: PR phải là số, không phải ${pr}`, 2);
  const { rv, repo } = needReview();
  delete process.env.WORK; // gate_intake records the head under WORK, which only step 00 may do
  const wt = process.env.WT || `${rv}/.worktrees/${need("WT_PREFIX")}${pr}`;
  const baseBranch = process.env.BASE_BRANCH || "develop";
  const checks = parseChecks(process.env.CHECKS);
  const stepTimeout = seconds("PREPARE_TIMEOUT", 600);

  if (!statSync(wt, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Stop(`ABORT: worktree ${wt} chưa có. Tạo bằng: git -C ${rv} fetch origin +pull/${pr}/head:refs/remotes/pr/${pr} && git -C ${rv} worktree add ${wt} refs/remotes/pr/${pr}`, 2);
  }
  const must = (args: string[]) => {
    const done = run("git", ["-C", wt, ...args], "pipe");
    if (done.code !== 0) throw new Stop(`ABORT: git ${args.slice(0, 3).join(" ")} failed: ${done.err}`, 2);
    return done.out;
  };
  const head = must(["rev-parse", "HEAD"]);
  const base = must(["merge-base", `origin/${baseBranch}`, head]);
  if (!pinReviewer()) throw new Stop(`ABORT: no token for ${process.env.REVIEWER}`, 2);

  const dir = join(rv, "reports", "reviews", "evidence", pr, "prepare");
  lockRun(`${dir}.lock`, pr);
  if (existsSync(dir)) renameSync(dir, `${dir}-${Date.now()}`); // the logs of an earlier run are evidence
  mkdirSync(dir, { recursive: true });
  const runner = process.env.REVIEW_ENV || (process.env.K3S_SSH ? "k3s" : "local"); // as run_pr_tests picks it
  const manifest = {
    version: 1,
    repo,
    pr,
    head,
    base,
    baseBranch,
    status: "running" as "running" | "pass" | "fail" | "head_moved" | "interrupted",
    startedAt: new Date().toISOString(),
    finishedAt: null as string | null,
    inputs: { worktree: wt, tools, runner, triggers: process.env.TRIGGERS ?? null, checks },
    operations: [] as Operation[],
  };
  const save = () => {
    const file = join(dir, "manifest.json");
    writeFileSync(`${file}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
  };
  save();

  let child: number | undefined;
  let stopped: NodeJS.Signals | undefined;
  const killGroup = (pid: number, signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  const interrupt = (signal: NodeJS.Signals) => {
    stopped = signal;
    if (child) killGroup(child, "SIGTERM");
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, interrupt);

  // Runs one command in its own process group, so a timeout or a stop also reaches what it started.
  const operation = async (
    name: string,
    command: string[],
    options: { artifact?: string; blocked?: string } = {},
  ): Promise<Operation> => {
    const log = join(dir, `${String(manifest.operations.length + 1).padStart(2, "0")}-${name}.log`);
    const artifact = options.artifact ? join(dir, options.artifact) : undefined;
    const entry: Operation = { name, command, status: "skipped", exit: null, startedAt: new Date().toISOString(), ms: 0, log, artifacts: artifact ? [artifact] : [] };
    manifest.operations.push(entry);
    writeFileSync(log, "");
    await new Promise((resume) => setImmediate(resume)); // lets a stop that arrived during a sync call be handled first
    if (stopped || manifest.status === "head_moved") {
      save();
      return entry;
    }
    if (options.blocked) {
      writeFileSync(log, `${options.blocked}\n`);
      entry.status = "abort";
      save();
      return entry;
    }
    const started = Date.now();
    const out = openSync(artifact ?? log, "a");
    const err = openSync(log, "a");
    let timedOut = false;
    const code = await new Promise<number>((done) => {
      const proc = spawn(command[0]!, command.slice(1), { detached: true, stdio: ["ignore", out, err] });
      child = proc.pid;
      let hard: NodeJS.Timeout | undefined;
      const limit = setTimeout(() => {
        timedOut = true;
        killGroup(proc.pid!, "SIGTERM");
        hard = setTimeout(() => killGroup(proc.pid!, "SIGKILL"), 10_000);
      }, stepTimeout);
      const finish = (status: number) => {
        clearTimeout(limit);
        clearTimeout(hard);
        done(status);
      };
      proc.on("error", (error) => {
        writeFileSync(log, `${error.message}\n`, { flag: "a" });
        finish(127);
      });
      proc.on("close", (status, signal) => finish(status ?? 128 + constants.signals[signal!]));
    });
    child = undefined;
    closeSync(out);
    closeSync(err);
    entry.exit = code;
    entry.ms = Date.now() - started;
    entry.status = stopped ? "interrupted" : timedOut ? "timeout" : scriptStatus(code);
    if (entry.status === "head_moved") manifest.status = "head_moved";
    save();
    return entry;
  };

  const headNow = async (name: string) => {
    const entry = await operation(name, ["gh", "api", `repos/${repo}/pulls/${pr}`, "--jq", ".head.sha"], { artifact: `${name}.txt` });
    if (entry.status !== "pass") return;
    if (readFileSync(entry.artifacts[0]!, "utf8").trim() !== head) {
      entry.status = "head_moved";
      manifest.status = "head_moved";
      save();
    }
  };

  const scan = async (name: string, file: string, args: string[]) => {
    const [command, first] = scanner(tools, name);
    const entry = await operation(name, [command, ...first, ...args], { artifact: file });
    // A scanner always prints rows or NONE, so an empty file means it did not run.
    if (entry.status === "pass" && !statSync(entry.artifacts[0]!).size) {
      entry.status = "abort";
      save();
    }
  };

  try {
    await headNow("remote-head");
    await operation("intake", [join(tools, "rv"), "gate_intake", pr, wt]);
    await operation("comments", [join(tools, "rv"), "comments_seen", pr], { artifact: "comments.tsv" });
    await operation("description", ["gh", "api", `repos/${repo}/pulls/${pr}`, "--jq", ".body"], { artifact: "description.txt" });
    await operation("changed", ["git", "-C", wt, "-c", "core.quotepath=false", "diff", "--name-only", base, head], { artifact: "changed.txt" });
    await scan("scan_triggers", "triggers.tsv", [wt, base, head, join(dir, "description.txt")]);
    await scan("scan_expected", "expected.tsv", [wt, base, head]);
    for (const [index, [script, ...args]] of checks.entries()) {
      const command = [join(tools, script!), ...args.map((arg) => arg.replaceAll("{pr}", pr))];
      await operation(`check-${index + 1}`, command, { blocked: "ABORT: configured checks require an isolated runner; no check was executed" });
    }
    await headNow("remote-head-after");
  } finally {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, interrupt);
  }

  if (manifest.status === "running") {
    manifest.status = stopped ? "interrupted" : manifest.operations.every((entry) => entry.status === "pass") ? "pass" : "fail";
  }
  manifest.finishedAt = new Date().toISOString();
  save();

  console.log(`==== prepare #${pr} head ${head.slice(0, 10)} base ${base.slice(0, 10)}: ${manifest.status}`);
  for (const entry of manifest.operations) {
    console.log(`${entry.name.padEnd(18)} ${entry.status.padEnd(11)} exit=${entry.exit ?? "-"} ${(entry.ms / 1000).toFixed(1)}s ${entry.log}`);
  }
  console.log(`manifest: ${join(dir, "manifest.json")}`);
  if (stopped) return 128 + constants.signals[stopped];
  if (manifest.status === "head_moved") {
    // On stderr: the extension shows only that stream for an exit code it treats as an error.
    console.error(`HEAD_MOVED: #${pr} không còn ở ${head.slice(0, 10)}. Manifest: ${join(dir, "manifest.json")}`);
    return HEAD_MOVED;
  }
  return manifest.status === "pass" ? 0 : RED_GATE;
}
