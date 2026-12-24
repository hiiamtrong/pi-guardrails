/**
 * Annotate rg/grep search results with the enclosing symbol, modeled on
 * SWELSP's grep hooks: `path:line:content` becomes `path:line::Class.method:content`.
 *
 * Wiring:
 * - bash tool results whose command invokes grep/rg/egrep/fgrep
 * - the built-in grep tool (ripgrep-backed)
 *
 * Symbol extraction is regex + brace/indent scanning, no tree-sitter
 * dependency: python by indentation, brace languages by a per-language
 * pattern table. Budget per call: at most MAX_NEW_FILES newly parsed files.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";

export type SymbolKind = "class" | "function";

export type SourceSymbol = {
  name: string;
  kind: SymbolKind;
  namePath: string;
  start: number; // 1-based, inclusive
  end: number;
};

type RawSymbol = Omit<SourceSymbol, "namePath">;

export const SRC_EXTS = new Set([
  ".py", ".go", ".rs", ".java", ".php", ".js", ".jsx", ".mjs", ".cjs",
  ".ts", ".tsx", ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".cs",
  ".kt", ".scala", ".swift",
]);
// shortcut: ruby needs `end`-matching instead of braces/indent, skipped until requested

const MAX_FILE_BYTES = 2 * 1024 * 1024;
// shortcut: arrow functions with expression bodies (`const f = () => x;`) have
// no brace range to anchor; only brace-bodied arrows get annotated.
const GREP_CMD_RE = /(?:^|[|;&\s])(?:grep|rg|egrep|fgrep)\s/;
const GREP_BINARIES = new Set(["grep", "rg", "egrep", "fgrep"]);
const VALUE_FLAGS = new Set([
  "-e", "-f", "-g", "--glob", "--regexp", "--file", "-t", "--type",
  "-A", "-B", "-C", "--after-context", "--before-context", "--context",
  "-m", "--max-count", "--exclude", "--exclude-dir",
]);
const KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "do", "else", "try", "finally",
  "return", "new", "delete", "await", "yield", "match", "when", "unless",
  "elif", "where", "require", "ensure", "begin", "rescue",
  "function", "func", "fn",
]);

// `/` starts a regex literal when the previous significant char cannot end an
// operand, or the previous word is a keyword that takes one.
const REGEX_PREV = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "~", "^", "<", ">"]);
const REGEX_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "do", "else", "case", "yield", "await", "delete", "void", "throw"]);

// Returns the index of the last flag char of the regex literal at `start`, or
// -1 when there is no closing slash on this line (it is division instead).
function scanRegexLiteral(text: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") { i++; continue; }
    if (c === "\n") return -1;
    if (inClass) { if (c === "]") inClass = false; continue; }
    if (c === "[") { inClass = true; continue; }
    if (c === "/") {
      let j = i + 1;
      while (j < text.length && /[a-z]/.test(text[j])) j++;
      return j - 1;
    }
  }
  return -1;
}

type Pattern = { re: RegExp; nameGroup: number; kind: SymbolKind };

const MODIFIERS =
  "(?:(?:export|default|public|private|protected|static|abstract|final|override|readonly|declare|open|sealed|internal|virtual|inline|explicit|partial|data|local|native|synchronized|transient|volatile|unsafe|extern|pub)\\s+)*";

const GENERIC_PATTERNS: Pattern[] = [
  { re: new RegExp(`^\\s*${MODIFIERS}(class|interface|enum|record|trait|namespace|struct|module|extension)\\s+(\\w+)`), nameGroup: 2, kind: "class" },
  { re: new RegExp(`^\\s*${MODIFIERS}(?:function|func|fn)\\s+(\\w+)`), nameGroup: 1, kind: "function" },
  // name(params) with an optional same-line or next-line `{`; the `;` guard in
  // scanBrace rejects prototypes and expression statements.
  { re: new RegExp(`^\\s*${MODIFIERS}(?:[\\w$<>\\[\\],.\\s?]+?\\s+)?(\\w+)\\s*\\([^;{]*\\)\\s*(?:[^;{]*?)\\{?\\s*$`), nameGroup: 1, kind: "function" },
  { re: /^\s*(?:(?:export|declare)\s+)?(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^()]*\)|\w+)\s*(?::[^=]+)?=>/, nameGroup: 1, kind: "function" },
];

const GO_PATTERNS: Pattern[] = [
  { re: /^type\s+(\w+)\s+(?:struct|interface)\b/, nameGroup: 1, kind: "class" },
  { re: /^func\s+(?:\([^)]*\)\s*)?(\w+)/, nameGroup: 1, kind: "function" },
];

const RUST_PATTERNS: Pattern[] = [
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+(\w+)/, nameGroup: 1, kind: "class" },
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+(\w+)/, nameGroup: 1, kind: "class" },
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+(\w+)/, nameGroup: 1, kind: "class" },
  { re: /^\s*(?:pub\s+)?(?:default\s+)?impl(?:\s*<[^>]*>)?\s*(?:[\w:]+\s+for\s+)?(\w+)/, nameGroup: 1, kind: "class" },
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?\w+\s+)?fn\s+(\w+)/, nameGroup: 1, kind: "function" },
];

function patternsFor(ext: string): Pattern[] {
  if (ext === ".go") return GO_PATTERNS;
  if (ext === ".rs") return RUST_PATTERNS;
  return GENERIC_PATTERNS;
}

// shortcut: the scanner tracks strings, comments, and regex literals, and
// ignores braces inside parens (parameter types), but not regexes containing
// newlines; rare enough in source to ignore.
function scanBrace(text: string, from: number): { close: number } | null {
  let depth = 0;
  let parens = 0;
  let mode: "code" | "sq" | "dq" | "tick" | "line" | "block" = "code";
  let prevSig = "";
  let lastWord = "";
  let curWord = "";
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (mode === "code") {
      if (c === "'") mode = "sq";
      else if (c === '"') mode = "dq";
      else if (c === "`") mode = "tick";
      else if (c === "/" && n === "/") { mode = "line"; i++; }
      else if (c === "/" && n === "*") { mode = "block"; i++; }
      else if (c === "/" && (!prevSig || REGEX_PREV.has(prevSig) || REGEX_WORDS.has(lastWord))) {
        const end = scanRegexLiteral(text, i);
        if (end >= 0) { i = end; prevSig = "/"; lastWord = ""; curWord = ""; continue; }
        // not a regex after all: fall through as division
      }
      else if (c === "{") { if (parens === 0) depth++; }
      else if (c === "}") {
        if (parens === 0) {
          depth--;
          if (depth === 0) return { close: i };
          if (depth < 0) return null;
        }
      } else if (c === "(") parens++;
      else if (c === ")") parens = Math.max(0, parens - 1);
      else if (c === ";" && depth === 0 && parens === 0) return null; // prototype/declaration, not a definition
      if (/\s/.test(c)) {
        if (curWord) { lastWord = curWord; curWord = ""; }
      } else {
        if (/\w/.test(c)) curWord += c;
        else { lastWord = curWord; curWord = ""; }
        prevSig = c;
      }
    } else if (mode === "sq") { if (c === "\\") i++; else if (c === "'") mode = "code"; }
    else if (mode === "dq") { if (c === "\\") i++; else if (c === '"') mode = "code"; }
    else if (mode === "tick") { if (c === "\\") i++; else if (c === "`") mode = "code"; }
    else if (mode === "line") { if (c === "\n") mode = "code"; }
    else if (mode === "block") { if (c === "*" && n === "/") { mode = "code"; i++; } }
  }
  return depth > 0 ? { close: text.length - 1 } : null;
}

function lineStarts(lines: string[]): number[] {
  const starts = [0];
  for (const line of lines) starts.push(starts[starts.length - 1] + line.length + 1);
  return starts;
}

function extractBrace(lines: string[], patterns: Pattern[]): RawSymbol[] {
  const text = lines.join("\n");
  const starts = lineStarts(lines);
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1; // 1-based
  };
  const out: RawSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    for (const p of patterns) {
      const m = p.re.exec(lines[i]);
      if (!m) continue;
      const name = m[p.nameGroup];
      if (!name || KEYWORDS.has(name)) break;
      const body = scanBrace(text, starts[i]);
      if (body) out.push({ name, kind: p.kind, start: i + 1, end: lineOf(body.close) });
      break;
    }
  }
  return out;
}

// shortcut: triple-quoted strings are not tracked, so a def/class line inside a
// docstring becomes a symbol; upgrade to string-state tracking if it matters.
function extractPython(lines: string[]): RawSymbol[] {
  const indentOf = (line: string): number => {
    const expanded = line.replace(/\t/g, "    ");
    return expanded.length - expanded.trimStart().length;
  };
  const out: RawSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^(\s*)(?:(?:async\s+)?def|class)\s+(\w+)/.exec(line);
    if (!m || !line.trim()) continue;
    const indent = m[1].replace(/\t/g, "    ").length;
    const kind: SymbolKind = /^\s*class\b/.test(line) ? "class" : "function";
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      if (indentOf(lines[j]) <= indent) break;
      end = j;
    }
    out.push({ name: m[2], kind, start: i + 1, end: end + 1 });
  }
  return out;
}

// namePath: innermost enclosing container wins, so a method inside a nested
// class reads `Outer.Inner.method`.
function linkNames(syms: RawSymbol[]): SourceSymbol[] {
  const ordered = [...syms].sort((a, b) => a.start - b.start || a.end - b.end);
  const paths = new Map<RawSymbol, string>();
  const result: SourceSymbol[] = [];
  for (const s of ordered) {
    let parent: string | null = null;
    let bestStart = -1;
    for (const c of ordered) {
      if (c.kind !== "class" || c === s) continue;
      if (c.start < s.start && s.end <= c.end && c.start > bestStart) {
        bestStart = c.start;
        parent = paths.get(c) ?? null;
      }
    }
    const namePath = parent ? `${parent}/${s.name}` : s.name;
    paths.set(s, namePath);
    result.push({ ...s, namePath });
  }
  return result;
}

export function extractSymbols(source: string, ext: string): SourceSymbol[] {
  if (!SRC_EXTS.has(ext)) return [];
  const lines = source.split("\n");
  const raw = ext === ".py" ? extractPython(lines) : extractBrace(lines, patternsFor(ext));
  return linkNames(raw);
}

export class Annotator {
  private cache = new Map<string, SourceSymbol[] | null>();
  private budget: number;
  hits = 0;
  readonly root: string;

  constructor(root: string, budget = Number(process.env.PI_GREP_ANNOTATE_MAX_FILES)) {
    this.root = root;
    this.budget = Number.isFinite(budget) ? Math.max(0, budget) : 10;
  }

  private relFor(rawPath: string): string | null {
    let p = rawPath.trim();
    if (p.startsWith("./")) p = p.slice(2);
    if (isAbsolute(p)) {
      if (p !== this.root && !p.startsWith(this.root.endsWith("/") ? this.root : `${this.root}/`)) return null;
      p = p.slice(this.root.length).replace(/^\/+/, "");
    }
    if (!SRC_EXTS.has(extname(p))) return null;
    const full = join(this.root, p);
    return existsSync(full) && statSync(full).isFile() ? p : null;
  }

  private symbolsFor(rel: string): SourceSymbol[] | null {
    const cached = this.cache.get(rel);
    if (cached !== undefined) return cached;
    if (this.budget <= 0) return null; // over the per-call budget; not cached
    this.budget--;
    let syms: SourceSymbol[] | null = null;
    try {
      const full = join(this.root, rel);
      if (statSync(full).size <= MAX_FILE_BYTES) {
        syms = extractSymbols(readFileSync(full, "utf8"), extname(rel));
        if (!syms.length) syms = null;
      }
    } catch {
      syms = null;
    }
    this.cache.set(rel, syms);
    return syms;
  }

  namePath(rawPath: string, line: number): string | null {
    const rel = this.relFor(rawPath);
    if (!rel) return null;
    const syms = this.symbolsFor(rel);
    if (!syms) return null;
    let best: SourceSymbol | null = null;
    for (const s of syms) {
      if (s.start <= line && line <= s.end && (!best || s.end - s.start < best.end - best.start)) best = s;
    }
    if (!best) return null;
    this.hits++;
    return best.namePath;
  }
}

export function singleFileTarget(command: string, root: string): string | null {
  // grep/rg on exactly one file prints `line:content` with no filename, so the
  // target has to come from argv.
  const tokens: string[] = [];
  for (const m of command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []) {
    tokens.push(m[0] === '"' || m[0] === "'" ? m.slice(1, -1) : m);
  }
  let gi = -1;
  let invocations = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (GREP_BINARIES.has(tokens[i])) { gi = i; invocations++; }
  }
  // bare line numbers from two single-file greps cannot be told apart
  if (gi < 0 || invocations > 1) return null;
  const args = tokens.slice(gi + 1);
  const paths: string[] = [];
  let skipNext = false;
  let seenPattern = false;
  for (const a of args) {
    if (skipNext) { skipNext = false; continue; }
    if (VALUE_FLAGS.has(a)) { skipNext = true; continue; }
    if (a.startsWith("-") || a === "--") continue;
    if (!seenPattern) { seenPattern = true; continue; } // first non-flag is the pattern
    paths.push(a);
  }
  if (paths.length !== 1) return null;
  const p = paths[0];
  const full = isAbsolute(p) ? p : join(root, p);
  return existsSync(full) && statSync(full).isFile() ? p : null;
}

const LINE_RE = /^\S[^\n:]*?:\d+:/;
const LINE_RE_G = /^(\S[^\n:]*?):(\d+):/gm;

export function annotateSearchText(text: string, ann: Annotator, command?: string): string {
  let out = text.replace(LINE_RE_G, (m, path: string, ln: string) => {
    const namePath = ann.namePath(path, Number(ln));
    return namePath ? `${path}:${ln}::${namePath}:${m.slice(path.length + ln.length + 2)}` : m;
  });
  const single = command ? singleFileTarget(command, ann.root) : null;
  if (single && !LINE_RE.test(out)) {
    out = out.replace(/^(\d+):/gm, (m, ln: string) => {
      const namePath = ann.namePath(single, Number(ln));
      return namePath ? `${single}:${ln}::${namePath}:${m.slice(ln.length + 1)}` : m;
    });
  }
  return out;
}

export default function grepSymbolAnnotate(
  pi: { on: (event: string, handler: (event: any, ctx: any) => unknown) => void },
) {
  pi.on("tool_result", async (event: any, ctx: any) => {
    if (event.isError || !Array.isArray(event.content)) return;
    let command: string | undefined;
    if (event.toolName === "bash") {
      command = typeof event.input?.command === "string" ? event.input.command : undefined;
      if (!command || !GREP_CMD_RE.test(` ${command}`)) return;
      // shortcut: `rg --json` emits structured events that need per-event parsing
      if (/\brg\b[\s\S]*--json\b/.test(command)) return;
    } else if (event.toolName !== "grep") {
      return;
    }
    const ann = new Annotator(typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd());
    const content = event.content.map((block: any) =>
      block?.type === "text" ? { ...block, text: annotateSearchText(block.text, ann, command) } : block,
    );
    return ann.hits ? { content, structuredContent: event.structuredContent } : undefined;
  });
}