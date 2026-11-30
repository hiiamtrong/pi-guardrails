import assert from "node:assert/strict";
import test from "node:test";
import {
  SOFT_AT,
  SPENT_AT,
  isSpent,
  parseClaudeUsage,
  parseGoUsage,
  reportQuota,
  resetsIn,
  scoreOf,
  utilization,
} from "./quota.ts";

const claudeUsage = (percent: number) => ({
  five_hour: { utilization: percent, resets_at: "2026-11-30T12:40:33.000Z" },
  seven_day: { utilization: 10, resets_at: null },
});
const goUsage = (percent: number) => ({
  usage: {
    rolling: { percent, resetsAt: "2026-11-30T12:40:33.000Z" },
    weekly: { percent, resetsAt: null },
    monthly: { percent, resetsAt: "2026-12-20T04:25:04.000Z" },
  },
});

test("parsers read the two provider shapes and ignore anything else", () => {
  assert.deepEqual(parseClaudeUsage(claudeUsage(42)), [
    { label: "5h", percent: 42, resetsAt: "2026-11-30T12:40:33.000Z" },
    { label: "wk", percent: 10, resetsAt: undefined },
  ]);
  assert.deepEqual(
    parseGoUsage(goUsage(7)).map((window) => [window.label, window.percent]),
    [
      ["5h", 7],
      ["wk", 7],
      ["30d", 7],
    ],
  );
  for (const bad of [null, undefined, {}, { usage: {} }, { usage: { rolling: {} } }, "text"]) {
    assert.deepEqual(parseClaudeUsage(bad), []);
    assert.deepEqual(parseGoUsage(bad), []);
  }
});

test("report prints one line per plan and a human reset time", () => {
  const at = Date.parse("2026-11-30T10:00:00.000Z");
  const report = reportQuota(
    {
      "claude-bridge": { windows: [{ label: "5h", percent: 96, resetsAt: "2026-11-30T12:40:33.000Z" }] },
      anthropic: { windows: [{ label: "5h", percent: 96, resetsAt: "2026-11-30T12:40:33.000Z" }] },
      "opencode-go": { windows: [{ label: "30d", percent: 42 }] },
      other: { windows: [], error: "HTTP 403" },
    },
    at,
  );
  const lines = report.split("\n");
  assert.equal(lines.length, 2, report);
  assert.match(lines[0], /^Claude: 5h 96% \(in 2h 41m\)$/);
  assert.match(lines[1], /^OpenCode Go: 30d 42%$/);
});

test("a reset time reads as minutes, hours, days or now", () => {
  const at = Date.parse("2026-11-30T10:00:00.000Z");
  assert.equal(resetsIn(undefined), "");
  assert.equal(resetsIn("not a date", at), "");
  assert.equal(resetsIn("2026-11-30T09:00:00.000Z", at), " (now)");
  assert.equal(resetsIn("2026-11-30T10:25:00.000Z", at), " (in 25m)");
  assert.equal(resetsIn("2026-11-30T12:00:00.000Z", at), " (in 2h)");
  assert.equal(resetsIn("2026-11-30T12:40:33.000Z", at), " (in 2h 41m)");
  assert.equal(resetsIn("2026-12-20T04:25:04.000Z", at), " (in 19d 18h)");
});

const usageAt = (percent: number) => ({ windows: [{ label: "5h", percent }] });

test("the spent line is inclusive: 95 is spent, one step below is not", () => {
  assert.equal(SPENT_AT, 95);
  assert.equal(isSpent(usageAt(94.99)), false);
  assert.equal(isSpent(usageAt(95)), true);
  assert.equal(isSpent(usageAt(95.01)), true);
  // An overage window can report above 100, which must count as spent too.
  assert.equal(isSpent(usageAt(120)), true);
  assert.equal(scoreOf(usageAt(94.99)), 94.99);
  assert.equal(scoreOf(usageAt(95)), 95);
});

test("the highest window decides, so one window at the line spends the plan", () => {
  assert.equal(utilization({ windows: [{ label: "5h", percent: 4 }, { label: "wk", percent: 95 }] }), 95);
  assert.equal(isSpent({ windows: [{ label: "5h", percent: 4 }, { label: "wk", percent: 95 }] }), true);
  assert.equal(isSpent({ windows: [{ label: "5h", percent: 94 }, { label: "wk", percent: 94 }] }), false);
});

test("the soft line is exclusive, so 85 already looks like a plan at its cap", () => {
  assert.equal(SOFT_AT, 85);
  assert.equal(scoreOf(usageAt(85)), SOFT_AT);
  assert.ok(!(scoreOf(usageAt(85)) < SOFT_AT));
  assert.ok(scoreOf(usageAt(84.99)) < SOFT_AT);
});

test("zero is healthy and a plan with no reading is neutral", () => {
  assert.equal(isSpent(usageAt(0)), false);
  assert.equal(scoreOf(usageAt(0)), 0);
  assert.equal(isSpent({ windows: [], error: "HTTP 403" }), false);
  assert.equal(scoreOf({ windows: [], error: "HTTP 403" }), SOFT_AT);
  assert.equal(isSpent(undefined), false);
  assert.equal(scoreOf(undefined), SOFT_AT);
});

test("a reset time exactly on a unit boundary", () => {
  const at = Date.parse("2026-11-30T10:00:00.000Z");
  assert.equal(resetsIn("2026-11-30T10:00:00.000Z", at), " (now)");
  assert.equal(resetsIn("2026-11-30T10:59:30.000Z", at), " (in 1h)"); // 59.5 minutes rounds to a whole hour
  assert.equal(resetsIn("2026-11-30T11:00:00.000Z", at), " (in 1h)");
  assert.equal(resetsIn("2026-12-01T10:00:00.000Z", at), " (in 1d)");
  assert.equal(resetsIn("2026-12-02T11:00:00.000Z", at), " (in 2d 1h)");
});
