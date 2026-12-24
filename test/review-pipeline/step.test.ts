import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { main, widgetLines } from "../../review-pipeline/src/pipeline_step.ts";
import { NAME, type Item } from "../../review-pipeline/src/pipeline_ui.ts";
import { Stop } from "../../review-pipeline/src/gates/shell.ts";

const PR = "7";
const DEAD_PID = 2147483646;

const item = (st: Item["st"]): Item => ({ st, name: "", msg: "", detail: [] });

// Runs a promise that waits on timers under mocked time, so a 10 or 30 second wait costs nothing. Capped, so a
// loop that never ends fails the test instead of hanging the file.
async function drive<T>(t: TestContext, start: () => Promise<T>): Promise<T> {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let settled = false;
  const done = start().finally(() => {
    settled = true;
  });
  done.catch(() => {});
  for (let i = 0; !settled; i++) {
    if (i > 2000) throw new Error("still waiting after 200 mocked seconds");
    await new Promise((ok) => setImmediate(ok));
    t.mock.timers.tick(100);
  }
  return done;
}

const refused = (code: number, message: RegExp) => (e: unknown) => e instanceof Stop && e.code === code && message.test(e.message);

// The UI child inherits the environment, which is how a test makes it die or hang.
function preload(t: TestContext, path: string) {
  const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require ${path}`;
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  });
}

// main() reads RV and RULES from the environment, so every test points them at its own checkout.
function checkout(t: TestContext) {
  const rv = mkdtempSync(join(tmpdir(), "step-rv-"));
  const tools = join(rv, "tools");
  mkdirSync(tools);
  symlinkSync(resolve("review-pipeline/rv"), join(tools, "rv"));
  const saved = { RV: process.env.RV, GATES: process.env.GATES, K3S_SSH: process.env.K3S_SSH };
  process.env.RV = rv;
  delete process.env.GATES;
  delete process.env.K3S_SSH;
  const work = join(rv, "reports", "reviews", "evidence", PR, "gates");
  t.after(() => {
    // A test that fails before its own stop must not leave a UI server behind.
    const pid = existsSync(join(work, "ui.pid")) ? Number(readFileSync(join(work, "ui.pid"), "utf8")) : 0;
    if (pid > 0) {
      try {
        process.kill(pid);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    process.env.RV = saved.RV;
    if (saved.GATES === undefined) delete process.env.GATES;
    else process.env.GATES = saved.GATES;
    if (saved.K3S_SSH !== undefined) process.env.K3S_SSH = saved.K3S_SSH;
    rmSync(rv, { recursive: true, force: true });
  });
  return { rv, tools, work };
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

// Empty, missing and repeated input.

test("an empty lock file, which the Python runner left behind, does not block begin", async (t) => {
  const { tools, work } = checkout(t);
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "begin.lock"), "");
  const { code } = await run(t, [tools, "begin", PR, "--no-open"]);
  assert.equal(code, 0);
  assert.equal(existsSync(join(work, "begin.lock")), false);
  await main([tools, "stop", PR]);
});

test("a lock file that holds no number is removed", async (t) => {
  const { tools, work } = checkout(t);
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "begin.lock"), "abc");
  assert.equal((await run(t, [tools, "begin", PR, "--no-open"])).code, 0);
  await run(t, [tools, "stop", PR]);
});

test("empty owner, pid, port and events files read as a fresh review with no owner", async (t) => {
  const { tools, work } = checkout(t);
  mkdirSync(work, { recursive: true });
  for (const name of ["owner", "ui.pid", "ui.port", "events.jsonl"]) writeFileSync(join(work, name), "");
  const { out } = await run(t, [tools, "begin", PR, "--no-open"]);
  assert.equal(JSON.parse(out[0]!).resumed, false);
  assert.equal(readFileSync(join(work, "owner"), "utf8"), "", "no --owner, so the file is left alone");
  await run(t, [tools, "stop", PR]);
});

test("an empty GATES list runs the gate like no list at all", async (t) => {
  const { tools } = checkout(t);
  process.env.GATES = "";
  script(join(tools, "check_head.sh"), "exit 0");
  script(join(tools, "pipeline_status.sh"), "exit 0");
  assert.equal((await run(t, [tools, "done", PR, "03"])).code, 10);
});

test("a step started again drops the notes and verdict of the first run", () => {
  const lines = widgetLines(PR, [
    { ts: 1, step: "03", state: "start", msg: "" },
    { ts: 2, step: "03", state: "done", msg: "", verdict: "fail", items: [item("FAIL")] },
    { ts: 3, step: "03", state: "start", msg: "" },
  ], 10);
  assert.ok(lines.includes(`▶ 03 ${NAME["03"]} ({{since:3}})`));
});

test("a step guide in two rule folders is printed from the first one only", async (t) => {
  const { rv, tools } = checkout(t);
  script(join(tools, "check_head.sh"), "exit 0");
  const roots = ["mine", "engine"].map((name) => {
    mkdirSync(join(rv, name, "steps"), { recursive: true });
    writeFileSync(join(rv, name, "steps", "01-comments.md"), `guide of ${name}`);
    return join(rv, name);
  });
  const saved = process.env.RULES;
  process.env.RULES = roots.join(delimiter);
  t.after(() => {
    if (saved === undefined) delete process.env.RULES;
    else process.env.RULES = saved;
  });
  const { out } = await run(t, [tools, "start", PR, "01"]);
  assert.equal(out[0], "guide of mine");
  assert.ok(!out.join("\n").includes("guide of engine"));
});

test("cancel needs a reason, ends the review and shows that reason instead of a finished one", async (t) => {
  const { tools, work } = checkout(t);
  await assert.rejects(main([tools, "cancel", PR]), refused(2, /cần --msg <lý do>/));
  await assert.rejects(main([tools, "cancel", PR, "--msg", "  "]), refused(2, /cần --msg <lý do>/));
  assert.equal(await main([tools, "cancel", PR, "--msg", "chờ tác giả cập nhật"]), 0);
  const last = JSON.parse(readFileSync(join(work, "events.jsonl"), "utf8").trimEnd().split("\n").at(-1)!);
  assert.equal(last.state, "end");
  assert.equal(last.cancelled, true);
  assert.equal(widgetLines(PR, [last], last.ts)[0], "Review #7: Đã huỷ: chờ tác giả cập nhật");
  assert.match(widgetLines(PR, [last, { ts: last.ts, step: "-", state: "end", msg: "đã post" }], last.ts)[0]!, /Xong: đã post/);
});

test("end and cancel both ask for the PR's test pods to be released, a refused cancel does not", async (t) => {
  const { rv, tools } = checkout(t);
  const calls = join(rv, "k3s-calls");
  script(join(tools, "k3s.sh"), `echo "$@" >> '${calls}'`);
  await assert.rejects(main([tools, "cancel", PR]), refused(2, /cần --msg/));
  await run(t, [tools, "end", PR]);
  await run(t, [tools, "cancel", PR, "--msg", "stop"]);
  assert.equal(readFileSync(calls, "utf8"), `release ${PR}\nrelease ${PR}\n`);
});

test("end is refused while a posted review has no step 07, which is what tells the outside it was posted", async (t) => {
  const { tools, work } = checkout(t);
  mkdirSync(work, { recursive: true });
  const done = (step: string, verdict: string) => ({ step, state: "done", verdict });
  const after = (...events: object[]) => writeFileSync(join(work, "events.jsonl"), events.map((e) => JSON.stringify({ ts: 1, msg: "", ...e }) + "\n").join(""));
  const posted = done("06", "manual");
  const start07 = { step: "07", state: "start" };
  // A post can succeed and step 06 still end red (PR merged) or never end (head moved), so starting 06 is enough to need 07.
  const start06 = { step: "06", state: "start" };
  for (const events of [[posted], [done("06", "pass")], [done("06", "fail")], [start06], [posted, done("07", "fail")], [posted, start07, posted]]) {
    after(...events);
    await assert.rejects(main([tools, "end", PR]), refused(2, /bước 07 chưa chạy/));
  }
  assert.equal(await main([tools, "cancel", PR, "--msg", "không post nữa"]), 0);
  for (const events of [[posted, start07], [posted, done("07", "pass")], [done("05", "manual")]]) {
    after(...events);
    assert.equal((await run(t, [tools, "end", PR])).code, 0);
  }
});

test("a head that moved after the post blocks step 06 but not step 07, so the review can still end", async (t) => {
  const { tools, work } = checkout(t);
  mkdirSync(work, { recursive: true });
  script(join(tools, "check_head.sh"), "exit 5");
  writeFileSync(join(work, "events.jsonl"), JSON.stringify({ ts: 1, step: "06", state: "done", verdict: "manual", msg: "" }) + "\n");
  await assert.rejects(main([tools, "start", PR, "06"]), (e: unknown) => e instanceof Stop && e.code === 5);
  assert.equal((await run(t, [tools, "start", PR, "07"])).code, 0);
  assert.equal((await run(t, [tools, "end", PR])).code, 0);
});

test("stop twice reports that no server is running", async (t) => {
  const { tools } = checkout(t);
  await run(t, [tools, "begin", PR, "--no-open"]);
  await run(t, [tools, "stop", PR]);
  assert.equal((await run(t, [tools, "stop", PR])).out.at(-1), "không có UI đang chạy");
});

// Error paths.

test("without RV the runner says who sets it", async (t) => {
  const { tools } = checkout(t);
  delete process.env.RV;
  await assert.rejects(main([tools, "end", PR]), refused(1, /set RV to the review checkout/));
});

test("an unknown command prints the usage and a missing step names what is needed", async (t) => {
  const { tools } = checkout(t);
  await assert.rejects(main([tools, "bogus", PR]), refused(2, /^usage: rv pipeline_step \{begin,/));
  await assert.rejects(main([tools]), refused(2, /^usage:/));
  await assert.rejects(main([tools, "start", PR]), refused(2, /start: cần pr step/));
  await assert.rejects(main([tools, "begin", PR, "--nope"]), refused(2, /begin: Unknown option '--nope'/));
});

test("a note that starts with a dash is taken as the note, not as a flag", async (t) => {
  const { tools, work } = checkout(t);
  await run(t, [tools, "note", PR, "03", "--msg", "- 3 test xong"]);
  const events = readFileSync(join(work, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events.at(-1).msg, "- 3 test xong");
});

test("a review owned by another live pi is refused until --takeover", async (t) => {
  const { tools, work } = checkout(t);
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "owner"), String(process.pid));
  const argv = [tools, "begin", PR, "--no-open", "--owner", "424242"];
  await assert.rejects(main(argv), refused(3, /đang chạy ở tiến trình pi/));
  assert.equal(existsSync(join(work, "events.jsonl")), false);
  await run(t, [...argv, "--takeover"]);
  assert.equal(readFileSync(join(work, "owner"), "utf8"), "424242");
  await run(t, [tools, "stop", PR]);
});

test("a UI server that dies at start is reported with its log", async (t) => {
  const { tools, rv } = checkout(t);
  preload(t, join(rv, "no-such-preload.cjs"));
  await assert.rejects(main([tools, "begin", PR, "--no-open"]), refused(1, /UI thoát ngay \(mã 1\), xem .*ui\.log/));
});

test("a UI server that never listens is given up after ten seconds", async (t) => {
  const { tools, rv } = checkout(t);
  writeFileSync(join(rv, "hang.cjs"), "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000); process.exit(0);");
  preload(t, join(rv, "hang.cjs"));
  await assert.rejects(drive(t, () => main([tools, "begin", PR, "--no-open"])), refused(1, /UI không lên sau 10 giây/));
});

test("a lock held by a live process is waited for, then reported instead of waiting for ever", async (t) => {
  const { tools, work } = checkout(t);
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "begin.lock"), String(process.pid));
  await assert.rejects(drive(t, () => main([tools, "begin", PR, "--no-open"])), refused(1, /begin\.lock.*30 giây/));
  assert.equal(readFileSync(join(work, "begin.lock"), "utf8"), String(process.pid));
});

test("a stale lock that another process is taking over is left to it", async (t) => {
  const { tools, work } = checkout(t);
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "begin.lock"), String(DEAD_PID));
  writeFileSync(join(work, `begin.lock.takeover-${DEAD_PID}`), "1");
  await assert.rejects(drive(t, () => main([tools, "begin", PR, "--no-open"])), refused(1, /30 giây/));
  assert.equal(existsSync(join(work, "begin.lock")), true);
});
