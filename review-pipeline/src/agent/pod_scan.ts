// agent_state.ts sends this file to the agent-files pod on stdin, so the pod runs it as it stands here whatever its image holds: node: imports only.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const rows = (path: string) => readFileSync(path, "utf8").split(/\r\n|\r|\n/);
const modified = (path: string) => Math.floor(statSync(path).mtimeMs / 1000);
const listed = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((name) => !name.startsWith(".")) : []);
const isNumber = (text: string) => /^[0-9]+$/.test(text);

for (const [repo, root] of JSON.parse(process.argv.at(-1)!) as [string, string][]) {
  const reviews = join(root, "reports", "reviews");
  for (const name of listed(reviews)) {
    const pr = name.slice(0, -3).replace(/-r[0-9]+$/, "");
    if (!name.endsWith(".md") || !isNumber(pr)) continue;
    const path = join(reviews, name);
    const summary: string[] = [];
    let wanted = false;
    for (const row of rows(path)) {
      if (row.startsWith("## ")) {
        wanted = row.startsWith("## Tóm tắt");
        continue;
      }
      const line = row.trim().replace(/\*\*|`/g, "");
      if (wanted && line && !line.startsWith("|") && summary.length < 8) summary.push([...line].slice(0, 200).join(""));
    }
    const status = join(reviews, "evidence", pr, "auto-status.txt");
    const gates = existsSync(status) ? rows(status).filter((row) => /^\d\d /.test(row)).map((row) => row.trim().split(/\s+/).slice(0, 3).join(" ")) : [];
    // The same line build_payload.ts sends (PLANNED_EVENT), copied because this file reaches the pod as text.
    const event = /^(?:- )?(?:Planned event|Event): `([A-Z_]+)`/m.exec(readFileSync(path, "utf8"))?.[1] ?? "";
    console.log(JSON.stringify({ repo, pr, kind: "draft", at: modified(path), event, gates, summary }));
  }
  for (const pr of listed(join(reviews, "evidence"))) {
    const path = join(reviews, "evidence", pr, "post.txt");
    if (isNumber(pr) && existsSync(path)) console.log(JSON.stringify({ repo, pr, kind: "posted", at: modified(path) }));
  }
}
