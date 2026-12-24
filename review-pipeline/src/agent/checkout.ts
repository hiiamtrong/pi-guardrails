// The git work of run_review.ts, apart so that test/review-pipeline/python/test_agent.py can drive it.
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, existsSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { lines, statusOf, Stop } from "../gates/shell.ts";

const git = (dir: string, ...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function must(dir: string, ...args: string[]): string {
  const done = git(dir, ...args);
  if (done.status !== 0) throw new Stop(done.stderr.trimEnd() || `git ${args[0]} failed in ${dir}`, statusOf(done));
  return done.stdout;
}

// The handbook (AGENTS.local.md or AGENTS.md) is untracked and may already sit in <dir>: a clone or a git clean would lose it.
// Two Jobs of one project start in the same second and share <dir>, so the work is serialized on a lock file beside it (git's own
// config and index locks make the second Job fail instead of wait).
export function checkout(dir: string, url: string, reviewer: string, branch: string): void {
  mkdirSync(dirname(dir), { recursive: true });
  const lock = openSync(`${dir}.lock`, "w");
  try {
    // flock locks the open file behind the descriptor it inherits, so the lock stays with this process until the close.
    const held = spawnSync("flock", ["3"], { stdio: ["ignore", "inherit", "inherit", lock] });
    if (held.status !== 0) throw new Stop(`flock failed for ${dir}.lock`, statusOf(held));
    mkdirSync(dir, { recursive: true });
    if (!existsSync(`${dir}/.git`)) must(dir, "init", "-q");
    if (git(dir, "remote", "set-url", "origin", url).status !== 0) must(dir, "remote", "add", "origin", url);
    must(dir, "config", "identity.guard.user", reviewer);
    must(dir, "fetch", "-q", "--filter=blob:none", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    must(dir, "checkout", "-q", "-f", "--detach", `origin/${branch}`);
  } finally {
    closeSync(lock);
  }
}

// The PR's worktree is only needed while the review runs: the draft and the evidence live under reports/, and the volume is small.
export function removePrWorktrees(dir: string, pr: string): void {
  for (const line of lines(git(dir, "worktree", "list", "--porcelain").stdout ?? "")) {
    if (line.startsWith("worktree ") && line.endsWith(`-pr-${pr}`)) must(dir, "worktree", "remove", "--force", line.slice("worktree ".length));
  }
  must(dir, "worktree", "prune");
}
