// comments_seen <tools dir> <PR>                 readable list of every review, inline and conversation comment, bots included, except the reviewer's own
//                          <PR> --ids            sorted "kind:id" lines
//                          <PR> --unseen FILE    readable lines whose id is not in FILE, exit 1 if any (post guard and after-post recheck)
// Reads as the reviewer through a pinned token; never switches the shared gh account.
import { readFileSync, statSync } from "node:fs";
import { byBytes, lines, main, need, pinReviewer, run, Stop } from "./shell.ts";

main(([, pr, mode, file]) => {
  const repo = need("REPO");
  const me = need("REVIEWER");
  if (!pinReviewer()) throw new Stop(`ABORT: no token for ${me}`, 2);
  const list = (path: string, filter: string) => {
    const done = run("gh", ["api", "--paginate", `repos/${repo}/${path}?per_page=100`, "--jq", filter]);
    if (done.code !== 0) throw new Stop(`ABORT: could not list comments of #${pr}`, 2);
    return lines(done.out);
  };
  const out = [
    ...list(`pulls/${pr}/reviews`, `.[] | select(.user.login!="${me}" and .state!="PENDING") | "review:\\(.id)\\t\\(.submitted_at[5:16])Z \\(.user.login) (\\(.user.type)) \\(.state) on \\(.commit_id[0:10]) :: \\(.body[0:200]|gsub("\\n";" "))"`),
    ...list(`pulls/${pr}/comments`, `.[] | select(.user.login!="${me}") | "inline:\\(.id)\\t\\(.created_at[5:16])Z \\(.user.login) (\\(.user.type)) \\(.path|split("/")|last):\\(.line // .original_line) :: \\(.body[0:200]|gsub("\\n";" "))"`),
    ...list(`issues/${pr}/comments`, `.[] | select(.user.login!="${me}") | "conv:\\(.id)\\t\\(.created_at[5:16])Z \\(.user.login) (\\(.user.type)) :: \\(.body[0:200]|gsub("\\n";" "))"`),
  ];
  const id = (row: string) => row.split("\t")[0]!;
  if (mode === "--ids") {
    if (out.length) console.log(out.map(id).sort(byBytes).join("\n"));
    return 0;
  }
  if (mode === "--unseen") {
    if (!file || !statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Stop(`ABORT: no seen file ${file ?? ""}`, 2);
    const seen = new Set(readFileSync(file, "utf8").split("\n"));
    const unseen = out.filter((row) => !seen.has(id(row)));
    if (!unseen.length) return 0;
    console.log(unseen.join("\n"));
    return 1;
  }
  const afterKind = (row: string) => row.slice(row.indexOf(":") + 1);
  if (out.length) console.log(out.sort((a, b) => byBytes(afterKind(a), afterKind(b)) || byBytes(a, b)).join("\n"));
  return 0;
});
