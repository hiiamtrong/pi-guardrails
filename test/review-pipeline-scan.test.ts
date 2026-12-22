import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { scanExpected } from "../review-pipeline/src/scan/scan_expected.ts";
import { formatRows, scanTriggers } from "../review-pipeline/src/scan/scan_triggers.ts";
import { DEFAULTS, loadTriggers, pyRegex } from "../review-pipeline/src/scan/triggers_config.ts";

function repo(t: TestContext, base: Record<string, string>, head: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rv-scan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  git("init", "-q");
  for (const files of [base, head]) {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    git("add", "-A");
    git("commit", "-qm", "x", "--allow-empty");
  }
  return root;
}

const scan = (wt: string) => scanExpected(wt, "HEAD~1", "HEAD");

test("an expected value built from a call and a literal tuple are listed per test", async (t) => {
  const wt = repo(t, {}, {
    "tests/test_a.py": "def test_count(db):\n    expected = rebuild(db)\n    assert count(db) == expected\n    assert totals(db) == (1, 3)\n",
  });
  assert.deepEqual(await scan(wt), ["tests/test_a.py:1\ttest_count\tfrom-call=expected@L2\tliteral=(1, 3)@L4"]);
});

test("a tuple written over several lines stays on one TSV row", async (t) => {
  const wt = repo(t, {}, {
    "tests/test_a.py": 'def test_log(caplog):\n    assert caplog.tuples == (\n        "a\\n"\n\t"b",  # first\n        {\n            "k": 1,\n        },\n    )\n',
  });
  const [row, ...rest] = await scan(wt);
  assert.deepEqual(rest, []);
  assert.doesNotMatch(row, /[\n\r]/);
  assert.equal(row.split("\t").length, 4);
  assert.match(row, /literal=\("a\\n" "b", \{ "k": 1, \}\)@L2$/);
});

test("only touched top-level sync tests are listed, decorated ones included", async (t) => {
  const old = "def test_old():\n    assert f() == (0,)\n";
  const wt = repo(
    t,
    { "tests/test_a.py": old },
    {
      "tests/test_a.py": `${old}
@mark
def test_new():
    assert f() == (1,)

async def test_async():
    assert f() == (2,)

class TestK:
    def test_method(self):
        assert f() == (3,)

def helper():
    assert f() == (4,)
`,
      "app/test_outside.py": "def test_x():\n    assert f() == (5,)\n",
    },
  );
  assert.deepEqual(await scan(wt), ["tests/test_a.py:5\ttest_new\tfrom-call=-\tliteral=(1,)@L6"]);
});

test("chained and annotated assignments are not expected values, and an unparsable test file stops the run", async (t) => {
  const wt = repo(t, {}, { "tests/test_a.py": "def test_x():\n    expected = other = f()\n    expected_b: int = f()\n    assert g() == expected == expected_b\n" });
  assert.deepEqual(await scan(wt), []);
  const broken = repo(t, {}, { "tests/test_b.py": "def test_x(:\n    pass\n" });
  await assert.rejects(scan(broken), /cannot parse tests\/test_b\.py/);
});

test("Python syntax keeps its meaning after translation to a JavaScript regex", () => {
  assert.ok(pyRegex(String.raw`\bdelete\b`).test("x delete("));
  assert.ok(!pyRegex(String.raw`\bdelete`).test("xóadelete("), "\\b is Unicode aware");
  assert.ok(pyRegex(String.raw`^\w+\Z`).test("đuôi"));
  assert.ok(!pyRegex(String.raw`^\w+\Z`).test("py\n"));
  assert.ok(pyRegex("^py$").test("py\n"), "$ also matches before a final newline");
  assert.ok(pyRegex("(?i)(?P<q>['\"])Flag(?P=q)").test("'flag'"));
  assert.ok(pyRegex("(?x) a \\s b  # trailing comment\n | c[# ]d").test("c#d"));
});

test("a construct JavaScript cannot reproduce stops the run instead of changing what a trigger matches", () => {
  for (const pattern of ["a*+", "(?>ab)", "(?i:a)", "(?R)", "(?a)x", String.raw`\N{DASH}`])
    assert.throws(() => pyRegex(pattern), /supported|unsupported/, pattern);
  assert.throws(() => loadTriggers('{"flag":"a++"}'), /ABORT: pipeline.json "triggers.flag" is not a valid Python regex/);
  assert.throws(() => loadTriggers('{"falg":"a"}'), /unknown keys \["falg"\]/);
  assert.throws(() => loadTriggers("[]"), /not a JSON object/);
});

test("an open repetition JavaScript would read as literal text still repeats", () => {
  assert.match("axxb", pyRegex("ax{,}b"));
});

const triggers = async (wt: string) => formatRows(await scanTriggers(wt, "HEAD~1", "HEAD"));
const BEFORE = "def f(q):\n    pass\n";
const AFTER = "def f(q):\n    q.delete()\n";

for (const name of ["xóa.py", "a b.py", 'q"q.py']) {
  test(`a change in a file named ${name} is still reported`, async (t) => {
    const wt = repo(t, { [name]: BEFORE }, { [name]: AFTER });
    assert.match(await triggers(wt), new RegExp(`^DATA_DELETE\\t${name}:2\\t`, "m"));
  });
}

test("neither the PR's .gitattributes nor the reviewer's diff settings can hide a changed line", async (t) => {
  const wt = repo(t, { "a.py": BEFORE }, { "a.py": AFTER, ".gitattributes": "*.py -diff\n" });
  execFileSync("git", ["-C", wt, "config", "diff.noprefix", "true"]);
  assert.match(await triggers(wt), /^DATA_DELETE\ta\.py:2\t/m);
});

test("a bare tuple statement is code, not a docstring", async (t) => {
  const wt = repo(t, { "a.py": "def f():\n    pass\n" }, { "a.py": 'def f():\n    "x", os.environ["payload"] or None\n' });
  assert.match(await triggers(wt), /^VALUE_ORIGIN\ta\.py:2\t/m);
});

test("a deleted CRLF file is matched with the line endings Python's text mode gave", async (t) => {
  const wt = repo(t, { "a.py": "secret_value\r\n" }, {});
  execFileSync("git", ["-C", wt, "rm", "-q", "a.py"]);
  execFileSync("git", ["-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "rm"]);
  process.env.TRIGGERS = JSON.stringify({ sentry: "secret_value\\n" });
  t.after(() => delete process.env.TRIGGERS);
  assert.match(await triggers(wt), /^SENTRY_REVIEW\ta\.py:-1\t/m);
});

test('a repo can still switch the contract trigger off with "contract": null', () => {
  assert.equal(loadTriggers('{"contract": null}').contract, null);
});

test("a soft delete set to an empty value is not a delete, however it is spaced", () => {
  const { delete: rx } = loadTriggers("");
  for (const line of ["is_deleted = False", "deleted_at=None", "is_deleted =   false", "soft_delete_flag = 0"]) assert.ok(!rx.test(line), line);
  for (const line of ["is_deleted = True", "deleted_at = utcnow()", "is_deleted =  Falsey"]) assert.ok(rx.test(line), line);
});

test("the defaults match the ones check_draft.py still reads from Python", () => {
  const script = "import json, sys; sys.path.insert(0, sys.argv[1]); import triggers_config as tc; print(json.dumps(tc.DEFAULTS))";
  const engine = join(import.meta.dirname, "..", "review-pipeline");
  assert.deepEqual(JSON.parse(execFileSync("python3", ["-B", "-c", script, engine], { encoding: "utf8" })), DEFAULTS);
});
