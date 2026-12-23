// gate_comments <tools dir> <PR> <draft.md> [AS_OF MM-DDTHH:MM UTC, replay only]; SEEN=<file> also checks the guard's .seen.
// #19233: the old guard filtered bots out, so the bot inline that predated the approve was never read.
import { readFileSync } from "node:fs";
import { byBytes, indent, lines, main, needReview, run } from "./shell.ts";

main(([tools, pr, draft, asOf]) => {
  const { rv } = needReview();
  const listed = run(`${rv}/reports/reviews/tools/comments_seen.sh`, [pr!]);
  if (listed.code !== 0) {
    console.log(`COMMENTS: ABORT không đọc được comment của #${pr}`);
    return 2;
  }
  let live = lines(listed.out);
  if (asOf) live = live.filter((row) => (row.split("\t")[1] ?? "").split(" ")[0]!.slice(0, 11) <= asOf);
  console.log(`COMMENTS: ${live.length} comment/review trên GitHub${asOf ? ` tính đến ${asOf} UTC` : ""}`);
  const table = run("python3.12", [`${tools}/seen_from_table.py`, draft!], "pipe");
  if (table.err) console.log(table.err.replace(/^/gm, "  "));
  let code = 0;
  if (table.code !== 0) {
    console.log("COMMENTS: FAIL bảng chưa hợp lệ");
    code = 1;
  }
  const classified = new Set(table.out.split("\n"));
  const missing = live.filter((row) => !classified.has(row.split("\t")[0]!));
  if (missing.length) {
    console.log(`COMMENTS: FAIL chưa có trong bảng:\n${indent(missing)}`);
    code = 1;
  }
  // A .seen dumped with `comments_seen.sh --ids` lists unread comments too and turns the post guard green.
  const seenFile = process.env.SEEN;
  if (seenFile) {
    let seen: string | undefined;
    try {
      seen = readFileSync(seenFile, "utf8").replace(/\n$/, "").split("\n").sort(byBytes).join("\n").replace(/\n+$/, "");
    } catch (error) {
      console.error((error as Error).message);
    }
    if (seen === table.out) console.log("COMMENTS: .seen trùng bảng");
    else {
      console.log(`COMMENTS: FAIL ${seenFile} khác id trong bảng`);
      code = 1;
    }
  }
  if (code === 0) console.log("COMMENTS: PASS mọi id đã xếp loại");
  return code;
});
