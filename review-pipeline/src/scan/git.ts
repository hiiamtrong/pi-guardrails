import { execFileSync } from "node:child_process";

// The PR's .gitattributes and the reviewer's diff settings must not change what a trigger sees.
const FIXED: Record<string, string[]> = {
  diff: ["--text", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"],
  grep: ["-a"],
};

// Line endings are normalized the way Python's text mode did it, which project regexes were written against.
export const git = (wt: string, command: string, ...args: string[]): string =>
  execFileSync("git", ["-C", wt, "-c", "core.quotePath=false", command, ...(FIXED[command] ?? []), ...args], {
    encoding: "utf8",
    maxBuffer: Infinity,
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\r\n?/g, "\n");

export const changedNames = (wt: string, filter: string, base: string, head: string): string[] =>
  git(wt, "diff", "--name-only", "-z", `--diff-filter=${filter}`, base, head).split("\0").filter(Boolean);

const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** The path on a patch's `+++` line: git C-quotes names holding quotes or control characters, and appends a tab after names with spaces. */
export function newPath(line: string): string | null {
  let path = line.slice(4).replace(/\t$/, "");
  if (path.startsWith('"'))
    path = path.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, e: string) => (e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : (ESCAPES[e] ?? e)));
  return path.startsWith("b/") ? path.slice(2) : null;
}

// Python's str.splitlines: the gates still written in Python number file rows this way.
export function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
