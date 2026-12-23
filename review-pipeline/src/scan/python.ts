import { fileURLToPath } from "node:url";
import { Language, Parser, type Node, type Tree } from "web-tree-sitter";

// Vendored from the official tree-sitter-python v0.25.0 release, sha256
// 16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47. The npm
// tree-sitter-wasms grammar (0.1.13) lacks the dylink.0 section the web-tree-sitter
// 0.27 loader requires, so it cannot be loaded from that package.
const WASM = fileURLToPath(new URL("./vendor/tree-sitter-python.wasm", import.meta.url));

let cached: Promise<Parser> | undefined;

function load(): Promise<Parser> {
  cached ??= (async () => {
    await Parser.init();
    const language = await Language.load(WASM);
    const parser = new Parser();
    parser.setLanguage(language);
    return parser;
  })();
  return cached;
}

export async function parsePython(source: string): Promise<Tree> {
  const parser = await load();
  // parse() only yields null when no language is set or a progress callback cancels; this passes none.
  return parser.parse(source)!;
}

// CPython yields a str Constant only for non-f, non-bytes literals (an f-string is a
// JoinedStr), so both prefixes are excluded to match scan_triggers.docstring_lines.
function isStrLiteral(node: Node): boolean {
  if (node.type !== "string") return false;
  const prefix = node.namedChildren[0].text.replace(/["']/g, "");
  return !/[bBfF]/.test(prefix);
}

function innerString(node: Node | null): Node | null {
  let current = node;
  // Re-enter on every paren level so nested parens like (("s")) unwrap fully. namedChildren
  // excludes the anonymous ( ) tokens, so [0] is always the wrapped expression.
  while (current && current.type === "parenthesized_expression") {
    current = current.namedChildren[0];
  }
  return current;
}

// Mirrors scan_triggers.docstring_lines: the 1-based line numbers covered by statement-position
// strings that CPython evaluates to a str Constant. A file tree-sitter cannot parse stands in for
// a Python SyntaxError, for which the original returns an empty set.
export async function docstringLines(source: string): Promise<number[]> {
  const tree = await parsePython(source);
  if (tree.rootNode.hasError) return [];
  const lines = new Set<number>();
  for (const statement of tree.rootNode.descendantsOfType("expression_statement")) {
    // A comma makes the statement a tuple, so its first string documents nothing.
    if (statement.children.some((child) => child.type === ",")) continue;
    const inner = innerString(statement.namedChildren[0]);
    let include = false;
    if (inner?.type === "string") {
      include = isStrLiteral(inner);
    } else if (inner?.type === "concatenated_string") {
      include = inner.namedChildren.length > 0 && inner.namedChildren.every(isStrLiteral);
    }
    if (include) {
      for (let row = statement.startPosition.row + 1; row <= statement.endPosition.row + 1; row++) lines.add(row);
    }
  }
  return [...lines].sort((a, b) => a - b);
}