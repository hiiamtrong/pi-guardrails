// run_tests_rc.ts <tools-dir> <PR|worktree> <pytest args...>
// Run `rv run_pr_tests` unchanged, but keep pytest's exit code: that script filters the output, so rc 5 (no test
// collected) or rc 4 (bad node id) prints nothing and exits 0 (replay/rc-loss.txt). The trailing "; echo R0::..." rides inside the
// container's sh -c "... $*", and R[0-9]+:: survives its output filter.
// Exit: pytest's rc; 3 if no rc line came back (the run is void, do not read it).
import { spawnSync } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { CRASH, mainAsync, need, record, statusOf, Stop } from "../gates/shell.ts";
import { isMain } from "../is_main.ts";

export async function main([tools, ...args]: string[]): Promise<number> {
  const rv = need("RV");
  const rvBin = process.env.RV_BIN || resolve(tools, "rv"); // a bare "rv" would be looked up on PATH
  const handbook = process.env.HANDBOOK;
  if (!handbook || !statSync(handbook, { throwIfNoEntry: false })?.isFile()) throw new Stop("ABORT: set RV, HANDBOOK and REVIEWER (the /review-pr extension does)", 2);
  process.env.DOCKER_HOST ||= `unix://${process.env.HOME}/.kiri/run/docker.sock`;
  // The arguments go through sh -c "... $*", which splits words: -k "a or b" would become -k a or b and pytest would exit 4.
  const spaced = args.slice(1).find((arg) => /[ \t\n\v\f\r]/.test(arg));
  if (spaced !== undefined) throw new Stop(`ABORT: argument with spaces (${spaced}): the wrapper splits words, use a one-word -k or node ids`, 2);
  const [target = ""] = args;
  const prefix = process.env.WT_PREFIX || "swag-pr-";
  const pr = /^[0-9]+$/.test(target) ? target : (() => {
    const name = resolve(target).split("/").at(-1) || "";
    const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : "";
    return /^[0-9]+$/.test(suffix) ? suffix : undefined;
  })();
  // A suite receipt is tied to the actual clean head worktree, not an agent-written title.
  // Side trees and project runner overrides cannot provide this provenance.
  const suiteArgs = args.slice(1);
  const aliases = suiteArgs.filter((a) => a === "--integration-not-own-services" || a === "--integration-own-services");
  const wt = /^[0-9]+$/.test(target) ? resolve(rv, ".worktrees", `${prefix}${target}`) : resolve(target);
  const headTree = pr && wt === resolve(rv, ".worktrees", `${prefix}${pr}`);
  const snapshot = () => {
    if (!headTree || statSync(resolve(tools, "run_pr_tests.sh"), { throwIfNoEntry: false }) || statSync(resolve(tools, "run_pr_tests.py"), { throwIfNoEntry: false })) return undefined;
    const git = (argv: string[]) => spawnSync("git", ["-C", wt, ...argv], { encoding: "utf8" });
    const rev = git(["rev-parse", "--verify", "HEAD"]);
    const dirty = git(["status", "--porcelain", "--untracked-files=all"]);
    return rev.status === 0 && dirty.status === 0 && !dirty.stdout.trim() && /^[a-f0-9]{40,64}$/.test(rev.stdout.trim()) ? rev.stdout.trim() : undefined;
  };
  const before = aliases.length === 1 ? snapshot() : undefined;
  // A run that returns no pytest result is an infrastructure failure (ssh dropped, pod died before reporting), not a test
  // result: one retry absorbs a transient drop. 1 and 2 (setup), 123 (head moved) and 124 (timeout) fail the same way twice,
  // so do not retry those. A second empty run is reported as VOID with the wrapper's exit code, never hidden.
  let out = "";
  let status = 0;
  let rc: string | undefined;
  for (const attempt of [1, 2]) {
    const done = spawnSync("bash", ["-c", '"$0" "$@"', `${rv}/reports/reviews/tools/rv`, "run_pr_tests", ...args, "; echo R0::pytest_rc=$?"], {
      encoding: "utf8", stdio: ["inherit", "pipe", "inherit"], maxBuffer: 256 * 1024 * 1024,
    });
    status = statusOf(done);
    out = (done.stdout ?? "").replace(/\n+$/, "");
    rc = [...out.matchAll(/^.*R0::pytest_rc=([0-9]+).*$/gm)].at(-1)?.[1];
    if (rc !== undefined || [1, 2, 123, 124].includes(status) || attempt === 2) break;
    console.error(`run_pr_tests attempt ${attempt} returned no pytest result (exit ${status}), retrying once after 5s`);
    spawnSync("sleep", ["5"]);
  }
  console.log(out);
  console.log(`pytest_args=${args.slice(1).join(" ")}`); // check_runs reads which tests this run selected
  if (rc !== undefined) {
    console.log(`pytest_rc=${rc}`);
    const after = before && snapshot();
    if (before && before === after && pr && (rc === "0" || rc === "1") && /\b\d+ (passed|failed|errors?)\b/.test(out) && !CRASH.test(out) && !out.includes("VOID")) {
      const dir = resolve(process.env.EVID || resolve(rv, "reports/reviews/evidence", pr), "gates/integration-runs");
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, `${randomUUID()}.json`), JSON.stringify({ head: before, args: suiteArgs, rc }), { flag: "wx" });
      } catch (error) {
        console.error(`integration evidence not saved: ${(error as Error).message}`);
      }
    }
    return Number(rc);
  }
  const message = `pytest_rc=VOID (no rc line, run_pr_tests exit ${status})`;
  console.log(message);
  // A VOID line would count a failure twice: 123-125 are always recorded below, and the runner marks any other it recorded.
  // A project's own run_pr_tests.sh override may record nothing on 1 or 2, so the exit code alone is not proof.
  if (![123, 124, 125].includes(status) && !out.includes("ledger: recorded")) {
    record(rvBin, rv, ["--component", "tests", "--exit", "3", ...(pr ? ["--pr", pr] : []), "--message", message]);
  }
  return 3;
}

if (isMain(import.meta)) await mainAsync(main);
