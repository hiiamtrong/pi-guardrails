import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type AssistantMessage,
  type AssistantMessageEvent,
  fauxAssistantMessage,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { parseConfig } from "../config.ts";
import { type Cooldowns, fileCooldowns } from "../cooldowns.ts";
import { restFor } from "../policy.ts";
import { type AccountQuota, parseUsage, Quotas, reportQuota } from "../quota.ts";
import { Router, type RouterHost } from "../router.ts";
import { runningModel } from "../running-model.ts";
import { parseTier } from "../tier-question.ts";
import { upgradeRef } from "../upgrade.ts";

const config = parseConfig(
  JSON.stringify({
    plans: { b: "month" },
    router: {
      tiers: { light: ["a/small", "b/small"], standard: ["a/mid", "b/mid"], heavy: ["a/big", "b/big"] },
      vision: ["b/eyes"],
    },
  }),
);
type Step = "ok" | "cut" | "mid-error" | { error: string } | { throws: string };

function setup(options: { tier?: Record<string, number> | "none" | undefined; steps?: Record<string, Step[]>; missing?: string[] } = {}) {
  const calls: string[] = [];
  const questions: unknown[] = [];
  let now = 1_000_000;
  const rests = new Map<string, number>();
  const cooldowns: Cooldowns = { until: (key) => rests.get(key) ?? 0, rest: (key, end) => void rests.set(key, end) };
  const notices: string[] = [];
  const quota = new Map<string, AccountQuota>();
  const use = (account: string, percent: number) => quota.set(account, { type: "anthropic", windows: [{ label: "5h", percent }] });
  const world: { tier: Record<string, number> | "none" | undefined } = { tier: "tier" in options ? options.tier : { standard: 1 } };
  const upstreams: RouterHost = {
    quota: () => quota,
    refreshQuota: async () => quota,
    offered: async (names) => new Map(names.map((name) => [name, ["small", "mid", "big", "eyes", "claude-9"]])),
    notify: async (_session, text) => void notices.push(text),
    find: async (ref) => {
      if (options.missing?.includes(ref)) return undefined;
      const [account = "", id = ""] = ref.split("/");
      const input = id === "small" ? ["text"] : ["text", "image"];
      return {
        account,
        model: { id, provider: account, api: "faux", input, contextWindow: 1000 } as never,
        stream: async () => {
          calls.push(ref);
          const step = options.steps?.[ref]?.shift() ?? "ok";
          if (typeof step === "object" && "throws" in step) throw new Error(step.throws);
          return events(ref, step);
        },
      };
    },
    classify: async (_refs, question) => {
      questions.push(question);
      if (world.tier === "none") return { failed: [] };
      return world.tier ? { tiers: world.tier } : { failed: ["x/jev: 402"] };
    },
  };
  const router = new Router(upstreams, cooldowns, () => now);
  const ask = async (messages: unknown[], extra: SimpleStreamOptions = {}, id = "router", settings = config) => {
    const got: AssistantMessageEvent[] = [];
    const context = { messages } as unknown as TranscriptContext;
    for await (const event of router.stream(settings, id, context, { sessionId: "s", ...extra })) got.push(event);
    return got.at(-1)!;
  };
  return { router, use, notices, ask, calls, questions, rests, world, advance: (ms: number) => { now += ms; } };
}
async function* events(ref: string, step: "ok" | "cut" | "mid-error" | { error: string }): AsyncGenerator<AssistantMessageEvent> {
  const empty = { ...fauxAssistantMessage(""), content: [] } as AssistantMessage;
  yield { type: "start", partial: empty };
  const message = fauxAssistantMessage(ref);
  if (step === "cut") return yield { type: "done", reason: "length", message };
  if (step === "ok" || step === "mid-error") yield { type: "text_delta", contentIndex: 0, delta: ref, partial: message };
  if (step === "ok") return yield { type: "done", reason: "stop", message };
  const errorMessage = step === "mid-error" ? "429 rate limit" : step.error;
  yield { type: "error", reason: "error", error: { ...message, stopReason: "error", errorMessage } };
}
const user = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp });
const image = (timestamp: number) => ({ role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }], timestamp });
const tool = { role: "toolResult", content: [], timestamp: 9 };

test("each tier goes to its first model", async () => {
  for (const [tier, ref] of [["light", "a/small"], ["standard", "a/mid"], ["heavy", "a/big"]] as const) {
    const { ask, calls } = setup({ tier: { [tier]: 1 } });
    assert.equal((await ask([user("hi", 1)])).type, "done");
    assert.deepEqual(calls, [ref]);
  }
});

test("without a classifier a turn is standard; the sender line is not sent to it", async () => {
  const { ask, calls, questions } = setup({ tier: undefined });
  await ask([user('<sender kind="person" name="T"/>fix it', 1)]);
  assert.deepEqual(calls, ["a/mid"]);
  assert.equal((questions[0] as { prompt: string }).prompt, "fix it");
});

test("tool follow-ups keep the model and are not classified again", async () => {
  const { ask, calls, questions, world } = setup();
  await ask([user("a", 1)]);
  world.tier = { heavy: 1 };
  await ask([user("a", 1), tool]);
  assert.deepEqual(calls, ["a/mid", "a/mid"]);
  assert.equal(questions.length, 1);
});

test("a lower tier needs 0.8", async () => {
  const { ask, calls, world } = setup({ tier: { heavy: 1 } });
  await ask([user("a", 1)]);
  world.tier = { light: 0.7, heavy: 0.3 };
  await ask([user("b", 2)]);
  world.tier = { light: 0.9 };
  await ask([user("c", 3)]);
  assert.deepEqual(calls, ["a/big", "a/big", "a/small"]);
});

test("a spent plan moves the same turn to another provider and rests every model of the plan", async () => {
  const { ask, calls, rests, advance } = setup({ steps: { "a/mid": [{ error: "usage limit reached" }] } });
  assert.equal((await ask([user("a", 1)])).type, "done");
  assert.deepEqual(calls, ["a/mid", "b/mid"]);
  assert.ok(rests.has("a"));
  await ask([user("b", 2)]);
  assert.equal(calls.at(-1), "b/mid");
  advance(31 * 60_000);
  await ask([user("c", 3)], { sessionId: "other" });
  assert.equal(calls.at(-1), "a/mid");
});

test("an overload rests one model, so its plan still serves", async () => {
  const { ask, calls, rests } = setup({ steps: { "a/mid": [{ error: "overloaded" }] } });
  await ask([user("a", 1)]);
  assert.deepEqual(calls, ["a/mid", "b/mid"]);
  assert.deepEqual([...rests.keys()], ["a/mid"]);
});

test("the first dropped connection is Pi's to retry, the second moves on", async () => {
  const drop = { error: "fetch failed" };
  const { ask, calls } = setup({ steps: { "a/mid": [drop, drop] } });
  assert.equal((await ask([user("a", 1)])).type, "error");
  assert.equal((await ask([user("a", 1)])).type, "done");
  assert.deepEqual(calls, ["a/mid", "a/mid", "b/mid"]);
});

test("other errors, overflow included, are reported as they are", async () => {
  for (const error of ["invalid request", "prompt is too long: 250000 tokens > 200000 maximum"]) {
    const { ask, calls, rests } = setup({ steps: { "a/mid": [{ error }] } });
    const last = await ask([user("a", 1)]);
    assert.equal(last.type === "error" && last.error.errorMessage, error);
    assert.equal(calls.length, 1);
    assert.equal(rests.size, 0);
  }
});

test("an error after the answer began is reported, never answered twice", async () => {
  const { ask, calls } = setup({ steps: { "a/mid": ["mid-error"] } });
  assert.equal((await ask([user("a", 1)])).type, "error");
  assert.deepEqual(calls, ["a/mid"]);
  await ask([user("a", 1)]);
  assert.equal(calls.at(-1), "b/mid");
});

test("a sign-in that refuses is passed over; with none left its error is thrown", async () => {
  const { ask, calls } = setup({ steps: { "a/mid": [{ throws: "sign in again" }] } });
  await ask([user("a", 1)]);
  assert.deepEqual(calls, ["a/mid", "b/mid"]);
  const all = Object.fromEntries(["a/small", "b/small", "a/mid", "b/mid", "a/big", "b/big"].map((r) => [r, [{ throws: "no" }]]));
  await assert.rejects(setup({ steps: all }).ask([user("a", 1)]), /no/);
});

test("when everything rests, the soonest back still runs", async () => {
  const { ask, calls, rests } = setup();
  rests.set("a", 9_000_000);
  rests.set("b", 5_000_000);
  await ask([user("a", 1)]);
  assert.match(calls[0]!, /^b\//);
});

test("an image goes to vision; a text-only model never gets it", async () => {
  const first = setup({ tier: { light: 1 } });
  await first.ask([image(1)]);
  assert.deepEqual(first.calls, ["b/eyes"]);
  const second = setup({ tier: { light: 1 }, missing: ["b/eyes"] });
  await second.ask([image(1)]);
  assert.deepEqual(second.calls, ["a/big"]);
});

test("compaction runs light and leaves the conversation's tier alone", async () => {
  const { ask, calls, questions } = setup({ tier: { heavy: 1 } });
  await ask([user("a", 1)]);
  await ask([user("summarise", 2)], { cacheRetention: "none" });
  await ask([user("a", 1), tool]);
  assert.deepEqual(calls, ["a/big", "a/small", "a/big"]);
  assert.equal(questions.length, 1);
});

test("a new worker keeps the turn's model from the transcript", async () => {
  const { ask, calls, questions } = setup({ tier: { light: 1 } });
  await ask([user("a", 1), { role: "assistant", provider: "b", model: "big", content: [], stopReason: "toolUse", timestamp: 2 }, tool]);
  assert.deepEqual(calls, ["b/big"]);
  assert.equal(questions.length, 0);
});

test("cooldowns are shared through files and never shortened", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-"));
  fileCooldowns(dir).rest("a/x", 500);
  const other = fileCooldowns(dir);
  assert.equal(other.until("a/x"), 500);
  other.rest("a/x", 400);
  assert.equal(fileCooldowns(dir).until("a/x"), 500);
});

test("rests follow the plan's window and a weekly limit's own reset", () => {
  assert.equal(restFor("usage limit", "month").plan, 6 * 3_600_000);
  const now = Date.UTC(2026, 11, 11, 19);
  assert.equal(restFor("You've hit your weekly limit · resets Dec 12 at 3am (Asia/Saigon)", "5h", now).plan, 3_600_000);
  assert.deepEqual(restFor("invalid request"), { model: 0, plan: 0 });
});

test("the config says what is wrong", () => {
  assert.throws(() => parseConfig("{"), /not valid JSON/);
  assert.throws(() => parseConfig('{"tiers":{}}'), /router block/);
  assert.throws(() => parseConfig('{"x":{"tier":{}}}'), /unknown key/);
  assert.throws(() => parseConfig('{"plans":{"a":"week"}}'), /must be one of/);
  assert.deepEqual([...parseConfig('{"mine":{"tiers":{"light":["a/b"]}}}').routers.keys()], ["router", "mine"]);
});

const N = "Auto router: ";
test("notices: the first pick, a tier change, an image and the way back, nothing while the model stays", async () => {
  const { ask, notices, world } = setup();
  await ask([user("a", 1)]);
  await ask([user("a", 1), tool]);
  await ask([user("b", 2)]);
  world.tier = { heavy: 1 };
  await ask([user("c", 3)]);
  await ask([image(4)]);
  await ask([user("d", 5)]);
  assert.deepEqual(notices, [
    `${N}a/mid (standard tier or model availability)`,
    `${N}a/mid → a/big (heavy tier)`,
    `${N}a/big → b/eyes (image input)`,
    `${N}b/eyes → a/big (heavy tier or model availability)`,
  ]);
});

test("notices give the reason of a failure, never the error's text", async () => {
  for (const [error, reason] of [
    ["429 rate limit secret-value", "rate limit or quota"],
    ["The OpenCode Go subscription x has ended", "subscription ended"],
    ["overloaded", "overload"],
    ["model_not_found", "model or region unavailable"],
  ] as const) {
    const { ask, notices } = setup({ steps: { "a/mid": [{ error }] } });
    await ask([user("a", 1)]);
    assert.equal(notices.at(-1), `${N}a/mid → b/mid (${reason})`);
  }
  const { ask, notices } = setup({ steps: { "a/mid": [{ error: "fetch failed" }, { error: "fetch failed" }] } });
  await ask([user("a", 1)]);
  await ask([user("a", 1)]);
  assert.equal(notices.at(-1), `${N}a/mid → b/mid (connection errors)`);
});

test("no classifier warns once", async () => {
  const { ask, notices } = setup({ tier: "none" });
  await ask([user("a", 1)]);
  await ask([user("b", 2)]);
  assert.equal(notices.filter((text) => text.includes("no classifier")).length, 1);
  const failing = setup({ tier: undefined });
  await failing.ask([user("a", 1)]);
  await failing.ask([user("b", 2)]);
  assert.equal(failing.notices.filter((text) => text.includes("no classifier answered (x/jev: 402)")).length, 1);
});

test("quota: 85% hands a new message to the other plan, a tool call stays, 95% is skipped, the emptier of two full ones runs", async () => {
  const one = setup();
  await one.ask([user("a", 1)]);
  one.use("a", 85);
  await one.ask([user("a", 1), tool]);
  await one.ask([user("b", 2)]);
  assert.deepEqual(one.calls, ["a/mid", "a/mid", "b/mid"]);
  assert.equal(one.notices.at(-1), `${N}a/mid → b/mid (quota usage)`);
  const below = setup();
  below.use("a", 84);
  await below.ask([user("a", 1)]);
  assert.deepEqual(below.calls, ["a/mid"]);
  const full = setup();
  full.use("a", 99);
  full.use("b", 96);
  await full.ask([user("a", 1)]);
  assert.deepEqual(full.calls, ["b/mid"]);
});

test("a run cut off by a spent plan resumes once a minute, on the same tier, naming the reason", async () => {
  const { ask, router, calls, notices, questions, rests, advance } = setup({ tier: { heavy: 1 }, steps: { "a/big": ["mid-error", "mid-error"] } });
  await ask([user("a", 1)]);
  assert.equal(router.takeResume("s"), true);
  assert.equal(router.takeResume("s"), false);
  await ask([user("a", 1), user("go on", 2)]);
  assert.equal(calls.at(-1), "b/big");
  assert.equal(questions.length, 1);
  assert.equal(notices.at(-1), `${N}a/big → b/big (rate limit or quota)`);
  assert.equal(router.takeResume("s"), false);
  rests.clear();
  const again = setup({ steps: { "a/mid": ["mid-error"] } });
  await again.ask([user("a", 1)]);
  assert.equal(again.router.takeResume("another"), false);
  advance(0);
});

test("a summary cut at the token cap warns, and the next one runs on another model", async () => {
  const cutConfig = { cacheRetention: "none" as const };
  const { ask, notices, calls } = setup({ steps: { "a/small": ["cut"] } });
  await ask([user("x", 1)], cutConfig);
  assert.match(notices.at(-1)!, /hit the token limit/);
  await ask([user("x", 1)], cutConfig);
  assert.deepEqual(calls, ["a/small", "b/small"]);
  assert.equal(notices.at(-1), `${N}b/small (compaction, previous summary hit token limit)`);
  await ask([user("x", 1)], cutConfig);
  assert.equal(notices.at(-1), `${N}a/small (compaction)`);
});

test("/quota answers without a model and keeps the conversation's model", async () => {
  const { ask, use, calls, notices } = setup();
  await ask([user("a", 1)]);
  use("a", 42);
  const last = await ask([user('<sender kind="person" name="T"/>/quota', 2)]);
  assert.equal(last.type === "done" && last.message.content[0]?.type === "text" && last.message.content[0].text, "Claude: 5h 42%");
  await ask([user("b", 3)]);
  assert.deepEqual(calls, ["a/mid", "a/mid"]);
  assert.equal(notices.length, 1);
});

test("/router-upgrade shows the moves, and writes only what changed when a person confirms", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "router-")), "config.json");
  const raw = { note: { tiers: { light: ["a/claude-8", "a/other"] } }, plans: { a: "day" }, router: { tiers: { light: ["a/small"], standard: [], heavy: [] } } };
  writeFileSync(path, JSON.stringify(raw));
  process.env.PI_ROAM_AUTO_ROUTER_CONFIG = path;
  const settings = parseConfig(JSON.stringify(raw));
  const { ask } = setup();
  const send = async (text: string, kind = "person") => {
    const last = await ask([user(`<sender kind="${kind}" name="T"/>${text}`, 2)], {}, "router", settings);
    return last.type === "done" && last.message.content[0]?.type === "text" ? last.message.content[0].text : "";
  };
  assert.match(await send("/router-upgrade"), /note light: a\/claude-8 -> a\/claude-9/);
  assert.match(await send("/router-upgrade confirm", "agent"), /only a person/);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), raw);
  assert.match(await send("/router-upgrade confirm"), /upgraded/);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ...raw, note: { tiers: { light: ["a/claude-9", "a/other"] } } });
  delete process.env.PI_ROAM_AUTO_ROUTER_CONFIG;
});

test("upgradeRef keeps sizes, families and dated snapshots apart", () => {
  const of = (...ids: string[]) => () => ids;
  assert.equal(upgradeRef("a/claude-sonnet-5-6", of("claude-sonnet-6", "claude-opus-7")), "a/claude-sonnet-6");
  assert.equal(upgradeRef("a/gpt-6-luna", of("gpt-6.1-luna", "gpt-7-sol")), "a/gpt-6.1-luna");
  assert.equal(upgradeRef("a/gpt-oss-20b", of("gpt-oss-120b")), "a/gpt-oss-20b");
  assert.equal(upgradeRef("a/claude-haiku-5-5", of("claude-haiku-6-20261001")), "a/claude-haiku-5-5");
});

test("quota readings: each provider's shape, a failure as a hint, one request a minute", async () => {
  assert.deepEqual(parseUsage("opencode-go", { usage: { monthly: { percent: 7 } } }), [{ label: "30d", percent: 7, resetsAt: undefined }]);
  const openai = { rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: 10 }, secondary_window: null } };
  assert.deepEqual(parseUsage("openai-codex", openai), [{ label: "5h", percent: 10, resetsAt: "1970-01-01T00:00:10.000Z" }]);
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return Response.json({ five_hour: { utilization: 50.4, resets_at: new Date(3_600_000 * 2).toISOString() } });
  };
  try {
    const quotas = new Quotas(() => [
      { account: "x", type: "anthropic", token: async () => "t" },
      { account: "y", type: "openai-codex", token: async () => "not-a-jwt" },
      { account: "z", type: "opencode-go", token: async () => { throw new Error("secret"); } },
    ]);
    const report = reportQuota(await quotas.refresh(), 3_600_000);
    assert.equal(report, "Claude: 5h 50% (in 1h)\nOpenAI: no openai-codex account ID\nOpenCode Go: request failed");
    quotas.snapshot();
    assert.deepEqual(urls, ["https://api.anthropic.com/api/oauth/usage"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a chat model's tier counts only when it is the whole answer", () => {
  assert.deepEqual(parseTier("heavy 90"), { heavy: 0.9 });
  assert.deepEqual(parseTier(' "Standard" 70%. '), { standard: 0.7 });
  assert.deepEqual(parseTier("light"), { light: 0.5 });
  assert.deepEqual(parseTier("light 900"), { light: 1 });
  assert.equal(parseTier("This is not light work, it is heavy"), undefined);
  assert.equal(parseTier(""), undefined);
});

test("the running model is the newest switch or real answer, and none off the router", () => {
  const notice = (data: object) => ({ kind: "hiiamtrong.auto-router.notice", data });
  const answer = (provider: string, model: string) => ({ kind: "pi.assistant", model: [{ role: "assistant", provider, model }] });
  const view = (provider: string, ...entries: object[]) => ({ docs: { "pi.agent": { model: { provider, modelId: "router" } } }, entries }) as never;
  const routers = new Set(["R"]);
  assert.equal(runningModel(view("R", answer("a", "x"), answer("auto", "router")), routers), "a/x");
  assert.equal(runningModel(view("R", answer("a", "x"), notice({ text: "", level: "info", to: "b/y" })), routers), "b/y");
  assert.equal(runningModel(view("R", answer("a", "x"), notice({ text: "", level: "warning" })), routers), "a/x");
  assert.equal(runningModel(view("other", answer("a", "x")), routers), undefined);
  assert.equal(runningModel(view("R"), routers), undefined);
  assert.equal(runningModel(null, routers), undefined);
});
