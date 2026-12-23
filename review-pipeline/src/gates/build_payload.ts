// build_payload.ts <reviews dir> <PR>: the review and reply payloads of <reviews>/<PR>.md, written to $POST_DIR.
// Posting stays a separate, manual `gh api` step.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { head, readText, repr } from "./python.ts";
import { isMain } from "../is_main.ts";

const COMMENT = /^### \d+\. `([^`]+)` L(\d+)(?:-L(\d+))? \((RIGHT|LEFT)\)\s*\n\n\*\*Comment \(EN, sẽ post\):\*\*\n\n(.*?)\n\n\*\*Vì sao/gms;
// Anchored to a line of its own: a quoted "> Event: `APPROVE`" must not become the event that is sent.
export const PLANNED_EVENT = /^(?:- )?(?:Planned event|Event): `(\w+)`/m;
const BODY = /\*\*Body \(EN, sẽ post\):\*\*\n\n(.*?)\n\n\*\*Vì sao/s;
const REPLY = /Reply to [^`\n]*comment `(\d+)`.*?\*\*Reply \(EN, sẽ post\):\*\*\n\n(.*?)\n\n\*\*Vì sao/gs;

type Comment = { path: string; side: string; body: string; line: number; start_line?: number; start_side?: string };

export function cli([reviews, number]: string[]): number {
  if (!number) {
    console.error("usage: build_payload.py <PR>");
    return 1;
  }
  const out = resolve(process.env.POST_DIR ?? "/tmp/rv/post");
  mkdirSync(out, { recursive: true });
  const draft = readText(join(reviews, `${number}.md`));

  if (!draft.includes("## Comment đã có")) {
    console.error(`WARNING: ${number}.md has no '## Comment đã có' section: list every review and comment incl. bots with tools/comments_seen.sh before posting`);
  }

  const sha = draft.match(/Reviewed head: `([0-9a-f]{40})`/)?.[1];
  const event = draft.match(PLANNED_EVENT)?.[1];
  if (!sha || !event) {
    console.error("draft must include Reviewed head and Planned event");
    return 1;
  }

  const comments = [...draft.matchAll(COMMENT)].map(([, path, start, end, side, body]) => {
    const comment: Comment = { path, side, body: body.trim(), line: Number(end ?? start) };
    if (end) Object.assign(comment, { start_line: Number(start), start_side: side });
    return comment;
  });
  const body = draft.match(BODY)?.[1].trim();
  const review = { commit_id: sha, event, comments, ...(body === undefined ? {} : { body }) };
  writeFileSync(join(out, `${number}.review.json`), JSON.stringify(review, null, 2));

  const replies = [...draft.matchAll(REPLY)].map(([, id, text]) => ({ id, text: text.trim() }));
  for (const { id, text } of replies) writeFileSync(join(out, `${number}.reply-${id}.json`), `{"body": ${JSON.stringify(text)}}`);

  console.log(`#${number} commit=${sha.slice(0, 10)} event=${event} body=${body === undefined ? "(empty)" : repr(head(body, 70))}`);
  for (const comment of comments) {
    const range = comment.start_line === undefined ? `L${comment.line}` : `L${comment.start_line}-L${comment.line}`;
    console.log(`  inline ${comment.path} ${range} ${comment.side} (${[...comment.body].length} chars)`);
  }
  for (const { id, text } of replies) console.log(`  reply  -> ${id} (${[...text].length} chars)`);
  return 0;
}

if (isMain(import.meta)) process.exitCode = cli(process.argv.slice(2));
