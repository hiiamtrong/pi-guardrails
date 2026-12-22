// check_head <tools dir> <PR>: exit 5 when the PR head on GitHub is no longer the one gate 00 recorded in $WORK/head.sha, else 0.
// The author pushed while a runner was still working: every later step would be judged against a head nobody reviewed.
// A check that cannot ask GitHub (no network, no token) or has no recorded head says nothing instead of stopping the review.
import { readFileSync, statSync } from "node:fs";
import { main, need, pinReviewer, run } from "./shell.ts";

main(([, pr]) => {
  const work = process.env.WORK || `${need("RV")}/reports/reviews/evidence/${pr}/gates`;
  const file = `${work}/head.sha`;
  if (!statSync(file, { throwIfNoEntry: false })?.size) return 0;
  const repo = need("REPO");
  if (!process.env.REVIEWER || !pinReviewer("ignore")) return 0;
  const now = run("gh", ["api", `repos/${repo}/pulls/${pr}`, "--jq", ".head.sha"], "ignore");
  if (now.code !== 0 || !now.out) return 0;
  const then = readFileSync(file, "utf8").replace(/\n+$/, "");
  if (now.out === then) return 0;
  console.error(`HEAD_MOVED: PR #${pr} đổi head từ ${then.slice(0, 10)} sang ${now.out.slice(0, 10)} khi review đang chạy: dừng, đừng làm tiếp trên head cũ. Báo người dùng rồi chạy lại từ bước 00 (cập nhật refs/remotes/pr/${pr} và worktree trước).`);
  return 5;
});
