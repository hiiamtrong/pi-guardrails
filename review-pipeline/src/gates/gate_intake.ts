// gate_intake <tools dir> <PR> [worktree]. Re-run before every long step: #19186 merged while its review was being prepared,
// openim #55 merged 26 s after approval, and #19092's ref kept the old head because fetch lacked "+".
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { main, need, needReview, pinReviewer, run, Stop } from "./shell.ts";

main(([tools, pr, worktree]) => {
  const { rv, repo } = needReview();
  const wt = worktree || `${rv}/.worktrees/${need("WT_PREFIX")}${pr}`;
  const abort = (reason: string) => {
    console.log(`INTAKE: ABORT ${reason}`);
    return 2;
  };
  if (!pinReviewer()) return abort("no token");
  const api = (path: string, filter: string) => run("gh", ["api", `repos/${repo}/${path}`, "--jq", filter]);
  const { code: failed, out: pull } = api(`pulls/${pr}`, '"\\(.state) \\(.merged) \\(.merged_at) \\(.user.login) \\(.head.sha) \\(.base.ref)"');
  if (failed !== 0) return abort("GET failed");
  const [state = "", merged = "", mergedAt = "", author = "", head = "", ...rest] = pull.split(" ");
  const base = rest.join(" ");
  const baseBranch = process.env.BASE_BRANCH || "develop";
  const branch = api(`branches/${baseBranch}`, ".commit.sha");
  if (branch.code !== 0) return abort(`GET branch ${baseBranch} failed`);
  const dev = branch.out;

  let code = 0;
  const check = (label: string, ok: boolean) => {
    console.log(`INTAKE: ${ok ? "PASS  " : "FAIL  "} ${label}`);
    if (!ok) code = 1;
  };
  const git = (dir: string, args: string[], stderr: "inherit" | "ignore" | "pipe" = "ignore") => run("git", ["-C", dir, ...args], stderr);

  check(`state=${state} merged=${merged} mergedAt=${mergedAt}`, state === "open" && merged === "false");
  const accepted = run(`${tools}/rv`, ["check_base", repo, pr!, base]);
  check(`base=${base}${accepted.out ? ` (${accepted.out})` : ""}`, accepted.code === 0);
  const pattern = process.env.AUTHOR_PATTERN;
  if (pattern) check(`author=${author} (khớp authorPattern ${pattern})`, new RegExp(pattern).test(author));
  else console.log(`INTAKE: INFO   author=${author} (pipeline.json không có authorPattern, không kiểm tác giả)`);
  // A review clone is read-only: black 26.10.1 rewrote 8 tracked files in the swag-server one on 2026-12-01 and nobody saw it. Untracked files are fine (evidence/, drafts).
  const diff = git(rv, ["diff", "HEAD", "--name-only"], "pipe");
  const dirty = [diff.err, diff.out].filter(Boolean).join("\n");
  check(`review clone ${rv} không có file tracked bị sửa${dirty ? ` (${dirty.split("\n").slice(0, 3).join(" ")})` : ""}`, diff.code === 0 && !dirty);
  const localPr = git(rv, ["rev-parse", `refs/remotes/pr/${pr}`]).out;
  check(`refs/remotes/pr/${pr}=${localPr.slice(0, 10)} API head=${head.slice(0, 10)}`, localPr === head);
  const worktreeHead = git(wt, ["rev-parse", "HEAD"]).out;
  check(`worktree ${wt} HEAD=${worktreeHead.slice(0, 10)}`, worktreeHead === head);
  const localDev = git(rv, ["rev-parse", `origin/${baseBranch}`], "inherit").out;
  if (localDev === dev) console.log(`INTAKE: PASS   origin/${baseBranch}=${dev.slice(0, 10)} khớp API`);
  else console.log(`INTAKE: WARN   origin/${baseBranch}=${localDev.slice(0, 10)}, API ${dev.slice(0, 10)}: fetch với dấu + rồi trial lại`);
  const labels = run("gh", ["api", `repos/${repo}/issues/${pr}`, "--jq", '[.labels[].name]|join(",")']).out;
  console.log(`INTAKE: INFO   labels=${labels} head=${head} ${baseBranch}=${dev}`);

  const work = process.env.WORK;
  if (code === 0 && work) {
    // The head this review starts from: rv check_head stops later steps once GitHub has another one.
    // A failed intake must not move it, and a reuse keeps the head before the move in reuse-head.sha, once.
    try {
      mkdirSync(work, { recursive: true });
      const file = `${work}/head.sha`;
      if (statSync(file, { throwIfNoEntry: false })?.size) {
        const before = readFileSync(file, "utf8");
        if (before.replace(/\n+$/, "") !== head) {
          try {
            writeFileSync(`${work}/reuse-head.sha`, before, { flag: "wx" });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
        }
      }
      writeFileSync(file, `${head}\n`);
    } catch (error) {
      throw new Stop((error as Error).message, 2);
    }
  }
  return code;
});
