import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { classify, CODES, type Code } from "../../review-pipeline/src/ledger/codes.ts";
import { importEvents, ledgerFile, readAll, record, summarize, type LedgerEntry } from "../../review-pipeline/src/ledger/ledger.ts";

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);

test("classify maps each measured error text to its code", () => {
  const cases: [string, number | undefined, Code][] = [
    ["HEAD_MOVED: PR head 1234567890 -> abcdef0123", undefined, "HEAD_MOVED"],
    ["rv_k3s exit 123", 123, "HEAD_MOVED"],
    ["fatal: cannot change to '/x/.worktrees/swag-pr-20104': No such file or directory", 2, "WORKTREE_MISSING"],
    ["no worktree at /x/.worktrees/swag-pr-1", 1, "WORKTREE_MISSING"],
    ['Get "https://api.github.com/repos/o/r/pulls/1": net/http: TLS handshake timeout', undefined, "GH_NETWORK"],
    ["pytest_rc=VOID (no rc line)", 3, "K3S_VOID"],
    ["NO TEST RESULT", undefined, "K3S_VOID"],
    ["lệnh chạy quá 1500s", undefined, "K3S_TIMEOUT"],
    ["rv_k3s exit 124", 124, "K3S_TIMEOUT"],
    ["E   ConnectionError: connection reset by peer", 124, "K3S_TIMEOUT"],
    ["ModuleNotFoundError: No module named 'flask_faster'", undefined, "POD_STALE_DEPS"],
    ["bash: reports/reviews/tools/check_draft.py: Permission denied", 126, "TOOL_NOT_EXECUTABLE"],
    ["bash: reports/reviews/tools/v2/check_draft.py: No such file or directory", 127, "TOOL_NOT_FOUND"],
    ["ls: /Users/me/.pi/agent/review-pipeline/tools/: No such file or directory", 1, "TOOL_NOT_FOUND"],
    ["gate_comments.sh: line 5: $2: unbound variable", 1, "USAGE"],
    ["gate của bước này không chạy, không có log", undefined, "GATE_SKIPPED"],
    ["gate 07 không chạy vì draft chưa có dòng đã post", undefined, "GATE_SKIPPED"],
    ["rv_k3s exit 125", 125, "K3S_UNAVAILABLE"],
    ["ABORT: K3S_SSH trống nên không biết chạy test ở đâu", 2, "K3S_UNAVAILABLE"],
    ["something nobody has seen before", 1, "UNCLASSIFIED"],
  ];
  for (const [message, exit, want] of cases) assert.equal(classify(message, exit), want, message);
  assert.equal(CODES.HEAD_MOVED, "moved");
  assert.equal(CODES.GATE_FAIL, "content");
  assert.equal(CODES.UNCLASSIFIED, "infra");
});

test("ledgerFile follows REVIEW_PIPELINE_HOME, then PI_CODING_AGENT_DIR", () => {
  assert.equal(ledgerFile({ REVIEW_PIPELINE_HOME: "/h" }), "/h/errors.jsonl");
  assert.equal(ledgerFile({ PI_CODING_AGENT_DIR: "/a" }), "/a/review-pipeline/errors.jsonl");
  assert.match(ledgerFile({}), /\.pi\/agent\/review-pipeline\/errors\.jsonl$/);
});

test("record appends one JSON line with ts, code and class and fills code from the message", () => {
  const home = tmp("rv-home-");
  const before = Math.floor(Date.now() / 1000);
  const entry = record({ message: "pytest_rc=VOID (no rc line)", pr: 7, step: "05", component: "tests" }, { REVIEW_PIPELINE_HOME: home });
  assert.equal(entry?.code, "K3S_VOID");
  assert.equal(entry?.class, "infra");
  const rows = lines(join(home, "errors.jsonl")).map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code, "K3S_VOID");
  assert.equal(rows[0].class, "infra");
  assert.equal(rows[0].pr, 7);
  assert.ok(rows[0].ts >= before && rows[0].ts <= before + 5);
  assert.equal(record({ message: "x", code: "GATE_FAIL" }, { REVIEW_PIPELINE_HOME: home })?.class, "content");
});

test("record returns undefined and does not throw when the directory is not writable", () => {
  const file = join(tmp("rv-file-"), "plain");
  writeFileSync(file, "x");
  assert.equal(record({ message: "boom" }, { REVIEW_PIPELINE_HOME: join(file, "sub") }), undefined);
});

test("record keeps one valid line for a message with newlines, quotes and 10000 characters", () => {
  const home = tmp("rv-home-");
  const message = `line one\nline "two"\t'three'\r\n${"é".repeat(10000)}`;
  record({ message }, { REVIEW_PIPELINE_HOME: home });
  const written = lines(join(home, "errors.jsonl"));
  assert.equal(written.length, 1);
  const parsed = JSON.parse(written[0]);
  assert.equal(parsed.message.length, 2000);
  assert.ok(parsed.message.startsWith('line one\nline "two"'));
});

test("record also appends to the per-PR copy when RV and pr are set", () => {
  const home = tmp("rv-home-");
  const rv = tmp("rv-checkout-");
  record({ message: "ABORT: x", pr: 20152 }, { REVIEW_PIPELINE_HOME: home, RV: rv });
  record({ message: "ABORT: no pr" }, { REVIEW_PIPELINE_HOME: home, RV: rv });
  const copy = join(rv, "reports", "reviews", "evidence", "20152", "gates", "errors.jsonl");
  assert.equal(lines(copy).length, 1);
  assert.equal(JSON.parse(lines(copy)[0]).code, "GATE_ABORT");
  assert.equal(lines(join(home, "errors.jsonl")).length, 2);
});

test("two concurrent writers preserve every line even after a torn tail", async () => {
  const home = tmp("rv-home-");
  writeFileSync(join(home, "errors.jsonl"), '{"ts":1,"code":"GATE_AB');
  const module = pathToFileURL(join(dirname(new URL(import.meta.url).pathname), "..", "..", "review-pipeline", "src", "ledger", "ledger.ts")).href;
  const script = `import { record } from ${JSON.stringify(module)}; for (let i = 0; i < 200; i++) record({ message: "w" + process.env.W + "-" + i + " " + "y".repeat(500), pr: Number(process.env.W) }, process.env);`;
  const run = (w: string) =>
    new Promise<number | null>((resolve) => {
      const child = spawn("node", ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { env: { PATH: process.env.PATH, REVIEW_PIPELINE_HOME: home, W: w } });
      child.on("close", resolve);
    });
  assert.deepEqual(await Promise.all([run("1"), run("2")]), [0, 0]);
  const written = lines(join(home, "errors.jsonl"));
  assert.equal(written[0], '{"ts":1,"code":"GATE_AB');
  assert.equal(written.length, 401);
  for (const line of written.slice(1)) JSON.parse(line);
  assert.equal(readAll(join(home, "errors.jsonl")).length, 400);
});

test("readAll skips a torn last line and keeps records appended afterwards", () => {
  const file = join(tmp("rv-home-"), "errors.jsonl");
  record({ message: "ABORT: a" }, { REVIEW_PIPELINE_HOME: dirname(file) });
  appendFileSync(file, '{"ts":1,"code":"GATE_AB');
  assert.equal(readAll(file).length, 1);
  record({ message: "ABORT: after tear" }, { REVIEW_PIPELINE_HOME: dirname(file) });
  assert.deepEqual(readAll(file).map((entry) => entry.message), ["ABORT: a", "ABORT: after tear"]);
  assert.deepEqual(readAll(join(dirname(file), "missing.jsonl")), []);
});

test("record recovers a stale lock after a writer dies", () => {
  const home = tmp("rv-home-");
  const file = join(home, "errors.jsonl");
  writeFileSync(file, '{"ts":1,"code":"GATE_AB');
  mkdirSync(`${file}.lock`);
  const stale = new Date(Date.now() - 10_000);
  utimesSync(`${file}.lock`, stale, stale);
  assert.equal(record({ message: "ABORT: after crash" }, { REVIEW_PIPELINE_HOME: home })?.code, "GATE_ABORT");
  assert.deepEqual(readAll(file).map((row) => row.message), ["ABORT: after crash"]);
});

test("empty message, env values and ledger file are handled", () => {
  assert.equal(classify(""), "UNCLASSIFIED");
  assert.equal(classify("", 125), "K3S_UNAVAILABLE");
  assert.match(ledgerFile({ PI_CODING_AGENT_DIR: "" }), /\.pi\/agent\/review-pipeline\/errors\.jsonl$/);

  const home = tmp("rv-home-");
  const file = join(home, "errors.jsonl");
  writeFileSync(file, "");
  assert.deepEqual(readAll(file), []);
  assert.equal(record({ message: "", pr: 7 }, { REVIEW_PIPELINE_HOME: home, RV: "" })?.code, "UNCLASSIFIED");
  const raw = readFileSync(file, "utf8");
  assert.ok(raw.startsWith("{"), "no blank line before the first entry");
  assert.equal(JSON.parse(raw).message, "");
});

test("empty lists and objects produce no rows and no imports", () => {
  assert.deepEqual(summarize([]), []);
  assert.deepEqual(summarize([{ ts: 1, code: "K3S_VOID", class: "infra", message: "m" }], { classes: [] }), []);

  const dir = tmp("rv-events-");
  const events = join(dir, "events.jsonl");
  const ledger = join(dir, "errors.jsonl");
  for (const text of ["", "{}\n", '{"ts":1,"items":[]}\n', '{"ts":1,"items":[{},{"st":"FAIL","msg":""}]}\n']) {
    writeFileSync(events, text);
    assert.equal(importEvents(events, "swag-server", 9, ledger), 0, JSON.stringify(text));
  }
  assert.equal(existsSync(ledger), false);
});

test("only a run or a setup over its limit is a k3s timeout, a queue or lock wait is not", () => {
  assert.equal(classify("ABORT: đợi quá 1800s, pid 1 vẫn giữ /x/.tests.lock", 2), "GATE_ABORT");
  assert.equal(classify("ABORT: đợi quá 1200s mà node vẫn chưa có chỗ cho pod p", 125), "K3S_UNAVAILABLE");
  assert.equal(classify("ABORT: đợi quá 1800s, pid 1 vẫn giữ /x/.tests.lock"), "GATE_ABORT");
  assert.equal(classify("ABORT: dựng môi trường quá 600s"), "K3S_TIMEOUT");
  assert.equal(classify("ABORT: test chạy quá 1500s (không tính thời gian xếp hàng)"), "K3S_TIMEOUT");
});

test("import skips what the gate already recorded live, one line per event", () => {
  const dir = tmp("rv-live-");
  const events = join(dir, "events.jsonl");
  const ledger = join(dir, "errors.jsonl");
  const now = Math.floor(Date.now() / 1000);
  record({ message: "ABORT: boom", repo: "o/r", pr: 7, step: "00" }, { REVIEW_PIPELINE_HOME: dir });
  const abort = (ts: number) => JSON.stringify({ ts, step: "00", items: [{ st: "ABORT", msg: "boom" }] });
  writeFileSync(events, `${abort(now - 2)}\n${abort(now - 1)}\n${abort(now - 3600)}\n`);
  assert.equal(importEvents(events, "r", 7, ledger), 2, "one of the two close events is the live line");
  assert.equal(importEvents(events, "r", 7, ledger), 0);
  assert.equal(readAll(ledger).length, 3);
});

test("the two messages of gate 00 and gate 07 are classified", () => {
  const missing = "ABORT: worktree /a/.worktrees/swag-pr-7 chưa có. Tạo bằng: git -C /a worktree add";
  assert.equal(classify(missing, 2), "WORKTREE_MISSING");
  assert.equal(classify(`ABORT: pipeline_status.sh dừng với exit 2: ${missing}`), "WORKTREE_MISSING");
  assert.equal(classify('gate 07 không chạy vì draft chưa có dòng "- Trạng thái: **đã post": thêm dòng đó'), "GATE_SKIPPED");
});

test("messages found in the real review history are classified", () => {
  assert.equal(classify("runs.txt:322                 'PR files on head 842dacaa7d, 11:05': có VOID"), "K3S_VOID");
  assert.equal(classify("fatal: cannot change to '/a/slive/swag-pr-19952': No such file or directory"), "WORKTREE_MISSING");
});

test("a tool that cannot execute is not reported as a void run", () => {
  assert.equal(classify("pytest_rc=VOID (no rc line, run_pr_tests exit 126)", 3), "TOOL_NOT_EXECUTABLE");
  assert.equal(classify("run_pr_tests.sh", 126), "TOOL_NOT_EXECUTABLE");
});

test("two repos keep their own events and their own PRs", () => {
  const dir = tmp("rv-repos-");
  const events = join(dir, "events.jsonl");
  const ledger = join(dir, "errors.jsonl");
  writeFileSync(events, `${JSON.stringify({ ts: 100, step: "05", items: [{ st: "ABORT", msg: "boom" }] })}\n`);
  assert.equal(importEvents(events, "repo-one", 123, ledger), 1);
  assert.equal(importEvents(events, "repo-two", 123, ledger), 1);
  assert.equal(importEvents(events, "owner/repo-two", 123, ledger), 0, "owner/name and name are the same repo");
  assert.equal(summarize(readAll(ledger))[0].prs, 2);
  assert.equal(summarize(readAll(ledger), { repo: "owner/repo-two" })[0].count, 1);
});

test("a hand-edited ledger line cannot hide or break the report", () => {
  const file = join(tmp("rv-bad-"), "errors.jsonl");
  writeFileSync(file, [
    { ts: 1, code: "toString", class: "infra", message: "a" },
    { ts: 2, code: "constructor", message: "b" },
    { ts: 3, code: "K3S_VOID", message: "c", repo: "o/r" },
    { ts: 4, code: "K3S_VOID", class: "infra" },
    { code: "K3S_VOID", class: "infra", message: "no ts" },
  ].map((line) => JSON.stringify(line)).join("\n"));
  assert.deepEqual(readAll(file).map((e) => [e.code, e.class, e.repo]), [["UNCLASSIFIED", "infra", undefined], ["UNCLASSIFIED", "infra", undefined], ["K3S_VOID", "infra", "r"]]);
});

test("record stores the short repo name and an empty REVIEW_PIPELINE_HOME counts as unset", () => {
  const agent = tmp("rv-agent-");
  const env = { REVIEW_PIPELINE_HOME: "", PI_CODING_AGENT_DIR: agent };
  assert.equal(ledgerFile(env), join(agent, "review-pipeline", "errors.jsonl"));
  assert.equal(record({ message: "m", repo: "swaglive/swag-server" }, env)?.repo, "swag-server");
});

const entry = (over: Partial<LedgerEntry>): LedgerEntry => ({ ts: 1000, code: "K3S_VOID", class: "infra", message: "m", ...over });

test("summarize groups by code, counts distinct PRs, hides content errors by default, and filters by repo and since", () => {
  const all = [
    entry({ ts: 1000, pr: 1, repo: "a", message: "old" }),
    entry({ ts: 2000, pr: 1, repo: "a", message: "newer" }),
    entry({ ts: 3000, pr: 2, repo: "a", message: "newest" }),
    entry({ ts: 2500, pr: 3, repo: "b", code: "HEAD_MOVED", class: "moved" }),
    entry({ ts: 2600, pr: 3, repo: "a", code: "GATE_FAIL", class: "content" }),
    entry({ ts: 2700, repo: "a", code: "GATE_ABORT", class: "infra" }),
  ];
  const rows = summarize(all);
  assert.deepEqual(rows.map((row) => [row.code, row.count, row.prs]), [["K3S_VOID", 3, 2], ["HEAD_MOVED", 1, 1], ["GATE_ABORT", 1, 0]]);
  assert.equal(rows[0].last, 3000);
  assert.equal(rows[0].example, "newest");
  assert.deepEqual(summarize(all, { repo: "a" }).map((row) => row.code), ["K3S_VOID", "GATE_ABORT"]);
  assert.deepEqual(summarize(all, { sinceTs: 2800 }).map((row) => [row.code, row.count]), [["K3S_VOID", 1]]);
  assert.ok(summarize(all, { classes: ["infra", "moved", "content"] }).some((row) => row.code === "GATE_FAIL"));
});

test("importEvents turns ABORT and infra FAIL items of events.jsonl into entries and is idempotent", () => {
  const dir = tmp("rv-events-");
  const events = join(dir, "events.jsonl");
  const ledger = join(dir, "errors.jsonl");
  const done = (ts: number, step: string, items: { st: string; msg: string }[]) => JSON.stringify({ ts, step, state: "done", msg: "", verdict: "fail", items });
  writeFileSync(
    events,
    [
      JSON.stringify({ ts: 1.5, step: "-", state: "begin", msg: "review #9 bắt đầu" }),
      done(100.25, "00", [
        { st: "ABORT", msg: "pipeline_status.sh dừng với exit 2: fatal: cannot change to '/x/.worktrees/swag-pr-9': No such file or directory" },
        { st: "PASS", msg: "state=open" },
      ]),
      done(200.5, "07", [
        { st: "FAIL", msg: "gate của bước này không chạy, không có log" },
        { st: "FAIL", msg: "bảng chưa hợp lệ" },
      ]),
      '{"ts": 300, "step": "01", "sta',
    ].join("\n"),
  );
  assert.equal(importEvents(events, "swag-server", 9, ledger), 2);
  const rows = readAll(ledger);
  assert.deepEqual(rows.map((row) => [row.code, row.repo, row.pr, row.step, row.ts]), [
    ["WORKTREE_MISSING", "swag-server", 9, "00", 100],
    ["GATE_SKIPPED", "swag-server", 9, "07", 200],
  ]);
  assert.equal(importEvents(events, "swag-server", 9, ledger), 0);
  assert.equal(readAll(ledger).length, 2);
  assert.equal(importEvents(join(dir, "none.jsonl"), "swag-server", 9, ledger), 0);
  assert.equal(existsSync(ledger), true);
});
