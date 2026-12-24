import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, get } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { Stop } from "../../review-pipeline/src/gates/shell.ts";
import { bannerOf, bind, group, main, model, parse, readEvents, render, statusOf, type Item } from "../../review-pipeline/src/pipeline_ui.ts";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "review-pipeline", "src", "pipeline_ui.ts");

test("five minutes of silence in a running step warns and keeps the last note", () => {
  const now = 10_000;
  const idle = 300;
  const events = [
    { ts: now - idle - 5, step: "-", state: "begin" },
    { ts: now - idle - 4, step: "03", state: "start", msg: "chạy" },
    { ts: now - idle, step: "03", state: "note", msg: "M3 xong" },
  ];
  const { steps, meta } = model(events);
  const [kind, text] = bannerOf(steps, meta, now);
  assert.equal(kind, "wait");
  assert.match(text, /chưa có ghi chú mới/);
  assert.match(text, /M3 xong/);
});

test("recent activity in a running step names the step and the latest note", () => {
  const events = [
    { ts: 0, step: "03", state: "start", msg: "chạy" },
    { ts: 900, step: "03", state: "note", msg: "M3 xong" },
  ];
  const { steps, meta } = model(events);
  const [kind, text] = bannerOf(steps, meta, 960);
  assert.equal(kind, "run");
  assert.match(text, /Đang ở bước 03 verify/);
  assert.match(text, /M3 xong/);
});

test("a step waiting for the human says who and what to do", () => {
  const { steps, meta } = model([
    { ts: 1, step: "05", state: "start", msg: "" },
    { ts: 2, step: "05", state: "done", msg: "", verdict: "manual", items: [] },
  ]);
  assert.match(bannerOf(steps, meta, 3)[1], /OK post/);
});

test("a step reopened and left open is not shown running once a later step moves on", () => {
  const { steps } = model([
    { ts: 1, step: "03", state: "done", msg: "", verdict: "pass", items: [] },
    { ts: 2, step: "03", state: "start", msg: "chạy lại" },
    { ts: 3, step: "07", state: "start", msg: "" },
  ]);
  assert.equal(steps["03"]!.state, "wait", "the abandoned step is no longer running");
  assert.equal(steps["07"]!.state, "running");
});

test("a step left open when the review ends is not shown running", () => {
  const { steps, meta } = model([
    { ts: 1, step: "03", state: "start", msg: "" },
    { ts: 2, step: "-", state: "end", msg: "xong" },
  ]);
  assert.equal(meta.end, 2);
  assert.equal(steps["03"]!.state, "wait", "the review ended, so no step is running");
});

test("three identical failures collapse into one row, two stay separate", () => {
  const fail = (msg: string): Item => ({ st: "FAIL", name: "", msg, detail: [] });
  const three = group([fail("'a.py': x"), fail("'b.py': x"), fail("'c.py': x")]);
  assert.deepEqual(three.map((i) => i.msg), ["3 lần: x"]);
  assert.deepEqual(three[0]!.detail, ["'a.py'", "'b.py'", "'c.py'"]);
  assert.equal(group([fail("'a.py': x"), fail("'b.py': x")]).length, 2);
});

test("a draft line names its item and keeps the detail lines under it", () => {
  const dir = mkdtempSync(join(tmpdir(), "ui-parse-"));
  try {
    const path = join(dir, "05-draft.log");
    // The same columns check_draft.ts prints: status padded to 6, the code padded to 12.
    writeFileSync(path, `DRAFT: ${"FAIL".padEnd(6)} ${"data-x".padEnd(12)} dòng 3\n  chi tiết\n`);
    assert.deepEqual(parse(path), [{ st: "FAIL", name: "data-x", msg: "dòng 3", detail: ["chi tiết"] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a port another server holds on every address is skipped, not taken over", async (t) => {
  // Node sets SO_REUSEADDR on its own listeners, so a bind alone would not see this server.
  const holder = createServer();
  await new Promise<void>((ok) => holder.listen(0, "0.0.0.0", ok));
  t.after(() => holder.close());
  const held = (holder.address() as AddressInfo).port;
  const server = await bind(() => {}, [held, 0]);
  t.after(() => server.close());
  assert.notEqual((server.address() as AddressInfo).port, held);
});

test("when every candidate is taken the review page says so and stops", async (t) => {
  const holder = createServer();
  await new Promise<void>((ok) => holder.listen(0, "0.0.0.0", ok));
  t.after(() => holder.close());
  const held = (holder.address() as AddressInfo).port;
  await assert.rejects(bind(() => {}, [held]), /không còn cổng trống/);
});

test("the page answers only to the host names it serves itself", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "ui-host-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", SRC, "5", "--work", work], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  const url = await new Promise<string>((ok) => child.stdout.once("data", (chunk) => ok(String(chunk).trim())));
  const port = new URL(url).port;
  const status = (host: string) =>
    new Promise<number>((ok, fail) => {
      get({ host: "127.0.0.1", port, path: "/", headers: { Host: host } }, (res) => {
        res.resume();
        ok(res.statusCode ?? 0);
      }).on("error", fail);
    });
  assert.equal(await status(`127.0.0.1:${port}`), 200);
  assert.equal(await status("evil.example"), 403);
});

test("a missing log is a step not reached, an empty one has nothing to report", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "empty.log");
  writeFileSync(path, "");
  assert.equal(parse(join(dir, "missing.log")), null);
  assert.equal(statusOf(null), "wait");
  assert.deepEqual(readEvents(join(dir, "missing.log")), []);
  assert.deepEqual(parse(path), []);
  assert.deepEqual(readEvents(path), []);
  assert.deepEqual(group([]), []);
  assert.match(render("5", [], 0), /Chưa có review nào chạy/);
});

test("a half-written event is skipped and a log line in no known shape is kept as information", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-bad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = join(dir, "events.jsonl");
  writeFileSync(events, '{"ts":1,"step":"00","state":"start"}\n{"ts":2,"ste');
  assert.deepEqual(readEvents(events), [{ ts: 1, step: "00", state: "start" }]);
  const log = join(dir, "00-intake.log");
  writeFileSync(log, "Traceback (most recent call last):\nPASSED: not a status\n");
  assert.deepEqual(parse(log)!.map((i) => [i.st, i.msg]), [["INFO", "Traceback (most recent call last):"], ["INFO", "PASSED: not a status"]]);
});

test("a bad command line is refused with exit 2", async () => {
  const refused = (message: RegExp) => (e: unknown) => e instanceof Stop && e.code === 2 && message.test(e.message);
  await assert.rejects(main([]), refused(/^usage: pipeline_ui\.ts/));
  await assert.rejects(main(["5"]), refused(/^usage:/));
  await assert.rejects(main(["5", "--nope"]), refused(/^pipeline_ui: Unknown option '--nope'/));
});
