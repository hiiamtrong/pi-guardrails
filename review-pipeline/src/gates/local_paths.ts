// local_paths <file>... | --text <text> | --payload <json>...   [--json]
// Text that goes to GitHub must not cite a path only this machine has. This is the one place that rule lives:
// check_draft and the post guard both use it. Exit 0 clean, 1 on a hit, 2 on bad usage.
// --payload reads a review or reply JSON and checks `body` and every `comments[].body`.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { byBytes } from "./shell.ts";
import { isMain } from "../is_main.ts";

// The PR reader opens this text on GitHub, where a path that exists on my machine only is a dead end: a claim names
// a test, a `file:dòng` in the diff, a PR or a commit instead, and the run log stays in the draft. #19823 shipped a
// body citing `evidence/19823/runs.txt` and the author could not open it.
// Only the pipeline's own dirs under /tmp and ~: a finding about code that writes to `/tmp/report.csv` (or a suggestion block) names those legitimately.
export const LOCAL_ONLY = /(?<![\p{L}\p{N}_/])(?:\.{1,2}\/)?(?:evidence\/|reports\/reviews\/|\/Users\/|\/tmp\/rv\/|~\/\.pi\/)[^\s`)'"]*/gu;

export const localPaths = (texts: string[]) => [...new Set(texts.flatMap((text) => text.match(LOCAL_ONLY) ?? []))].sort(byBytes);

// A payload of the wrong shape must not read as clean text: this guards what gets posted.
function bodyOf(holder: unknown): string {
  if (typeof holder !== "object" || holder === null || Array.isArray(holder)) throw new Error("not a review or reply object");
  const body = (holder as { body?: unknown }).body || "";
  if (typeof body !== "string") throw new Error("body is not a string");
  return body;
}

export function payloadTexts(payload: unknown): string[] {
  const body = bodyOf(payload);
  const comments = (payload as { comments?: unknown }).comments || [];
  if (!Array.isArray(comments)) throw new Error("comments is not a list");
  return [body, ...comments.map(bodyOf)];
}

export function cli(argv: string[]): number {
  let args;
  try {
    args = parseArgs({ args: argv, allowPositionals: true, options: { text: { type: "string" }, payload: { type: "boolean" }, json: { type: "boolean" } } });
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  const { values, positionals: files } = args;
  if ((values.text === undefined) === !files.length) {
    console.error("give files or --text, not both and not neither");
    return 2;
  }
  const sources: [string, string][] = values.text === undefined ? [] : [["--text", values.text]];
  for (const name of files) {
    try {
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(name));
      sources.push([name, values.payload ? payloadTexts(JSON.parse(raw)).join("\n") : raw]);
    } catch (error) {
      console.error(`cannot read ${name}: ${(error as Error).message}`);
      return 2;
    }
  }
  const hits = sources.flatMap(([file, text]) => localPaths([text]).map((match) => ({ file, match })));
  if (values.json) console.log(JSON.stringify({ ok: !hits.length, hits, checked: sources.length }));
  else for (const hit of hits) console.error(`${hit.file}: ${hit.match}`);
  return hits.length ? 1 : 0;
}

if (isMain(import.meta)) process.exitCode = cli(process.argv.slice(2));
