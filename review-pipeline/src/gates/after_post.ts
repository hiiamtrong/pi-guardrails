// after_post <tools dir> <PR> <draft.md>. Jason's Request changes landed 4 minutes after the #19233 approve; an approve cannot
// be withdrawn, so this only makes the next action (new review, -r<N>b.md draft) start from facts.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indent, lines, main, needReview, pinReviewer, run } from "./shell.ts";

main(([tools, pr, draft]) => {
  const { rv, repo } = needReview();
  if (!pinReviewer()) {
    console.error("AFTER: ABORT no token");
    return 2;
  }
  const reviewer = process.env.REVIEWER;
  const api = (args: string[]) => run("gh", ["api", ...args]).out;

  const temp = mkdtempSync(join(tmpdir(), "after-post-"));
  let code = 0;
  try {
    const seen = join(temp, "seen");
    const table = run("python3.12", [`${tools}/seen_from_table.py`, draft!], "ignore");
    writeFileSync(seen, `${table.out}\n`);
    if (table.code !== 0) console.log("AFTER: WARN   bảng Comment đã có chưa hợp lệ (chạy gate_comments.sh để xem)");
    const unseen = run(`${rv}/reports/reviews/tools/comments_seen.sh`, [pr!, "--unseen", seen]);
    if (unseen.code === 0) console.log("AFTER: PASS   không có comment mới ngoài bảng");
    else {
      console.log(`AFTER: FAIL   có comment chưa đọc (rc=${unseen.code}):\n${indent(lines(unseen.out))}`);
      code = 1;
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  // Edits keep the id, so an id-only .seen cannot see a comment rewritten after it was classified.
  const edited = lines(api(["--paginate", `repos/${repo}/pulls/${pr}/comments?per_page=100`, "--jq", `.[] | select(((.updated_at|fromdate) - (.created_at|fromdate)) > 60 and .user.login != "${reviewer}") | "inline:\\(.id) sửa lúc \\(.updated_at) (tạo \\(.created_at))"`]));
  if (edited.length) console.log(`AFTER: WARN   comment đã bị sửa sau khi tạo, đọc lại:\n${edited.map((row) => `  ${row}`).join("\n")}`);
  const head = api([`repos/${repo}/pulls/${pr}`, "--jq", ".head.sha"]);
  for (const row of lines(api(["--paginate", `repos/${repo}/pulls/${pr}/reviews?per_page=100`, "--jq", `.[] | select(.user.login=="${reviewer}") | "\\(.id) \\(.state) \\(.commit_id) \\(.submitted_at)"`]))) {
    const [id, state, sha = "", at] = row.split(" ");
    const note = sha === head ? "trên head hiện tại" : `head đã đổi (${head.slice(0, 10)}): approve có thể đã bị dismiss`;
    console.log(`AFTER: INFO   review ${id} ${state} trên ${sha.slice(0, 10)} lúc ${at}, ${note}`);
  }
  // reviewDecision exists only in GraphQL, which is a POST; this tool stays GET-only.
  console.log(`AFTER: INFO   PR ${api([`repos/${repo}/pulls/${pr}`, "--jq", '"\\(.state) merged=\\(.merged)"'])}`);
  return code;
});
