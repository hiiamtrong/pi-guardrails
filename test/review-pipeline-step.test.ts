import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main, widgetLines } from "../review-pipeline/src/pipeline_step.ts";
import { NAME, type Item } from "../review-pipeline/src/pipeline_ui.ts";
import { Stop } from "../review-pipeline/src/gates/shell.ts";

const PR = "7";
const DEAD_PID = 2147483646;

const item = (st: Item["st"]): Item => ({ st, name: "", msg: "", detail: [] });

// main() reads RV and RULES from the environment, so every test points them at its own checkout.
function checkout(t: TestContext) {
  const rv = mkdtempSync(join(tmpdir(), "step-rv-"));
  const tools = join(rv, "tools");
  mkdirSync(tools);
  const saved = { RV: process.env.RV, GATES: process.env.GATES };
  process.env.RV = rv;
  delete process.env.GATES;
  t.after(() => {
    process.env.RV = saved.RV;
    if (saved.GATES === undefined) delete process.env.GATES;
    else process.env.GATES = saved.GATES;
    rmSync(rv, { recursive: true, force: true });
  });
  return { rv, tools, work: join(rv, "reports", "reviews", "evidence", PR, "gates") };
}

function script(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

// Runs main() with console.log captured, so the JSON a command prints can be read back.
async function run(t: TestContext, argv: string[]) {
  const out = t.mock.method(console, "log", () => {});
  const code = await main(argv);
  return { code, out: out.mock.calls.map((c) => c.arguments.join(" ")) };
}

test("a running step carries a since mark, a finished one its duration, and a step that never started shows nothing", () => {
  const lines = widgetLines(PR, [
    { ts: 900, step: "-", state: "begin", msg: "" },
    { ts: 940, step: "01", state: "start", msg: "" },
    { ts: 900, step: "00", state: "start", msg: "" },
    { ts: 912, step: "00", state: "done", msg: "", verdict: "pass", items: [] },
  ], 1000);
  assert.match(lines[0]!, /\{\{since:/);
  assert.ok(lines.includes(`▶ 01 ${NAME["01"]} ({{since:940}})`));
  assert.ok(lines.includes(`✔ 00 ${NAME["00"]} (12s)`));
  assert.ok(lines.includes(`· 02 ${NAME["02"]}`));
});

test("a step longer than a minute is written in minutes and seconds", () => {
  const lines = widgetLines(PR, [
    { ts: 100, step: "03", state: "start", msg: "" },
    { ts: 225, step: "03", state: "done", msg: "", verdict: "pass", items: [] },
  ], 1000);
  assert.ok(lines.includes(`✔ 03 ${NAME["03"]} (2m05s)`));
});

test("a red step names how many of its gates failed", () => {
  const lines = widgetLines(PR, [
    { ts: 900, step: "03", state: "start", msg: "" },
    { ts: 960, step: "03", state: "done", msg: "", verdict: "fail", items: [item("FAIL"), item("ABORT"), item("PASS")] },
  ], 1000);
  assert.ok(lines.includes(`✘ 03 ${NAME["03"]} (1m00s) (2 gate đỏ)`));
});

test("begin starts one UI server, a second begin resumes on that same server, and stop takes it down", async (t) => {
  const { tools, work } = checkout(t);
  const first = await run(t, [tools, "begin", PR, "--no-open"]);
  const started = JSON.parse(first.out[0]!);
  assert.equal(started.resumed, false);
  assert.equal(started.next, "00");
  const pid = Number(readFileSync(join(work, "ui.pid"), "utf8"));
  assert.ok(pid > 0);

  const second = await run(t, [tools, "begin", PR, "--no-open"]);
  const resumed = JSON.parse(second.out.at(-1)!);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.url, started.url);
  assert.equal(Number(readFileSync(join(work, "ui.pid"), "utf8")), pid);

  const stopped = await run(t, [tools, "stop", PR]);
  assert.equal(stopped.out[0], "ok");
  assert.equal(existsSync(join(work, "ui.pid")), false);
});

test("a lock whose holder is gone is taken over instead of blocking begin", async (t) => {
  const { tools, work } = checkout(t);
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "begin.lock"), String(DEAD_PID));
  const { code, out } = await run(t, [tools, "begin", PR, "--no-open"]);
  assert.equal(code, 0);
  assert.equal(JSON.parse(out[0]!).resumed, false);
  assert.equal(existsSync(join(work, "begin.lock")), false, "the lock is released once begin returns");
  await run(t, [tools, "stop", PR]);
});

test("a gate runner that prints no rows fails the step with exit 10 and records the verdict", async (t) => {
  const { tools, work } = checkout(t);
  script(join(tools, "check_head.sh"), "exit 0");
  script(join(tools, "pipeline_status.sh"), "exit 0");
  const { code, out } = await run(t, [tools, "done", PR, "03"]);
  assert.equal(code, 10);
  assert.ok(out.at(-1)!.includes(`VERDICT bước 03 ${NAME["03"]}: fail`));
  const events = readFileSync(join(work, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events.at(-1).verdict, "fail");
});

test("a step number that does not exist is refused before anything is written", async (t) => {
  const { tools, work } = checkout(t);
  await assert.rejects(run(t, [tools, "note", PR, "99", "--msg", "x"]), (e: unknown) => e instanceof Stop && e.code === 1 && /bước '99' không có/.test(e.message));
  assert.equal(existsSync(join(work, "events.jsonl")), false);
});

test("the begin-only flags are refused on the other commands with exit 2", async (t) => {
  const { tools } = checkout(t);
  await assert.rejects(run(t, [tools, "start", PR, "03", "--takeover"]), (e: unknown) => e instanceof Stop && e.code === 2);
});

test("an owner that is not a number is refused with exit 2", async (t) => {
  const { tools } = checkout(t);
  await assert.rejects(run(t, [tools, "begin", PR, "--owner", "pi"]), (e: unknown) => e instanceof Stop && e.code === 2);
});
