// Lists new or changed tests whose expected value comes from a function call, or is a constant to check against the previous state
// (AGENTS.local.md:351). A heuristic that forces classifying each test, not a verdict: #19233 L863 built `expected` after the PR's own
// _rebuild, while the hard-coded (1, 3) at L869 rightly pinned that 7 messages become 3.
//
// Usage: node scan_expected.ts <worktree> <base> <head>
// TSV per test: path:line, test, from-call=<name@line>, literal=<value@line>. NONE when there is nothing.
import type { Node } from "web-tree-sitter";

import { changedNames, git } from "./git.ts";
import { parsePython } from "./python.ts";
import { isMain } from "../is_main.ts";

const row = (node: Node) => node.startPosition.row + 1;

// A comment trailing the body belongs to the node in tree-sitter but not in CPython's end_lineno.
function lastCodeRow(node: Node): number {
  const last = node.namedChildren.filter((child) => child.type !== "comment").at(-1);
  return last ? lastCodeRow(last) : node.endPosition.row + 1;
}

function unwrap(node: Node): Node {
  return node.type === "parenthesized_expression" ? unwrap(node.namedChildren[0]) : node;
}

// ast.Name only: attribute names and keyword-argument names are identifiers to tree-sitter but not variables.
function variables(node: Node): string[] {
  return node
    .descendantsOfType("identifier")
    .filter((id) => !(id.parent?.type === "attribute" && id.parent.childForFieldName("attribute")?.id === id.id))
    .filter((id) => !(id.parent?.type === "keyword_argument" && id.parent.childForFieldName("name")?.id === id.id))
    .map((id) => id.text);
}

const TRIVIA = new Set(["comment", "line_continuation"]);
const CONTROL: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };

// The value goes into a TSV cell: a raw newline or tab would start a row or column that check_draft.py reads as real.
function oneLine(node: Node): string {
  if (node.type === "string")
    return node.text.replace(/[\t\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/g, (c) => CONTROL[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (!node.childCount) return node.text;
  let out = "";
  let end = node.startIndex;
  for (const child of node.children) {
    if (TRIVIA.has(child.type)) continue;
    out += (child.startIndex > end && out ? " " : "") + oneLine(child);
    end = child.endIndex;
  }
  return out;
}

function tupleText(node: Node): string {
  const items = node.namedChildren.filter((child) => !TRIVIA.has(child.type)).map(oneLine);
  return items.length === 1 ? `(${items[0]},)` : `(${items.join(", ")})`;
}

function addedRows(wt: string, base: string, head: string, path: string): Set<number> {
  const rows = new Set<number>();
  for (const m of git(wt, "diff", "-U0", base, head, "--", path).matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    for (let i = start; i < start + Number(m[2] ?? 1); i++) rows.add(i);
  }
  return rows;
}

export async function scanExpected(wt: string, base: string, head: string): Promise<string[]> {
  const files = changedNames(wt, "d", base, head).filter((p) => p.startsWith("tests/") && p.endsWith(".py"));
  const out: string[] = [];
  for (const path of files) {
    const touched = addedRows(wt, base, head, path);
    const tree = await parsePython(git(wt, "show", `${head}:${path}`));
    if (tree.rootNode.hasError) throw new Error(`scan_expected: cannot parse ${path} at ${head}`);
    for (const top of tree.rootNode.namedChildren) {
      const fn = top.type === "decorated_definition" ? top.childForFieldName("definition")! : top;
      // Async tests are not listed: the Python original walked ast.FunctionDef only.
      if (fn.type !== "function_definition" || fn.children[0].type === "async") continue;
      const name = fn.childForFieldName("name")!.text;
      if (!name.startsWith("test_")) continue;
      const end = lastCodeRow(fn);
      if (![...touched].some((n) => n >= row(fn) && n <= end)) continue;

      const fromCall = new Map<string, number>();
      for (const assign of fn.descendantsOfType("assignment")) {
        const left = assign.childForFieldName("left");
        const right = assign.childForFieldName("right");
        // Chained `a = b = f()` and annotated `a: int = f()` are not a single-target ast.Assign.
        if (!right || right.type === "assignment" || assign.parent?.type === "assignment" || assign.childForFieldName("type")) continue;
        if (left?.type !== "identifier" || !left.text.toLowerCase().includes("expect")) continue;
        if (right.type === "call" || right.descendantsOfType("call").length) fromCall.set(left.text, row(assign));
      }

      const calls = new Set<string>();
      const literals: string[] = [];
      for (const assertion of fn.descendantsOfType("assert_statement")) {
        const test = unwrap(assertion.namedChildren[0]);
        if (test.type !== "comparison_operator") continue;
        for (const v of variables(test)) if (fromCall.has(v)) calls.add(`${v}@L${fromCall.get(v)}`);
        for (const side of test.namedChildren.slice(1).filter((child) => child.type !== "comment").map(unwrap)) {
          if (side.type === "tuple") literals.push(`${tupleText(side)}@L${row(assertion)}`);
        }
      }
      if (calls.size || literals.length)
        out.push(`${path}:${row(fn)}\t${name}\tfrom-call=${[...calls].sort().join(",") || "-"}\tliteral=${literals.join(";") || "-"}`);
    }
  }
  return out;
}

if (isMain(import.meta)) {
  const [wt, base, head] = process.argv.slice(2);
  const out = await scanExpected(wt, base, head);
  process.stdout.write(`${out.length ? out.join("\n") : "NONE"}\n`);
}
