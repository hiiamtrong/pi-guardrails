import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  SOFT_AT,
  SPENT_AT,
  isSpent,
  parseClaudeUsage,
  parseGoUsage,
  parseOpenAIUsage,
  quotaSnapshot,
  refreshQuota,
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

test("OpenAI usage reads windows, reset timestamps, and incomplete responses", () => {
  assert.deepEqual(parseOpenAIUsage({ rate_limit: {
    primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: 1704069000 },
    secondary_window: { used_percent: 0, limit_window_seconds: 604800, reset_at: null },
  } }), [
    { label: "5h", percent: 42, resetsAt: "2024-01-01T00:30:00.000Z" },
    { label: "7d", percent: 0, resetsAt: undefined },
  ]);
  assert.deepEqual(parseOpenAIUsage({ rate_limit: { primary_window: { used_percent: 7, reset_at: 1e100 } } }), [
    { label: "primary", percent: 7, resetsAt: undefined },
  ]);
  for (const bad of [null, {}, { rate_limit: { primary_window: {} } }]) assert.deepEqual(parseOpenAIUsage(bad), []);
});

function authFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "quota-test-"));
  const old = { PI_QUOTA_AUTH: process.env.PI_QUOTA_AUTH, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  delete process.env.PI_QUOTA_AUTH;
  process.env.PI_CODING_AGENT_DIR = dir;
  return dir;
}

const openAIAuth = (access: string, accountId?: string) => JSON.stringify({ "openai-codex": { access, accountId } });
const openAIResponse = (percent: number) => Response.json({
  rate_limit: { primary_window: { used_percent: percent, limit_window_seconds: 18000 } },
});

test("refresh uses the active Pi profile and honors an explicit quota auth override", async (t) => {
  const dir = authFixture(t);
  const otherDir = join(dir, "other");
  mkdirSync(otherDir);
  writeFileSync(join(dir, "auth.json"), openAIAuth("token-a", "account-a"));
  writeFileSync(join(otherDir, "auth.json"), openAIAuth("token-b", "account-b"));
  const fetch = t.mock.method(globalThis, "fetch", async () => openAIResponse(96));

  const snapshot = await refreshQuota();
  assert.equal(isSpent(snapshot["openai-codex"]), true);
  assert.match(reportQuota(snapshot), /OpenAI: 5h 96%/);
  process.env.PI_CODING_AGENT_DIR = otherDir;
  await refreshQuota();
  process.env.PI_QUOTA_AUTH = join(dir, "auth.json");
  await refreshQuota();
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, init] }) => [url, init?.headers, init?.redirect]),
    ["a", "b", "a"].map((id) => ["https://chatgpt.com/backend-api/wham/usage", {
      Authorization: `Bearer token-${id}`, "ChatGPT-Account-Id": `account-${id}`, Accept: "application/json",
    }, "error"]));
  writeFileSync(process.env.PI_QUOTA_AUTH, openAIAuth("token-a"));
  assert.equal((await refreshQuota())["openai-codex"].error, "no openai-codex account ID");
  assert.equal(fetch.mock.callCount(), 3);
});

test("a rejected header cannot leak a saved credential to the quota report", async (t) => {
  const dir = authFixture(t);
  writeFileSync(join(dir, "auth.json"), openAIAuth("fake-secret\nrejected", "account"));
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    new Headers(init.headers);
    return openAIResponse(0);
  });
  const report = reportQuota(await refreshQuota());
  assert.match(report, /OpenAI: request failed/);
  assert.doesNotMatch(report, /fake-secret/);
});

test("a missing or malformed auth file reports an error without making requests", async (t) => {
  const auth = join(authFixture(t), "auth.json");
  const fetch = t.mock.method(globalThis, "fetch", async () => openAIResponse(0));

  assert.deepEqual((await refreshQuota())["openai-codex"], { windows: [], error: "no auth file" });
  writeFileSync(auth, "{");
  assert.deepEqual((await refreshQuota())["openai-codex"], { windows: [], error: "auth file is not JSON" });
  assert.equal(fetch.mock.callCount(), 0);
});

const requestFailures = [
  ["rejected request", () => Promise.reject(new TypeError("fetch failed")), "request failed"],
  ["HTTP rate limit", () => new Response(null, { status: 429 }), "HTTP 429"],
  ["invalid JSON response", () => new Response("{"), "request failed"],
  ["unrecognized response", () => Response.json({}), "unexpected response"],
] as const;

for (const [failure, respond, error] of requestFailures) {
  test(`${failure} only removes quota for the affected provider`, async (t) => {
    writeFileSync(join(authFixture(t), "auth.json"), JSON.stringify({
      "openai-codex": { access: "test-token", accountId: "test-account" },
      anthropic: { access: "test-claude" },
    }));
    t.mock.method(globalThis, "fetch", async (url: string) =>
      url.startsWith("https://chatgpt.com/") ? respond() : Response.json({ five_hour: { utilization: 42 } }));

    const snapshot = await refreshQuota();
    assert.deepEqual(snapshot["openai-codex"], { windows: [], error });
    assert.equal(utilization(snapshot.anthropic), 42);
  });
}

test("a stalled request aborts at the quota timeout", async (t) => {
  writeFileSync(join(authFixture(t), "auth.json"), openAIAuth("test-token", "test-account"));
  const timeout = AbortSignal.timeout;
  const deadline = t.mock.method(AbortSignal, "timeout", () => timeout(5));
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    await delay(500, undefined, { signal: init.signal ?? undefined });
    return openAIResponse(99);
  });

  const snapshot = await refreshQuota();
  assert.deepEqual(deadline.mock.calls.map((call) => call.arguments), [[2500]]);
  assert.equal(fetch.mock.calls[0]?.arguments[1]?.signal?.reason?.name, "TimeoutError");
  assert.deepEqual(snapshot["openai-codex"], { windows: [], error: "request failed" });
});

for (const [change, account] of [["account", "account-b"], ["token", "account-a"]]) {
  test(`changing the ${change} drops cached quota and discards late results for the old credential`, async (t) => {
    const auth = join(authFixture(t), "auth.json");
    let release!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => { release = resolve; });
    const fetch = t.mock.method(globalThis, "fetch", async () => openAIResponse(96));
    writeFileSync(auth, openAIAuth("token-a", "account-a"));
    await refreshQuota();
    assert.equal(utilization(quotaSnapshot()["openai-codex"]), 96);
    fetch.mock.mockImplementationOnce(() => delayed);
    const oldRefresh = refreshQuota();

    writeFileSync(auth, openAIAuth("token-b", account));
    fetch.mock.mockImplementationOnce(async () => openAIResponse(10));
    assert.equal(quotaSnapshot()["openai-codex"], undefined);
    assert.equal(utilization((await refreshQuota())["openai-codex"]), 10);
    release(openAIResponse(100));
    assert.notEqual(utilization((await oldRefresh)["openai-codex"]), 100);
    assert.equal(utilization(quotaSnapshot()["openai-codex"]), 10);
    assert.equal(fetch.mock.callCount(), 3);
  });
}

test("a manual refresh retries once if the token changes while the request is pending", async (t) => {
  const auth = join(authFixture(t), "auth.json");
  writeFileSync(auth, openAIAuth("old-token", "account"));
  const fetch = t.mock.method(globalThis, "fetch", async () => openAIResponse(10));
  fetch.mock.mockImplementationOnce(async () => {
    writeFileSync(auth, openAIAuth("new-token", "account"));
    return openAIResponse(100);
  });

  const snapshot = await refreshQuota();
  assert.equal(utilization(snapshot["openai-codex"]), 10);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [, init] }) => new Headers(init?.headers).get("Authorization")),
    ["Bearer old-token", "Bearer new-token"]);
});

test("quota refreshes on demand after 60 seconds and shares an in-flight refresh", async (t) => {
  writeFileSync(join(authFixture(t), "auth.json"), openAIAuth("token", "account"));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch", async () => openAIResponse(5));
  await refreshQuota();
  now += 59_999;
  assert.equal(utilization(quotaSnapshot()["openai-codex"]), 5);
  now += 1;
  assert.equal(fetch.mock.callCount(), 1);
  quotaSnapshot();
  assert.equal(fetch.mock.callCount(), 2);
  await refreshQuota();
  assert.equal(fetch.mock.callCount(), 2);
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

test("routing stops counting each quota window at its own reset time", (t) => {
  const resetsAt = "2026-11-30T12:40:33.000Z";
  let now = Date.parse(resetsAt) - 1;
  t.mock.method(Date, "now", () => now);
  const windows = [{ label: "5h", percent: 100, resetsAt }, { label: "wk", percent: 40, resetsAt: "invalid" }];
  assert.equal(isSpent({ windows }), true);
  now++;
  assert.equal(isSpent({ windows }), false);
  assert.equal(scoreOf({ windows }), 40);
  assert.equal(utilization({ windows: [windows[0]] }), undefined);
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
