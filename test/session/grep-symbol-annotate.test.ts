import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const mod = await import(`../../extensions/session/grep-symbol-annotate.ts?test=${Date.now()}`);
const { Annotator, annotateSearchText, extractSymbols, singleFileTarget, default: grepSymbolAnnotate } = mod;

const PY = `import os

class App:
    """doc"""

    def handle(self, req):
        if req:
            return 42
        return 0

    class Inner:
        def nested(self):
            pass

def top_level():
    pass
`;

const TS = `export interface Config {
    debug: boolean;
}

export class Service {
    start(): void {
        console.log("start");
    }
}

export function helper(x: number): number {
    return x + 1;
}

const braceArrow = (n: number): number => {
    return n;
};

const exprArrow = (n: number): number => n + 1;
`;

const GO = `package main

type Server struct {
    port int
}

func (s *Server) Handle() {
    serve()
}

func top() {
}
`;

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "grep-annotate-"));
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function annotate(text: string, dir: string, command?: string): string {
  return annotateSearchText(text, new Annotator(dir), command);
}

test("python: annotates with innermost symbol and name path", () => {
  const dir = fixture({ "app.py": PY });
  assert.equal(annotate("app.py:8:            return 42", dir), "app.py:8::App/handle:            return 42");
  assert.equal(annotate("app.py:13:            pass", dir), "app.py:13::App/Inner/nested:            pass");
  assert.equal(annotate("app.py:16:    pass", dir), "app.py:16::top_level:    pass");
  // class-level hit annotates the container itself
  assert.equal(annotate("app.py:4:    \"\"\"doc\"\"\"", dir), "app.py:4::App:    \"\"\"doc\"\"\"");
});

test("ts/js: interface, class method, function, brace arrow", () => {
  const dir = fixture({ "util.ts": TS });
  assert.equal(annotate("util.ts:7:        console.log(\"start\");", dir), "util.ts:7::Service/start:        console.log(\"start\");");
  assert.equal(annotate("util.ts:12:    return x + 1;", dir), "util.ts:12::helper:    return x + 1;");
  assert.equal(annotate("util.ts:17:    return n;", dir), "util.ts:17::braceArrow:    return n;");
  // shortcut: expression-bodied arrows have no brace range, left untouched
  assert.equal(annotate("util.ts:20:const exprArrow = (n: number): number => n + 1;", dir), "util.ts:20:const exprArrow = (n: number): number => n + 1;");
  // context lines of pi's built-in grep tool use `path-line-` and stay untouched
  assert.equal(annotate("util.ts-6-// before", dir), "util.ts-6-// before");
});

test("go: functions and type containers", () => {
  const dir = fixture({ "main.go": GO });
  const syms = extractSymbols(GO, ".go").map((s: { namePath: string }) => s.namePath).sort();
  assert.deepEqual(syms, ["Handle", "Server", "top"]);
  assert.equal(annotate("main.go:8:    serve()", dir), "main.go:8::Handle:    serve()");
});

test("parser: regex literals in bodies and multiline signatures keep correct ranges", () => {
  const src = `function hasQuote(s: string): boolean {
    return /"/.test(s);
}

function endsBrace(line: string): boolean {
    return /\\}$/.test(line);
}

export function handler(
    pi: { on: (event: string, cb: () => void) => void },
) {
    pi.on("x", () => {});
}
`;
  const syms = extractSymbols(src, ".ts");
  const range = (name: string): [number, number] | null => {
    const s = syms.find((x: { name: string; start: number; end: number }) => x.name === name);
    return s ? [s.start, s.end] : null;
  };
  assert.deepEqual(range("hasQuote"), [1, 3]);
  assert.deepEqual(range("endsBrace"), [5, 7]);
  assert.deepEqual(range("handler"), [9, 13]);
});

test("single-file mode re-attaches the filename", () => {
  const dir = fixture({ "app.py": PY });
  const out = annotate("8:            return 42", dir, "grep 42 app.py");
  assert.equal(out, "app.py:8::App/handle:            return 42");
  // with a filename already present, no re-attachment happens
  assert.equal(annotate("app.py:8:            return 42", dir, "grep 42 app.py"), "app.py:8::App/handle:            return 42");
  assert.equal(singleFileTarget("rg foo app.py", dir), "app.py");
  assert.equal(singleFileTarget("rg foo app.py other.py", dir), null);
  assert.equal(singleFileTarget("rg foo src", dir), null); // directory
  assert.equal(singleFileTarget("echo grep", dir), null);
  assert.equal(singleFileTarget("grep 42 app.py; grep 0 app.py", dir), null);
});

test("budget: at most MAX_NEW_FILES newly parsed files per call", () => {
  const files: Record<string, string> = {};
  const lines: string[] = [];
  for (let i = 1; i <= 12; i++) {
    const name = `f${String(i).padStart(2, "0")}.py`;
    files[name] = "def target():\n    pass\n";
    lines.push(`${name}:2:    pass`);
  }
  const dir = fixture(files);
  const out = annotate(lines.join("\n"), dir);
  const annotated = out.split("\n").filter((l) => l.includes("::target")).length;
  assert.equal(annotated, 10);
  assert.match(out.split("\n")[11], /^f12\.py:2:/); // 11th and 12th file unannotated
  assert.doesNotMatch(out.split("\n")[11], /::/);
});

test("budget knob: 0 and negative disable, unset parses the default", () => {
  const dir = fixture({ "app.py": PY });
  process.env.PI_GREP_ANNOTATE_MAX_FILES = "0";
  const off = new Annotator(dir);
  assert.equal(annotateSearchText("app.py:8:            return 42", off), "app.py:8:            return 42");
  assert.equal(off.hits, 0);
  process.env.PI_GREP_ANNOTATE_MAX_FILES = "-1";
  const neg = new Annotator(dir);
  assert.equal(annotateSearchText("app.py:8:            return 42", neg), "app.py:8:            return 42");
  delete process.env.PI_GREP_ANNOTATE_MAX_FILES;
  const on = new Annotator(dir);
  assert.equal(annotateSearchText("app.py:8:            return 42", on), "app.py:8::App/handle:            return 42");
});

test("zero and negative line numbers annotate nothing", () => {
  const dir = fixture({ "app.py": PY });
  const ann = new Annotator(dir);
  assert.equal(ann.namePath("app.py", 0), null);
  assert.equal(ann.namePath("app.py", -5), null);
  assert.equal(ann.hits, 0);
});

test("non-source files and missing files are skipped", () => {
  const dir = fixture({ "notes.md": "# hi" });
  assert.equal(annotate("notes.md:1:# hi", dir), "notes.md:1:# hi");
  assert.equal(annotate("ghost.py:1:x = 1", dir), "ghost.py:1:x = 1");
  // absolute paths outside the root are skipped
  assert.equal(annotate("/etc/passwd:1:root:x:0:0", dir), "/etc/passwd:1:root:x:0:0");
});

test("no hits leaves output untouched", () => {
  const dir = fixture({ "app.py": PY });
  const text = "app.py:99:    nothing here";
  assert.equal(annotate(text, dir), text);
  const ann = new Annotator(dir);
  assert.equal(annotateSearchText("everything:1:ok", ann), "everything:1:ok");
  assert.equal(ann.hits, 0);
});

test("empty input leaves everything untouched", () => {
  const dir = fixture({ "empty.py": "", "app.py": PY });
  assert.deepEqual(extractSymbols("", ".py"), []);
  assert.deepEqual(extractSymbols("", ".ts"), []);
  assert.deepEqual(extractSymbols("x = 1", ".md"), []);
  assert.equal(singleFileTarget("", dir), null);
  assert.equal(annotate("", dir), "");
  assert.equal(annotate("", dir, "grep foo app.py"), "");
  assert.equal(annotate("empty.py:1:x = 1", dir), "empty.py:1:x = 1");
  const ann = new Annotator(dir);
  assert.equal(annotateSearchText("app.py:99:    pass", ann), "app.py:99:    pass");
  assert.equal(ann.hits, 0);
});

test("hook wiring: bash grep command and built-in grep tool", async () => {
  const dir = fixture({ "app.py": PY });
  const handlers: ((event: any, ctx: any) => Promise<unknown>)[] = [];
  grepSymbolAnnotate({ on: (_event: string, h: (event: any, ctx: any) => Promise<unknown>) => handlers.push(h) });
  const handler = handlers[0];

  const bashEvent = {
    toolName: "bash",
    isError: false,
    input: { command: "grep handle app.py" },
    content: [{ type: "text", text: "8:            return 42" }],
    structuredContent: { output: "8:            return 42", exit_code: 0 },
  };
  const patched = await handler(bashEvent, { cwd: dir });
  assert.deepEqual(patched, {
    content: [{ type: "text", text: "app.py:8::App/handle:            return 42" }],
    structuredContent: { output: "8:            return 42", exit_code: 0 },
  });

  // non-grep bash command: no patch
  assert.equal(await handler({ ...bashEvent, input: { command: "ls app.py" } }, { cwd: dir }), undefined);
  // missing command: skipped
  assert.equal(await handler({ ...bashEvent, input: {} }, { cwd: dir }), undefined);
  // rg --json: skipped
  assert.equal(await handler({ ...bashEvent, input: { command: "rg --json handle app.py" } }, { cwd: dir }), undefined);
  // error result: skipped
  assert.equal(await handler({ ...bashEvent, isError: true }, { cwd: dir }), undefined);
  assert.equal(await handler({ ...bashEvent, content: [{ type: "text", text: "" }] }, { cwd: dir }), undefined);
  // built-in grep tool
  const grepEvent = {
    toolName: "grep",
    isError: false,
    input: { pattern: "handle" },
    content: [{ type: "text", text: "app.py:6:    def handle(self, req):" }],
  };
  const grepPatched = await handler(grepEvent, { cwd: dir });
  assert.deepEqual(grepPatched, { content: [{ type: "text", text: "app.py:6::App/handle:    def handle(self, req):" }], structuredContent: undefined });
  // other tools ignored
  assert.equal(await handler({ ...grepEvent, toolName: "read" }, { cwd: dir }), undefined);
});