import assert from "node:assert/strict";
import test from "node:test";

import { docstringLines } from "../../review-pipeline/src/scan/python.ts";

// Parity corpus for scan_triggers.docstring_lines (CPython ast): only statement-position str
// Constants count, so f-strings (JoinedStr) and bytes must never be reported as docstrings. This
// pins the TypeScript port to the behavior of the Python original it replaces.
const CORPUS = `"""Bare string statements of every kind, to pin ast vs tree-sitter docstring parity."""
"""Module doc line 1."""
x = 1
"""Bare string statement line 4."""
def test_a():
    """Func doc line 6."""
    y = "not a doc"
    print("call string")
async def test_b():
    """Async doc line 10."""
    pass
class K:
    """Class doc line 13."""
    def m(self):
        """Method doc line 15."""
        pass
def c():
    f = f"plain fstring assign"
    g = f"{x}"
    h = "a" "b"
    i = b"bytes"
f"bare fstring no interp"
f"bare fstring {x}"
"a" "concat"
b"bare bytes"
("paren string")
x = 1; "after semi"`;

test("docstring lines match CPython ast on statement-position strings", async () => {
  assert.deepEqual(await docstringLines(CORPUS), [1, 2, 4, 6, 10, 13, 15, 24, 26, 27]);
});

test("multi-line and nested docstrings cover every spanned line", async () => {
  const source = `def f():
    """line a
    line b
    line c"""
    x = 1
class C:
    def g(self):
        """nested doc"""
        pass`;
  assert.deepEqual(await docstringLines(source), [2, 3, 4, 8]);
});

test("a file tree-sitter cannot parse yields no docstring lines, like a SyntaxError", async () => {
  assert.deepEqual(await docstringLines("def broken(:\n    pass\n"), []);
});

test("source without statement-position strings yields no docstring lines", async () => {
  assert.deepEqual(await docstringLines("x = 1\nprint('hi')\n"), []);
});

test("empty source yields no docstring lines", async () => {
  assert.deepEqual(await docstringLines(""), []);
});

test("nested parenthesized string statements count as docstrings, matching ast", async () => {
  const source = `x = 1
(("s"))
("t")
(("a" "b"))
`;
  assert.deepEqual(await docstringLines(source), [2, 3, 4]);
});

test("a concatenated string with an f-string part is not a docstring", async () => {
  const source = `x = 1
"a" f"{x}"
`;
  assert.deepEqual(await docstringLines(source), []);
});
test("a statement that is a tuple of strings documents nothing", async () => {
  assert.deepEqual(await docstringLines('"a", b\nc = 1\n"d",\n'), []);
});
