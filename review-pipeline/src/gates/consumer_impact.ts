// consumer_impact <consumer-impact.json> --head <sha> [--required] [--wt <worktree>] [--changed <file>]
// Structural consumer-impact gate; citations and conclusions still require human review.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { parseArgs } from "node:util";
import { splitLines } from "../scan/git.ts";
import { escapeRe, reprList } from "./python.ts";
import { byBytes } from "./shell.ts";
import { isMain } from "../is_main.ts";

const SHA = /^[0-9a-f]{40}$/;
const CITATION = /[\p{L}\p{N}_./-]+:\p{Nd}+/gu;

type Item = Record<string, unknown>;

const isObject = (value: unknown): value is Item => typeof value === "object" && value !== null && !Array.isArray(value);
const chars = (text: string) => [...text].length;
const isSymlink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

function realFile(path: string): string | undefined {
  try {
    const real = realpathSync.native(path);
    return statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

export function inside(base: string, file: string): boolean {
  const rel = relative(base, file);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// The evidence file of a checked or affected consumer: inside the PR's evidence folder, naming consumer, heads and the cited code.
function checkEvidence(path: string, item: Item, name: string, head: string, rev: unknown, citations: Set<string>, row: RegExpMatchArray | null): string[] {
  const ref = item.evidence;
  if (typeof ref !== "string" || !ref) return [`${name}: evidence file required`];
  const base = realpathSync.native(dirname(path));
  const file = realFile(isAbsolute(ref) ? ref : `${base}/${ref}`);
  if (!file || !inside(base, file)) return [`${name}: evidence file must exist under this PR evidence directory`];
  const errors: string[] = [];
  if (row && !row[1]!.includes(`evidence/${dirname(path).split(sep).at(-1)}/${ref}`)) errors.push(`${name}: draft must cite the consumer evidence`);
  let lines: string[];
  try {
    lines = splitLines(readFileSync(file, "utf8"));
  } catch {
    return [...errors, `${name}: evidence file could not be read`];
  }
  if ([`Producer head: ${head}`, `Consumer revision: ${String(rev)}`, `Consumer: ${name}`].some((line) => !lines.includes(line))) errors.push(`${name}: evidence must identify consumer, producer head and consumer revision`);
  const text = lines.join("\n");
  // `git grep -n` prints `path:line:code`: a citation the evidence only repeats, without the code on that line, proves nothing.
  const missing = [...citations].filter((cite) => !new RegExp(`^\\s*${escapeRe(cite)}:\\s*\\S`, "mu").test(text)).sort(byBytes);
  if (missing.length) errors.push(`${name}: evidence must show each cited location with its code as \`path:line:code\` (git grep -n output): ${reprList(missing)}`);
  return errors;
}

function checkConsumer(path: string, item: Item, name: string, head: string, draft: string, event: string | undefined): string[] {
  const status = item.status;
  if (status !== "checked" && status !== "affected" && status !== "unavailable") return [`${name}: status must be checked, affected or unavailable`];
  const errors: string[] = [];
  const row = draft.match(new RegExp(`^- \`${escapeRe(name)}\`: ${status}\\s*\\|\\s*(\\S[^\\n]*)$`, "mu"));
  if (!row) errors.push(`${name}: draft must list the same status and explain the result or limitation`);
  if (status === "unavailable") {
    const reason = item.reason;
    if (typeof reason !== "string" || chars(reason.trim()) < 15) errors.push(`${name}: explain the access or discovery limitation`);
  } else {
    const rev = item.revision;
    if (typeof rev !== "string" || !SHA.test(rev)) errors.push(`${name}: consumer revision must be a full commit SHA`);
    const citations = new Set<string>();
    for (const key of ["call", "usage"]) {
      const value = item[key];
      const found = typeof value === "string" ? value.match(CITATION) : null;
      if (found) for (const cite of found) citations.add(cite);
      else errors.push(`${name}: ${key} needs an explanation and file:line citation`);
    }
    errors.push(...checkEvidence(path, item, name, head, rev, citations, row));
  }
  if (event === "APPROVE" && status !== "checked") errors.push(`${name}: ${status} cannot be approved without resolution`);
  return errors;
}

// `path:line` names a line that exists in the worktree at the PR head.
function locationExists(wt: string, head: string, citation: string): boolean {
  const colon = citation.lastIndexOf(":");
  const shown = spawnSync("git", ["-C", wt, "show", `${head}:${citation.slice(0, colon)}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const line = Number(citation.slice(colon + 1));
  return shown.status === 0 && line >= 1 && line <= splitLines(shown.stdout).length;
}

// The files the PR changes, one path per line (pipeline_status writes them to $WORK/changed.txt).
export const readChanged = (listing: string) => splitLines(readFileSync(listing, "utf8"));

// The way out of a keyword trigger that misfired: a reason tied to real lines of the diff, repeated in the draft, and read by a person (the gate prints MANUAL).
function checkNotApplicable(reason: unknown, draft: string | undefined, wt: string | undefined, head: string, changed: string[] | undefined): string[] {
  const pathOf = (cite: string) => cite.slice(0, cite.lastIndexOf(":"));
  // A citation names a path (a dot or a slash), so a time like 10:30 in the sentence is not one.
  const cites = typeof reason === "string" ? (reason.match(CITATION) ?? []).filter((cite) => /[./]/.test(pathOf(cite))) : [];
  if (typeof reason !== "string" || chars(reason.trim()) < 40 || !cites.length) return ["not_applicable needs a reason of at least 40 characters that cites a file:line of the diff"];
  const errors: string[] = [];
  const missing = cites.filter((cite) => wt && !locationExists(wt, head, cite));
  if (missing.length) errors.push(`not_applicable cites locations that do not exist at the PR head: ${reprList(missing)}`);
  // A line that exists proves nothing about a diff that never touches it: one cited file must be a file the PR changes.
  if (changed && !cites.some((cite) => changed.includes(pathOf(cite).replace(/^\.\//, "")))) errors.push("not_applicable must cite at least one file the PR changes");
  // Words, not characters, so a line break or extra spaces in the draft do not hide the reason.
  const words = [...reason.split(/\s+/).filter(Boolean).join(" ")].slice(0, 40).join("").split(" ");
  if (draft !== undefined && !new RegExp(`^- not-applicable \\| ${words.map(escapeRe).join("\\s+")}`, "mu").test(draft)) errors.push("draft must list `- not-applicable | <the reason>` under Consumer impact");
  return errors;
}

export function check(path: string, head: string, required: boolean, draft?: string, event?: string, wt?: string, changed?: string[]): string[] {
  if (!existsSync(path) && !required) return [];
  if ([path, dirname(path), dirname(dirname(path))].some(isSymlink)) return ["the manifest and the PR evidence folder must not be symlinks"];
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return ["missing or invalid consumer-impact.json"];
  }
  if (!isObject(data)) return ["consumer-impact.json must be an object"];
  const errors: string[] = [];
  if (!SHA.test(head) || data.producer_head !== head) errors.push("producer_head must match the current full PR head");
  if (typeof data.discovery !== "string" || chars(data.discovery.trim()) < 20) errors.push("discovery must describe sources searched and limits");
  if ("not_applicable" in data) {
    const listed = data.consumers;
    if (Array.isArray(listed) ? listed.length : listed) errors.push("not_applicable cannot be combined with consumers");
    return [...errors, ...checkNotApplicable(data.not_applicable, draft, wt, head, changed)];
  }
  const consumers = data.consumers;
  if (!Array.isArray(consumers) || !consumers.length) return [...errors, "list at least one candidate, including unavailable or unknown consumers"];
  const names = new Set<string>();
  for (const item of consumers) {
    const name = isObject(item) ? item.name : undefined;
    if (!isObject(item) || typeof name !== "string" || !name.trim() || names.has(name)) {
      errors.push("consumer must be an object with a nonempty unique name");
      continue;
    }
    names.add(name);
    if (draft !== undefined) errors.push(...checkConsumer(path, item, name, head, draft, event));
  }
  return errors;
}

export function cli(argv: string[]): number {
  let args;
  try {
    args = parseArgs({ args: argv, allowPositionals: true, options: { head: { type: "string" }, required: { type: "boolean" }, wt: { type: "string" }, changed: { type: "string" } } });
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  const { values, positionals } = args;
  if (positionals.length !== 1 || values.head === undefined) {
    console.error("usage: consumer_impact <path> --head <sha> [--required] [--wt <worktree>] [--changed <file>]");
    return 2;
  }
  const errors = check(positionals[0]!, values.head, values.required ?? false, undefined, undefined, values.wt, values.changed ? readChanged(values.changed) : undefined);
  for (const error of errors) console.log(`CONSUMER: FAIL   map ${error}`);
  if (!errors.length) console.log("CONSUMER: PASS   map consumer inventory checked structurally");
  return errors.length ? 1 : 0;
}

if (isMain(import.meta)) process.exitCode = cli(process.argv.slice(2));
