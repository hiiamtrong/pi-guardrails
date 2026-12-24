import { execFileSync, spawn } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { editsOf } from "../shared/edits.ts";
import { askNoul } from "../shared/jev.ts";

type ToolCallResult = { block: true; reason: string } | undefined;
type ExtensionAPI = {
  on: (
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      ctx: ExtensionContext,
    ) => Promise<ToolCallResult>,
  ) => void;
};

type ToolInput = { path?: unknown; content?: unknown; edits?: unknown };
type ToolCallEvent = { toolName?: unknown; input?: ToolInput };
type ExtensionContext = {
  cwd: string;
  hasUI?: boolean;
  ui?: {
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
  };
};

const CODE_FILE =
  /\.(?:c|cc|cpp|cs|cxx|go|h|hpp|hxx|java|js|jsx|mjs|php|py|rb|rs|sh|sql|swift|ts|tsx|yaml|yml|zsh)$/i;
const HASH_COMMENT_FILE = /\.(?:php|py|rb|sh|yaml|yml|zsh)$/i;
const ANY_HASH_COMMENT_FILE = /\.(?:php|py|rb)$/i;
const SHELL_HASH_COMMENT_FILE = /\.(?:sh|zsh)$/i;
const SLASH_COMMENT_FILE =
  /\.(?:c|cc|cpp|cs|cxx|go|h|hpp|hxx|java|js|jsx|mjs|php|rs|swift|ts|tsx)$/i;
const BLOCK_COMMENT_FILE =
  /\.(?:c|cc|cpp|cs|cxx|go|h|hpp|hxx|java|js|jsx|mjs|php|rs|sql|swift|ts|tsx)$/i;
const SQL_COMMENT_FILE = /\.sql$/i;
const REGEX_LITERAL_FILE = /\.(?:js|jsx|mjs|ts|tsx)$/i;
const CXX_RAW_STRING_FILE = /\.(?:cc|cpp|cxx|h|hpp|hxx)$/i;
const RUST_RAW_STRING_FILE = /\.rs$/i;
const NESTED_BLOCK_COMMENT_FILE = /\.(?:rs|swift)$/i;
const SUPPRESSION_COMMENT =
  /(?:#\s*(?:type:\s*ignore|noqa|pylint:\s*disable|pragma:\s*no\s*cover)|\/\/\s*@ts-(?:ignore|expect-error)|\/\/\s*eslint-disable)\b/i;
const FUTURE_ANNOTATIONS = /^\s*from\s+__future__\s+import\s+annotations\s*$/m;

function startsRegexLiteral(prefix: string): boolean {
  const trimmed = prefix.trimEnd();
  return (
    !trimmed ||
    /(?:=>|[=(:,[\]!&|?{};+*%^~<>-])$/.test(trimmed) ||
    /\b(?:await|case|delete|do|else|in|instanceof|new|of|return|throw|typeof|void|yield)$/.test(
      trimmed,
    ) ||
    /\b(?:for(?:\s+await)?|if|while|with)\s*\([\s\S]*\)\s*$/.test(trimmed)
  );
}

type Quote = "'" | '"' | "`" | "'''" | '"""';
function startsHashComment(path: string, line: string, index: number): boolean {
  return (
    HASH_COMMENT_FILE.test(path) &&
    (ANY_HASH_COMMENT_FILE.test(path) ||
      index === 0 ||
      /\s/.test(line[index - 1]) ||
      (SHELL_HASH_COMMENT_FILE.test(path) && /[;&|()]/.test(line[index - 1])))
  );
}

type LexicalState = {
  blockCommentDepth?: number;
  quote?: Quote;
  rawStringEnd?: string;
  templateExpressionDepth?: number;
};

function withoutQuotedStrings(
  path: string,
  line: string,
  state: LexicalState = {},
): string {
  let masked = "";
  let quote = state.quote;
  let regex = false;
  let regexClass = false;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (state.blockCommentDepth) {
      masked += character;
      if (
        character === "/" &&
        line[index + 1] === "*" &&
        NESTED_BLOCK_COMMENT_FILE.test(path)
      ) {
        masked += "*";
        index += 1;
        state.blockCommentDepth += 1;
      } else if (character === "*" && line[index + 1] === "/") {
        masked += "/";
        index += 1;
        state.blockCommentDepth -= 1;
      }
      continue;
    }
    if (state.rawStringEnd) {
      const closing = line.indexOf(state.rawStringEnd, index);
      if (closing < 0) {
        masked += " ".repeat(line.length - index);
        break;
      }
      const end = closing + state.rawStringEnd.length;
      masked += " ".repeat(end - index);
      index = end - 1;
      state.rawStringEnd = undefined;
      continue;
    }
    if (escaped) {
      masked += " ";
      escaped = false;
      continue;
    }
    if (quote) {
      if (quote.length === 3 && line.startsWith(quote, index)) {
        masked += "   ";
        index += 2;
        quote = undefined;
        continue;
      }
      if (
        quote === "`" &&
        REGEX_LITERAL_FILE.test(path) &&
        character === "$" &&
        line[index + 1] === "{"
      ) {
        masked += "  ";
        index += 1;
        quote = undefined;
        state.templateExpressionDepth = 1;
        continue;
      }
      masked += " ";
      if (character === "\\") escaped = true;
      else if (quote.length === 1 && character === quote) quote = undefined;
      continue;
    }
    if (regex) {
      masked += " ";
      if (character === "\\") escaped = true;
      else if (character === "[") regexClass = true;
      else if (character === "]") regexClass = false;
      else if (character === "/" && !regexClass) regex = false;
      continue;
    }
    if (state.templateExpressionDepth) {
      if (character === "{") state.templateExpressionDepth += 1;
      else if (character === "}") {
        state.templateExpressionDepth -= 1;
        if (!state.templateExpressionDepth) {
          quote = "`";
          masked += " ";
          continue;
        }
      }
    }
    if (character === "r" && RUST_RAW_STRING_FILE.test(path)) {
      let opening = index + 1;
      while (line[opening] === "#") opening += 1;
      if (line[opening] === '"') {
        const hashes = line.slice(index + 1, opening);
        state.rawStringEnd = `"${hashes}`;
        masked += " ".repeat(opening - index + 1);
        index = opening;
        continue;
      }
    }
    if (
      character === "R" &&
      line[index + 1] === '"' &&
      CXX_RAW_STRING_FILE.test(path)
    ) {
      const opening = line.indexOf("(", index + 2);
      const delimiter = opening < 0 ? "" : line.slice(index + 2, opening);
      if (
        opening >= 0 &&
        delimiter.length <= 16 &&
        !/[\s()\\]/.test(delimiter)
      ) {
        state.rawStringEnd = `)${delimiter}"`;
        masked += " ".repeat(opening - index + 1);
        index = opening;
        continue;
      }
    }
    if (character === "#" && startsHashComment(path, line, index)) {
      state.quote = quote;
      return masked + line.slice(index);
    }
    if (
      character === "-" &&
      line[index + 1] === "-" &&
      SQL_COMMENT_FILE.test(path)
    ) {
      state.quote = quote;
      return masked + line.slice(index);
    }
    if (character === "'" || character === '"' || character === "`") {
      const triple =
        /\.py$/i.test(path) && line.startsWith(character.repeat(3), index);
      quote = triple ? (character.repeat(3) as Quote) : character;
      masked += triple ? "   " : " ";
      if (triple) index += 2;
      continue;
    }
    if (
      character === "/" &&
      line[index + 1] === "/" &&
      SLASH_COMMENT_FILE.test(path)
    ) {
      state.quote = quote;
      return masked + line.slice(index);
    }
    if (
      character === "/" &&
      line[index + 1] === "*" &&
      BLOCK_COMMENT_FILE.test(path)
    ) {
      masked += "/*";
      index += 1;
      state.blockCommentDepth = 1;
      continue;
    }
    if (
      character === "/" &&
      REGEX_LITERAL_FILE.test(path) &&
      startsRegexLiteral(masked)
    ) {
      regex = true;
      masked += " ";
      continue;
    }
    masked += character;
  }
  state.quote = quote;
  return masked;
}

function hasReviewableComment(
  path: string,
  line: string,
  code = withoutQuotedStrings(path, line),
): boolean {
  if (FUTURE_ANNOTATIONS.test(line)) return true;
  return (
    (ANY_HASH_COMMENT_FILE.test(path) && /#/.test(code)) ||
    (SHELL_HASH_COMMENT_FILE.test(path) && /(?:^|[\s;&|()])#/.test(code)) ||
    (HASH_COMMENT_FILE.test(path) && /(?:^|\s)#/.test(code)) ||
    (SLASH_COMMENT_FILE.test(path) && /\/\//.test(code)) ||
    (BLOCK_COMMENT_FILE.test(path) && /\/\*/.test(code)) ||
    (SQL_COMMENT_FILE.test(path) && /--/.test(code)) ||
    SUPPRESSION_COMMENT.test(code)
  );
}

// A suppression must match as a whole line: `# type: ignore` on a new line is a new suppression even when an old line has the same text.
function commentKey(path: string, line: string): string {
  const code = withoutQuotedStrings(path, line);
  if (SUPPRESSION_COMMENT.test(code)) return line.trim();
  const at = code.search(/#|\/\/|\/\*|--/);
  return (at === -1 ? line : line.slice(at)).trim();
}

function existingComments(path: string, before: string | undefined): Set<string> {
  const known = new Set<string>();
  const lexicalState: LexicalState = {};
  for (const line of (before ?? "").split("\n")) {
    const startedInBlockComment = Boolean(lexicalState.blockCommentDepth);
    const code = withoutQuotedStrings(path, line, lexicalState);
    if (startedInBlockComment || hasReviewableComment(path, line, code)) known.add(commentKey(path, line));
  }
  return known;
}

// A rewrite that keeps a comment as it is must not send that comment back for review.
function currentContent(path: string, cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  try {
    const file = resolve(cwd, path);
    return statSync(file).size > 1_000_000 ? undefined : readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function reviewableContext(path: string, text: string, known: Set<string> = new Set()): string[] {
  const lines = text.split("\n");
  const selected = new Set<number>();
  const reviewableLines = new Set<number>();
  const lexicalState: LexicalState = {};
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const startedInBlockComment = Boolean(lexicalState.blockCommentDepth);
    const code = withoutQuotedStrings(path, line, lexicalState);
    const reviewable =
      (startedInBlockComment || hasReviewableComment(path, line, code)) &&
      !known.has(commentKey(path, line));
    if (reviewable) {
      reviewableLines.add(index);
      for (const candidate of [index - 1, index, index + 1]) {
        if (candidate >= 0 && candidate < lines.length) selected.add(candidate);
      }
    }
  }
  return [...selected]
    .sort((left, right) => left - right)
    .map((index) => {
      const line = lines[index];
      if (reviewableLines.has(index)) return line;
      return line.length > 500 ? `${line.slice(0, 500)}…` : line;
    });
}

export function extractReviewCandidate(
  event: ToolCallEvent,
  cwd?: string,
): string | undefined {
  const path = event.input?.path;
  if (typeof path !== "string" || !CODE_FILE.test(path)) return undefined;

  const additions: { text: string; before?: string }[] =
    event.toolName === "write" && typeof event.input?.content === "string"
      ? [{ text: event.input.content, before: currentContent(path, cwd) }]
      : event.toolName === "edit"
        ? editsOf(event.input).flatMap((edit) =>
            typeof edit.newText === "string"
              ? [{ text: edit.newText, before: typeof edit.oldText === "string" ? edit.oldText : undefined }]
              : [],
          )
        : [];
  const candidate = additions
    .flatMap(({ text, before }) => reviewableContext(path, text, existingComments(path, before)))
    .join("\n");
  return candidate || undefined;
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

// Follows symlinks even when the file, or its folder, does not exist yet.
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

// A linked worktree lives outside its project folder, so match it by its main checkout.
function mainCheckout(file: string): string | undefined {
  let dir = dirname(file);
  while (!statSync(dir, { throwIfNoEntry: false }) && dir !== dirname(dir)) dir = dirname(dir);
  try {
    const gitDir = execFileSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return basename(gitDir) === ".git" ? realPath(dirname(gitDir)) : undefined;
  } catch {
    return undefined;
  }
}

// Read from the user's home only, so a repository cannot exempt itself.
function projectAllowlist(ctx: ExtensionContext): string[] {
  const configPath =
    process.env.PI_COMMENT_GUARD_CONFIG ?? join(homedir(), ".pi", "agent", "comment-guard.json");
  try {
    const entries: unknown = JSON.parse(readFileSync(configPath, "utf8")).projectAllowlist ?? [];
    if (!Array.isArray(entries)) throw new Error("projectAllowlist must be an array");
    return entries
      .filter((entry): entry is string => typeof entry === "string")
      .map(expandHome)
      .filter((entry) => isAbsolute(entry))
      .map((entry) => realPath(resolve(entry)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && ctx.hasUI)
      ctx.ui?.notify?.(`Ignoring ${configPath}: ${(error as Error).message}`, "warning");
    return [];
  }
}

function isAllowlisted(path: string, ctx: ExtensionContext): boolean {
  const projects = projectAllowlist(ctx);
  if (!projects.length) return false;
  // Pi's file tools drop a leading `@` and expand `~` before writing.
  const file = realPath(resolve(ctx.cwd, expandHome(path.replace(/^@/, ""))));
  const within = (target: string) =>
    projects.some((project) => target === project || target.startsWith(join(project, sep)));
  if (within(file)) return true;
  const checkout = mainCheckout(file);
  return checkout !== undefined && within(checkout);
}

function reviewPrompt(path: string, proposedText: string): string {
  return `You are the sole comment reviewer. Review only the proposed code change below for ${path}.

Approve a comment only when it documents a verified non-obvious WHY (constraint, compatibility, security, or operational reason) that cannot be clear from the code. Reject comments that restate code, narrate implementation, add speculative type/linter suppressions, or add \`from __future__ import annotations\` without a demonstrated runtime need. Suppression comments require a concrete verified tool error and must normally be rejected in favor of fixing the code/config.

Return exactly one first line: APPROVE or REJECT. On later lines, give a concise reason. Do not modify files.

Proposed change:
\`\`\`
${proposedText}
\`\`\``;
}

function runReviewer(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  maxBuffer: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    // stdin must be closed (not inherited/piped): a nested `pi` process sharing
    // the parent session's terminal otherwise blocks forever waiting on stdin EOF.
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      if (stdout.length < maxBuffer) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < maxBuffer) stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else
        reject(new Error(`Command failed with exit code ${code}: ${stderr}`));
    });
  });
}

const JEV_QUESTIONS = {
  documentsWhy:
    "Every comment in `change` documents a non-obvious reason (a constraint, compatibility, security, or operational concern) that the surrounding code does not make clear",
  restatesCode:
    "At least one comment in `change` only repeats what the adjacent code already says, adding no information beyond it",
  unverifiedSuppression:
    "`change` adds a type or linter suppression (such as `type: ignore`, `noqa`, `@ts-ignore`, `eslint-disable`) or `from __future__ import annotations` without naming the concrete tool error it works around",
};

export function jevVerdict(
  answers: Record<string, number>,
): "APPROVE" | "REJECT" | undefined {
  const { documentsWhy, restatesCode, unverifiedSuppression } = answers;
  if (restatesCode >= 0.8 || unverifiedSuppression >= 0.8 || documentsWhy <= 0.2)
    return "REJECT";
  // Calibrated with `bench/jev-bench.ts comment-guard`; rerun it before changing.
  if (documentsWhy >= 0.6 && restatesCode <= 0.4 && unverifiedSuppression <= 0.2)
    return "APPROVE";
  return undefined;
}

async function review(
  path: string,
  proposedText: string,
  ctx: ExtensionContext,
): Promise<string> {
  try {
    const answers = await askNoul({ path, change: proposedText }, JEV_QUESTIONS);
    const verdict = jevVerdict(answers);
    const scores = Object.entries(answers)
      .map(([id, noul]) => `${id}=${noul.toFixed(2)}`)
      .join(", ");
    if (verdict) return `${verdict}\nJev: ${scores}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (ctx.hasUI)
      ctx.ui?.notify?.(`Jev unavailable, using Pi reviewer: ${message}`, "warning");
  }
  if (ctx.hasUI) ctx.ui?.notify?.(`Reviewing comment in ${path}...`, "info");
  const executable = process.env.PI_COMMENT_REVIEWER_EXECUTABLE ?? "pi";
  const stdout = await runReviewer(
    executable,
    ["--tools", "read,grep,find,ls", "-p", reviewPrompt(path, proposedText)],
    ctx.cwd,
    120_000,
    64 * 1024,
  );
  return stdout.trim();
}

/** The prompt asks for the verdict on line one. A reviewer that explains first still counts, but only through a line that is just the verdict, so a rule it quotes (`- APPROVE only when ...`) is not mistaken for one. */
export function reviewerVerdict(output: string): "APPROVE" | "REJECT" | undefined {
  const lead = output.trim().match(/^(APPROVE|REJECT)[ \t]*(?:$|\n|[:.\-–—*,!])/i);
  if (lead) return lead[1].toUpperCase() as "APPROVE" | "REJECT";
  for (const line of output.split("\n")) {
    const match = line.match(/^[\s>*_`#|-]*(?:[Vv]erdict\s*[:\u2013\u2014-]?[\s*_`]*)?(APPROVE|REJECT)[\s*_`.:!]*$/);
    if (match) return match[1] as "APPROVE" | "REJECT";
  }
  return undefined;
}

export default function (pi: ExtensionAPI): void {
  pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext) => {
    const path = event.input?.path;
    if (typeof path !== "string") return;

    try {
      const proposedText = extractReviewCandidate(event, ctx.cwd);
      if (!proposedText || isAllowlisted(path, ctx)) return;
      const verdict = await review(path, proposedText, ctx);
      if (reviewerVerdict(verdict) === "APPROVE") return;
      return {
        block: true,
        reason: `Comment reviewer rejected this change: ${verdict || "no verdict returned"}`,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        block: true,
        reason: `Comment reviewer could not run; refusing to add unreviewed comments: ${message}`,
      };
    }
  });
}
