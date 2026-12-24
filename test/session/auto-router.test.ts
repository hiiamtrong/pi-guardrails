import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, mock } from "node:test";
import { promisify } from "node:util";
import { refreshQuota } from "../../packages/quota/quota.ts";

const dir = mkdtempSync(join(tmpdir(), "auto-router-"));
// The Claude-only router now comes from this block, the same way a user configures it.
const baseConfig = join(dir, "base.json");
writeFileSync(
  baseConfig,
  JSON.stringify({
    anthropic: {
      tiers: {
        light: ["claude-bridge/claude-haiku-5-5"],
        standard: ["claude-bridge/claude-sonnet-5-6"],
        heavy: ["claude-bridge/claude-opus-5-5"],
      },
      vision: ["claude-bridge/claude-sonnet-5-6"],
    },
  }),
);
process.env.PI_CODING_AGENT_DIR = join(dir, "default-profile");
process.env.PI_AUTO_ROUTER_CONFIG = baseConfig;
process.env.PI_AUTO_ROUTER_STATE = join(dir, "state.json");
process.env.PI_QUOTA_AUTH = join(dir, "no-auth.json");
const { default: ext, benchFor, classifyTier, loadConfig, upgradeRefs } = await import("../../extensions/session/auto-router.ts");

type Def = {
  id: string;
  route: (request: unknown, ctx: unknown) => Promise<{ model: { id: string; provider: string }; state: any }>;
};
let def: Def;
const defs: Record<string, Def> = {};
const handlers: Record<string, (event: unknown) => unknown> = {};
const commands: Record<string, { description: string; handler: (args: string, ctx: any) => Promise<void> }> = {};
ext({
  registerVirtualModel: (d: Def) => {
    defs[d.id] = d;
    if (d.id === "router") def = d;
  },
  on: (event: string, handler: (event: unknown) => unknown) => (handlers[event] = handler),
  registerCommand: (name: string, command: any) => (commands[name] = command),
} as never);

const REFS = [
  "claude-bridge/claude-haiku-5-5",
  "opencode-go/glm-5.3-flash",
  "claude-bridge/claude-sonnet-5-6",
  "opencode-go/kimi-k3.1-pro",
  "claude-bridge/claude-opus-5-5",
  "opencode-go/glm-5.3",
];
const models: Record<string, { provider: string; id: string; input: string[] }> = Object.fromEntries(
  REFS.map((ref) => [
    ref,
    {
      provider: ref.split("/")[0],
      id: ref.slice(ref.indexOf("/") + 1),
      input: ref.endsWith("glm-5.3-flash") ? ["text"] : ["text", "image"],
    },
  ]),
);

type Made = { ctx: any; calls: any[][]; result: unknown };
function makeCtx(opts: { configured?: string[]; probabilities?: Record<string, number> } = {}): Made {
  const made: Made = {
    calls: [],
    result: { stopReason: "stop", answers: { tier: { type: "choice", probabilities: opts.probabilities ?? { standard: 1 } } } },
    ctx: undefined,
  };
  made.ctx = {
    modelRegistry: {
      find: (p: string, i: string) => models[`${p}/${i}`],
      hasConfiguredAuth: () => true,
      getProviderAuthStatus: (p: string) => ({ configured: (opts.configured ?? []).includes(p) }),
      findOfType: (_type: string, provider: string, id: string) => ({ type: "classifier", provider, id }),
      classify: async (...args: any[]) => {
        made.calls.push(args);
        return made.result;
      },
    },
  };
  return made;
}
const req = (o: Record<string, unknown>) => ({
  thinkingLevel: "medium",
  messages: [{ role: "user", content: "hi" }],
  ...o,
});
const kimi = models["opencode-go/kimi-k3.1-pro"];
const opus = models["claude-bridge/claude-opus-5-5"];

let now = 1_000_000;
mock.method(Date, "now", () => now);
afterEach(() => {
  now += 60 * 60_000;
});

test("no classifier credentials: standard tier, first candidate", async () => {
  const r = await def.route(req({ reason: "user" }), makeCtx().ctx);
  assert.equal(r.model.id, "claude-sonnet-5-6");
  assert.deepEqual(r.state, { tier: "standard", model: "claude-bridge/claude-sonnet-5-6" });
});

test("continuation keeps the model and returns the same state object", async () => {
  const state = { tier: "heavy", model: "opencode-go/glm-5.3" };
  const r = await def.route(req({ reason: "continuation", state }), makeCtx().ctx);
  assert.equal(r.model.id, "glm-5.3");
  assert.equal(r.state, state);
});

test("retry after a transient error stays on the failed model even when it is not first in its tier", async () => {
  const state = { tier: "standard", model: "opencode-go/kimi-k3.1-pro" };
  const r = await def.route(
    req({ reason: "retry", state, failed: { model: kimi, message: { errorMessage: "fetch failed" } } }),
    makeCtx().ctx,
  );
  assert.equal(r.model.id, "kimi-k3.1-pro");
  assert.equal(r.state, state);
});

test("retry after 429 switches model and benches it for 30 minutes", async () => {
  const { ctx } = makeCtx();
  const state = { tier: "standard", model: "opencode-go/kimi-k3.1-pro" };
  const r = await def.route(
    req({ reason: "retry", state, failed: { model: kimi, message: { errorMessage: "429 rate limit" } } }),
    ctx,
  );
  assert.equal(r.model.id, "claude-sonnet-5-6");
  const user = async () => (await def.route(req({ reason: "user", previous: { model: kimi } }), ctx)).model.id;
  now += 29 * 60_000;
  assert.equal(await user(), "claude-sonnet-5-6");
  now += 2 * 60_000;
  assert.equal(await user(), "kimi-k3.1-pro");
});

test("model switches notify the UI with the destination and reason, without leaking error text", async () => {
  const { ctx } = makeCtx();
  const notices: string[] = [];
  ctx.hasUI = true;
  ctx.ui = { notify: (message: string) => notices.push(message) };
  const state = { tier: "standard", model: "opencode-go/kimi-k3.1-pro" };
  await def.route(req({ reason: "retry", state, failed: { model: kimi, message: { errorMessage: "429 rate limit secret-value" } } }), ctx);
  assert.deepEqual(notices, ["Auto router: opencode-go/kimi-k3.1-pro → claude-bridge/claude-sonnet-5-6 (rate limit or quota)"]);
  notices.length = 0;
  await def.route(req({ reason: "continuation", state: { tier: "standard", model: "claude-bridge/claude-sonnet-5-6" } }), ctx);
  assert.deepEqual(notices, [], "the same model does not notify");
  ctx.hasUI = false;
  await def.route(req({ reason: "user", state, previous: { model: kimi } }), ctx);
  assert.deepEqual(notices, [], "headless routing does not notify");
});

test("a non-compaction direct request reports its chosen model", async () => {
  const { ctx } = makeCtx();
  const notices: string[] = [];
  ctx.hasUI = true;
  ctx.ui = { notify: (message: string) => notices.push(message) };
  const selected = await def.route(req({ reason: "direct" }), ctx);
  assert.deepEqual(notices, [`Auto router: ${selected.model.provider}/${selected.model.id} (direct request)`]);
});

test("the UI explains a tier change and an image route", async () => {
  const { ctx } = makeCtx({ configured: ["typesafe"], probabilities: { light: 1 } });
  const notices: string[] = [];
  ctx.hasUI = true;
  ctx.ui = { notify: (message: string) => notices.push(message) };
  const state = { tier: "standard", model: "claude-bridge/claude-sonnet-5-6" };
  await def.route(req({ reason: "user", state }), ctx);
  assert.match(notices.pop()!, /\(light tier\)$/);
  await def.route(req({ reason: "user", state, messages: [{ role: "user", content: [{ type: "image" }] }] }), ctx);
  assert.match(notices.pop()!, /\(image input\)$/);
});

test("retry after overload benches the model for only 2 minutes", async () => {
  const { ctx } = makeCtx();
  const state = { tier: "standard", model: "opencode-go/kimi-k3.1-pro" };
  await def.route(
    req({ reason: "retry", state, failed: { model: kimi, message: { errorMessage: "Overloaded" } } }),
    ctx,
  );
  const user = async () => (await def.route(req({ reason: "user", previous: { model: kimi } }), ctx)).model.id;
  assert.equal(await user(), "claude-sonnet-5-6");
  now += 3 * 60_000;
  assert.equal(await user(), "kimi-k3.1-pro");
});

test("retry without state takes the tier of the failed model", async () => {
  const r = await def.route(
    req({ reason: "retry", failed: { model: opus, message: { errorMessage: "Overloaded" } } }),
    makeCtx().ctx,
  );
  assert.equal(r.model.id, "glm-5.3");
  assert.equal(r.state.tier, "heavy");
});

test("a turn that ends with a quota error benches that model without a retry", async () => {
  const { ctx } = makeCtx();
  await handlers.turn_end({
    message: { role: "assistant", stopReason: "error", errorMessage: "insufficient_quota", provider: "claude-bridge", model: "claude-sonnet-5-6" },
  });
  assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "kimi-k3.1-pro");
  await handlers.turn_end({
    message: { role: "assistant", stopReason: "stop", errorMessage: "insufficient_quota", provider: "opencode-go", model: "kimi-k3.1-pro" },
  });
  assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "kimi-k3.1-pro");
});

test("classifier: skips providers without credentials and sends the earlier prompts", async () => {
  const made = makeCtx({ configured: ["openrouter"], probabilities: { heavy: 0.9 } });
  const messages = [
    { role: "user", content: "design a rate limiter" },
    { role: "assistant", content: "..." },
    { role: "user", content: [{ type: "text", text: "ok, summarize" }] },
  ];
  const tier = await classifyTier(
    req({ reason: "user", messages }) as never,
    made.ctx,
    ["typesafe/jev-latest", "openrouter/~typesafe/jev-latest"],
  );
  assert.equal(tier, "heavy");
  assert.deepEqual(made.calls[0][0], { type: "classifier", provider: "openrouter", id: "~typesafe/jev-latest" });
  assert.deepEqual(made.calls[0][1].state, {
    prompt: "ok, summarize",
    earlier_prompts: ["design a rate limiter"],
    current_tier: null,
  });
});

test("classifier: weak downgrade keeps the current tier, downgrade at 0.8 and any upgrade apply", async () => {
  const call = (probabilities: Record<string, number>, tier: string) =>
    classifyTier(
      req({ reason: "user", state: { tier, model: "x/y" } }) as never,
      makeCtx({ configured: ["typesafe"], probabilities }).ctx,
      ["typesafe/jev-latest"],
    );
  assert.equal(await call({ light: 0.6, heavy: 0.4 }, "heavy"), "heavy");
  assert.equal(await call({ light: 0.8, heavy: 0.2 }, "heavy"), "light");
  assert.equal(await call({ heavy: 0.55, light: 0.45 }, "light"), "heavy");
});

test("user turn keeps the previous model when it belongs to the new tier", async () => {
  const { ctx } = makeCtx({ configured: ["typesafe"], probabilities: { standard: 1 } });
  const r = await def.route(req({ reason: "user", previous: { model: kimi } }), ctx);
  assert.equal(r.model.id, "kimi-k3.1-pro");
});

test("image turn goes to the first heavy model that accepts images, next text turn moves back", async () => {
  const { ctx } = makeCtx({ configured: ["typesafe"], probabilities: { light: 1 } });
  const image = [
    {
      role: "user",
      content: [
        { type: "image", data: "", mimeType: "image/png" },
        { type: "text", text: "what is this" },
      ],
    },
  ];
  const r = await def.route(
    req({ reason: "user", messages: image, state: { tier: "light", model: "opencode-go/glm-5.3-flash" } }),
    ctx,
  );
  assert.equal(r.model.id, "claude-opus-5-5");
  assert.equal(r.state.tier, "light");
  const next = await def.route(req({ reason: "user", state: r.state, previous: { model: r.model } }), ctx);
  assert.equal(next.model.id, "claude-haiku-5-5");
});

test("loadConfig: missing file gives defaults, bad shapes throw", () => {
  const defaults = loadConfig(join(dir, "none.json"));
  assert.deepEqual([...defaults.routers.keys()], ["router"]);
  assert.equal(defaults.routers.get("router")?.tiers.light[0], "claude-bridge/claude-haiku-5-5");
  assert.equal(defaults.routers.get("anthropic"), undefined, "the Claude-only router comes from its block");
  const bad = join(dir, "bad.json");
  const cases: [string, RegExp][] = [
    [JSON.stringify({ tiers: { standard: ["a/b"] } }), /router block/],
    [JSON.stringify({ vision: ["a/b"] }), /router block/],
    [JSON.stringify({ router: { tiers: { standard: "ab" } } }), /router\.tiers\.standard/],
    [JSON.stringify({ router: { tiers: "ab" } }), /router\.tiers must be an object/],
    [JSON.stringify({ router: { vision: "a/b" } }), /router\.vision/],
    [JSON.stringify({ router: { visoin: ["a/b"] } }), /router has unknown key\(s\) visoin/],
    [JSON.stringify({ router: { tiers: { heavy: ["a/b"] }, classifiers: ["c/d"] } }), /unknown key\(s\) classifiers/],
    [JSON.stringify({ classifiers: ["nocolon"] }), /classifiers/],
    [JSON.stringify({ anthropic: "a/b" }), /anthropic must be an object/],
    [JSON.stringify({ anthropic: { tiers: { light: "a/b" } } }), /anthropic\.tiers\.light/],
    [JSON.stringify({ anthropic: { vision: "a/b" } }), /anthropic\.vision/],
    ["null", /JSON object/],
    ["{", /invalid/],
  ];
  for (const [content, pattern] of cases) {
    writeFileSync(bad, content);
    assert.throws(() => loadConfig(bad), pattern);
  }
  const ok = join(dir, "ok.json");
  writeFileSync(ok, JSON.stringify({ router: { tiers: { heavy: ["a/b"] } }, classifiers: ["c/d"] }));
  const config = loadConfig(ok);
  assert.deepEqual(config.classifiers, ["c/d"]);
  assert.deepEqual(config.routers.get("router")?.tiers, { ...defaults.routers.get("router")?.tiers, heavy: ["a/b"] });
});

test("no usable model: throws when no candidate has credentials, for user and direct requests", async () => {
  const ctx = { modelRegistry: { ...makeCtx().ctx.modelRegistry, hasConfiguredAuth: () => false } };
  await assert.rejects(def.route(req({ reason: "user" }), ctx), /no usable model/);
  await assert.rejects(def.route(req({ reason: "direct" }), ctx), /no usable model/);
});

test("no usable model: throws when every candidate is missing from the catalog", async () => {
  const ctx = { modelRegistry: { ...makeCtx().ctx.modelRegistry, find: () => undefined } };
  await assert.rejects(def.route(req({ reason: "user" }), ctx), /check \/login/);
});

test("a tier whose candidates are all benched falls back to the nearest tier", async () => {
  for (const [provider, model] of [
    ["claude-bridge", "claude-haiku-5-5"],
    ["opencode-go", "glm-5.3-flash"],
  ]) {
    await handlers.turn_end({ message: { role: "assistant", stopReason: "error", errorMessage: "429", provider, model } });
  }
  const r = await def.route(
    req({ reason: "user" }),
    makeCtx({ configured: ["typesafe"], probabilities: { light: 1 } }).ctx,
  );
  assert.equal(r.model.id, "claude-sonnet-5-6");
  assert.equal(r.state.tier, "light");
});

test("classifier errors or empty answers fall back to the current tier, or standard when there is none", async () => {
  const failing = (state?: unknown) => {
    const made = makeCtx({ configured: ["typesafe"] });
    made.result = { stopReason: "error", errorMessage: "boom", answers: {} };
    return classifyTier(req({ reason: "user", state }) as never, made.ctx, ["typesafe/jev-latest"]);
  };
  assert.equal(await failing(), "standard");
  assert.equal(await failing({ tier: "heavy", model: "x/y" }), "heavy");
  const made = makeCtx({ configured: ["typesafe"] });
  made.result = { stopReason: "stop", answers: {} };
  assert.equal(await classifyTier(req({ reason: "user" }) as never, made.ctx, ["typesafe/jev-latest"]), "standard");
});

test("classifier: empty prompt text and a retry without `failed` do not crash", async () => {
  const made = makeCtx({ configured: ["typesafe"], probabilities: { light: 1 } });
  const empty = req({ reason: "user", messages: [{ role: "user", content: "" }] });
  assert.equal(await classifyTier(empty as never, made.ctx, ["typesafe/jev-latest"]), "light");
  assert.equal((await def.route(req({ reason: "retry" }), makeCtx().ctx)).model.id, "claude-sonnet-5-6");
});

test("turn_end ignores messages without an error message and non-assistant messages", async () => {
  await handlers.turn_end({ message: { role: "assistant", stopReason: "error", provider: "claude-bridge", model: "claude-sonnet-5-6" } });
  await handlers.turn_end({ message: { role: "user", content: "429" } });
  assert.equal((await def.route(req({ reason: "user" }), makeCtx().ctx)).model.id, "claude-sonnet-5-6");
});

test("loadConfig: a config path that cannot be read throws instead of silently using defaults", () => {
  assert.throws(() => loadConfig(dir));
});

test("account refusals (plan or region) bench the model for hours, quota errors only for minutes", async () => {
  const hours = (ms: number) => ms / 3_600_000;
  assert.equal(hours(benchFor("Codex error: The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.").model), 6);
  assert.equal(hours(benchFor("400: This Go model is hosted outside Europe and the United States.").model), 6);
  assert.equal(hours(benchFor("429 rate limit").model), 0.5);
  assert.equal(benchFor("400 bad request: context too long").model, 0);
  const { ctx } = makeCtx();
  await handlers.turn_end({
    message: { role: "assistant", stopReason: "error", errorMessage: "model is not supported when using Codex", provider: "claude-bridge", model: "claude-sonnet-5-6" },
  });
  now += 3 * 60 * 60_000;
  assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "kimi-k3.1-pro");
  now += 4 * 60 * 60_000;
  assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "claude-sonnet-5-6");
});

test("benchFor: 429 inside a longer number is not a rate limit", () => {
  assert.equal(benchFor("400: context is 14290 tokens, limit 8192").model, 0);
  assert.equal(benchFor("HTTP 429: too many requests").model, 30 * 60_000);
});

test("an image as the first message does not mark the session heavy", async () => {
  const image = [{ role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }] }];
  const r = await def.route(req({ reason: "user", messages: image }), makeCtx().ctx);
  assert.equal(r.state.tier, "standard");
});

test("a tier change re-picks even when the previous model is listed in both tiers", async () => {
  const { ctx } = makeCtx({ configured: ["typesafe"], probabilities: { heavy: 1 } });
  const state = { tier: "standard", model: "opencode-go/kimi-k3.1-pro" };
  const config = join(dir, "shared.json");
  writeFileSync(
    config,
    JSON.stringify({
      router: {
        tiers: {
          standard: ["opencode-go/kimi-k3.1-pro"],
          heavy: ["claude-bridge/claude-opus-5-5", "opencode-go/kimi-k3.1-pro"],
        },
      },
    }),
  );
  process.env.PI_AUTO_ROUTER_CONFIG = config;
  try {
    const r = await def.route(req({ reason: "user", state, previous: { model: kimi } }), ctx);
    assert.equal(r.model.id, "claude-opus-5-5");
    const same = await def.route(
      req({ reason: "user", state: { tier: "heavy", model: state.model }, previous: { model: kimi } }),
      ctx,
    );
    assert.equal(same.model.id, "kimi-k3.1-pro");
  } finally {
    process.env.PI_AUTO_ROUTER_CONFIG = baseConfig;
  }
});

test("state object is reused only when both tier and model are unchanged", async () => {
  const state = { tier: "standard", model: "claude-bridge/claude-sonnet-5-6" };
  const same = await def.route(req({ reason: "user", state }), makeCtx().ctx);
  assert.equal(same.state, state);
  const other = { tier: "standard", model: "opencode-go/kimi-k3.1-pro" };
  const changed = await def.route(req({ reason: "user", state: other }), makeCtx().ctx);
  assert.notEqual(changed.state, other);
  assert.equal(changed.state.model, "claude-bridge/claude-sonnet-5-6");
});

test("classifier: no user message returns the fallback instead of crashing", async () => {
  const made = makeCtx({ configured: ["typesafe"] });
  const empty = req({ reason: "continuation", messages: [] });
  assert.equal(await classifyTier(empty as never, made.ctx, ["typesafe/jev-latest"]), "standard");
  assert.equal(made.calls.length, 0);
});

test("loadConfig: a __proto__ key in tiers does not leak into other objects", () => {
  const file = join(dir, "proto.json");
  writeFileSync(file, '{"router":{"tiers":{"__proto__":{"light":["x/y"]}}}}');
  assert.equal(loadConfig(file).routers.get("router")?.tiers.light[0], "claude-bridge/claude-haiku-5-5");
  assert.equal(({} as Record<string, unknown>).light, undefined);
});

test("null and undefined: a text block without text, a missing errorMessage and a turn_end without provider are harmless", async () => {
  const made = makeCtx({ configured: ["typesafe"], probabilities: { light: 1 } });
  const blank = req({ reason: "user", messages: [{ role: "user", content: [{ type: "text" }] }] });
  assert.equal(await classifyTier(blank as never, made.ctx, ["typesafe/jev-latest"]), "light");
  assert.equal(made.calls[0][1].state.prompt, "");

  const state = { tier: "standard", model: "opencode-go/kimi-k3.1-pro" };
  const retry = await def.route(req({ reason: "retry", state, failed: { model: kimi, message: {} } }), makeCtx().ctx);
  assert.equal(retry.model.id, "kimi-k3.1-pro");

  await handlers.turn_end({ message: { role: "assistant", stopReason: "error", errorMessage: "429 rate limit" } });
  assert.equal((await def.route(req({ reason: "user" }), makeCtx().ctx)).model.id, "claude-sonnet-5-6");
});

test("classifier: a configured provider that lacks the model, or an answer with no probabilities, falls back", async () => {
  const missing = makeCtx({ configured: ["typesafe"] });
  missing.ctx.modelRegistry.findOfType = () => undefined;
  assert.equal(await classifyTier(req({ reason: "user" }) as never, missing.ctx, ["typesafe/jev-latest"]), "standard");
  assert.equal(missing.calls.length, 0);

  const none = makeCtx({ configured: ["typesafe"], probabilities: {} });
  assert.equal(await classifyTier(req({ reason: "user" }) as never, none.ctx, ["typesafe/jev-latest"]), "standard");
  const keep = req({ reason: "user", state: { tier: "heavy", model: "x/y" } });
  assert.equal(await classifyTier(keep as never, none.ctx, ["typesafe/jev-latest"]), "heavy");
});

test("loadConfig: null values mean absent and give the defaults", () => {
  const file = join(dir, "nulls.json");
  writeFileSync(file, '{"router":{"tiers":null,"vision":null},"anthropic":null,"classifiers":null}');
  assert.deepEqual(loadConfig(file), loadConfig(join(dir, "none.json")));
});

test("no classifier: warns once per process, and only when there is a UI", async () => {
  const notes: string[] = [];
  const withUi = (hasUI: boolean) => {
    const made = makeCtx();
    return { ...made.ctx, hasUI, ui: { notify: (message: string) => notes.push(message) } };
  };
  const ask = (ctx: unknown) => classifyTier(req({ reason: "user" }) as never, ctx as never, ["typesafe/jev-latest"]);
  assert.equal(await ask(withUi(false)), "standard");
  assert.equal(notes.length, 0);
  assert.equal(await ask(withUi(true)), "standard");
  assert.equal(await ask(withUi(true)), "standard");
  assert.equal(notes.length, 1);
  assert.match(notes[0], /no classifier/);
});

const turnError = (provider: string, model: string, errorMessage: string) =>
  handlers.turn_end({ message: { role: "assistant", stopReason: "error", errorMessage, provider, model } });

test("a spent plan benches every model of its provider, a plain rate limit only the model", async () => {
  const { ctx } = makeCtx();
  await turnError("claude-bridge", "claude-haiku-5-5", "429 rate limit");
  assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "claude-sonnet-5-6");
  now += 60 * 60_000;
  await turnError("claude-bridge", "claude-haiku-5-5", '429: {"type":"GoUsageLimitError","message":"Go usage limit exceeded"}');
  assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "kimi-k3.1-pro");
});

test("a retry after a spent plan skips the whole provider", async () => {
  const r = await def.route(
    req({
      reason: "retry",
      state: { tier: "standard", model: "opencode-go/kimi-k3.1-pro" },
      failed: { model: kimi, message: { errorMessage: "Go usage limit exceeded" } },
    }),
    makeCtx().ctx,
  );
  assert.equal(r.model.id, "claude-sonnet-5-6");
  const next = await def.route(req({ reason: "user" }), makeCtx().ctx);
  assert.notEqual(next.model.provider, "opencode-go");
});

test("a run that ends on a plan-exhaustion error resumes once on another model", async () => {
  const settle = handlers.agent_before_settle as (event: unknown) => { continue: boolean } | undefined;
  await turnError("opencode-go", "kimi-k3.1-pro", "429: Go usage limit exceeded");
  assert.equal(settle({ outcome: "error" })?.continue, true);
  assert.equal(settle({ outcome: "error" }), undefined);
  await turnError("opencode-go", "kimi-k3.1-pro", "429: Go usage limit exceeded");
  assert.equal(settle({ outcome: "completed" }), undefined);
  await turnError("opencode-go", "kimi-k3.1-pro", "400 bad request");
  assert.equal(settle({ outcome: "error" }), undefined);
  await turnError("opencode-go", "kimi-k3.1-pro", "Go usage limit exceeded");
  (handlers.turn_start as () => void)();
  assert.equal(settle({ outcome: "error" }), undefined);
});

test("a resumed turn reports the quota reason for its model switch", async () => {
  models["notice-a/one"] = { provider: "notice-a", id: "one", input: ["text"] };
  models["notice-b/two"] = { provider: "notice-b", id: "two", input: ["text"] };
  const config = join(dir, "notice-resume.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { standard: ["notice-a/one", "notice-b/two"] } } }));
  const notices: string[] = [];
  const { ctx } = makeCtx();
  ctx.hasUI = true;
  ctx.ui = { notify: (message: string) => notices.push(message) };
  const state = { tier: "standard", model: "notice-a/one" };
  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await turnError("notice-a", "one", "You've hit your weekly limit secret-value");
    assert.equal((handlers.agent_before_settle as (event: unknown) => { continue: boolean } | undefined)({ outcome: "error" })?.continue, true);
    await def.route(req({ reason: "user", state }), ctx);
    assert.deepEqual(notices, ["Auto router: notice-a/one → notice-b/two (rate limit or quota)"]);
  });
});

test("an ended subscription resumes the run on another plan and benches the provider for 6 hours", async () => {
  const error = `403: {"type":"permission_error","message":"The OpenCode Go subscription for this API key's\nworkspace has ended. An owner or admin can get it back at https://opencode.ai/console"}`;
  assert.deepEqual(benchFor(error), { model: 6 * 60 * 60_000, plan: 6 * 60 * 60_000 });
  const { ctx } = makeCtx();
  const state = { tier: "standard", model: "opencode-go/kimi-k3.1-pro" };
  (handlers.turn_start as () => void)();
  await turnError("opencode-go", "kimi-k3.1-pro", error);
  const settle = handlers.agent_before_settle as (event: unknown) => { continue: boolean; entries: { content: string }[] } | undefined;
  const result = settle({ outcome: "error" });
  assert.equal(result?.continue, true);
  assert.equal(result?.entries[0].content, "The previous model is unavailable and is now skipped. Answer the user's last request.");
  const r = await def.route(req({ reason: "continuation", state }), ctx);
  assert.equal(r.model.provider, "claude-bridge");
  now += 6 * 60 * 60_000;
});

test("a dropped connection keeps the model once, then moves the run to another provider", async () => {
  models["net-a/primary"] = { provider: "net-a", id: "primary", input: ["text"] };
  models["net-b/backup"] = { provider: "net-b", id: "backup", input: ["text"] };
  const primary = models["net-a/primary"];
  const config = join(dir, "transport-config.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { standard: ["net-a/primary", "net-b/backup"] } } }));
  const dropped = "API Error: Connection dropped (ECONNRESET)";
  const retry = (message: string) => def.route(
    req({ reason: "retry", failed: { model: primary, message: { errorMessage: message } } }),
    makeCtx().ctx,
  );
  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    assert.equal((await retry(dropped)).model, primary, "the first drop keeps the prompt cache");
    assert.equal((await retry(dropped)).model.id, "backup");
    assert.equal((await def.route(req({ reason: "user" }), makeCtx().ctx)).model.id, "backup");
    now += 3 * 60_000;
    assert.equal((await def.route(req({ reason: "user" }), makeCtx().ctx)).model.id, "primary");
    await handlers.turn_end({ message: { role: "assistant", stopReason: "stop", provider: "net-b", model: "backup" } });
    assert.equal((await retry(dropped)).model, primary, "a working turn restores the grace retry");
    assert.equal((await retry(dropped)).model.id, "backup");
  });
});

test("a one-model router never strands itself by resting its only model", async () => {
  models["solo-a/only"] = { provider: "solo-a", id: "only", input: ["text"] };
  const only = models["solo-a/only"];
  const config = join(dir, "solo-config.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: {
    light: ["solo-a/only"],
    standard: ["solo-a/only"],
    heavy: ["solo-a/only"],
  } } }));
  const dropped = "API Error: Connection dropped (ECONNRESET)";
  const retry = (message: string) => def.route(
    req({ reason: "retry", failed: { model: only, message: { errorMessage: message } } }),
    makeCtx().ctx,
  );
  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    assert.equal((await retry(dropped)).model, only);
    assert.equal((await retry(dropped)).model, only, "there is nowhere else to go");
    assert.equal((await retry("429 rate limit")).model, only);
    await turnError("solo-a", "only", "429 rate limit");
    assert.equal((await def.route(req({ reason: "user" }), makeCtx().ctx)).model, only, "a rested only model still runs");
  });
});

test("a spent plan with no other model stops resuming instead of looping", async () => {
  const refs = ["loop-a/one", "loop-a/two"];
  for (const ref of refs) models[ref] = { provider: "loop-a", id: ref.split("/")[1], input: ["text"] };
  const config = join(dir, "loop-config.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { light: refs, standard: refs, heavy: refs } } }));
  const state = join(dir, "loop-state.json");
  writeFileSync(state, "{}");
  const settle = handlers.agent_before_settle as (event: unknown) => { continue: boolean } | undefined;
  const fail = async (routed: { model: { provider: string; id: string } }) =>
    handlers.turn_end({
      message: { role: "assistant", stopReason: "error", errorMessage: "usage limit reached", provider: routed.model.provider, model: routed.model.id },
    });

  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await withEnv("PI_AUTO_ROUTER_STATE", state, async () => {
      const ctx = makeCtx().ctx;
      const first = await def.route(req({ reason: "user" }), ctx);
      await fail(first);
      assert.equal(settle({ outcome: "error" })?.continue, true);

      const again = await def.route(req({ reason: "user", state: first.state }), ctx);
      await fail(again);
      assert.equal(settle({ outcome: "error" }), undefined, "the same spent plan must not resume forever");
    });
  });
});

test("a plan-wide error only moves when another plan can take the turn", async () => {
  const refs = ["plan-a/m1", "plan-a/m2"];
  for (const ref of refs) models[ref] = { provider: "plan-a", id: ref.split("/")[1], input: ["text"] };
  const first = models["plan-a/m1"];
  const config = join(dir, "plan-wide-config.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { light: refs, standard: refs, heavy: refs } } }));
  const state = join(dir, "plan-wide-state.json");
  writeFileSync(state, "{}");

  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await withEnv("PI_AUTO_ROUTER_STATE", state, async () => {
      for (const errorMessage of ["usage limit reached", "The OpenCode Go subscription for this workspace has ended."]) {
        const routed = await def.route(
          req({ reason: "retry", failed: { model: first, message: { errorMessage } } }),
          makeCtx().ctx,
        );
        assert.equal(routed.model, first, "the sibling belongs to the same spent plan");
        assert.deepEqual(Object.keys(JSON.parse(readFileSync(state, "utf8"))), [], "nothing is rested without another plan");
      }
    });
  });
});

test("a spent plan may resume again after a minute", async () => {
  const refs = ["resume-a/one", "resume-a/two"];
  for (const ref of refs) models[ref] = { provider: "resume-a", id: ref.split("/")[1], input: ["text"] };
  const config = join(dir, "resume-config.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { light: refs, standard: refs, heavy: refs } } }));
  const state = join(dir, "resume-state.json");
  writeFileSync(state, "{}");
  const settle = handlers.agent_before_settle as (event: unknown) => { continue: boolean } | undefined;
  const failOn = (model: { provider: string; id: string }) =>
    handlers.turn_end({ message: { role: "assistant", stopReason: "error", errorMessage: "usage limit reached", provider: model.provider, model: model.id } });

  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await withEnv("PI_AUTO_ROUTER_STATE", state, async () => {
      const routed = await def.route(req({ reason: "user" }), makeCtx().ctx);
      await failOn(routed.model);
      assert.equal(settle({ outcome: "error" })?.continue, true);

      now += 61_000;
      await failOn(routed.model);
      assert.equal(settle({ outcome: "error" })?.continue, true, "the guard expires, so a later turn can move again");
    });
  });
});

test("when every model is rested, the one back soonest runs", async () => {
  models["soon-a/far"] = { provider: "soon-a", id: "far", input: ["text"] };
  models["soon-b/near"] = { provider: "soon-b", id: "near", input: ["text"] };
  const config = join(dir, "soonest-config.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: {
    light: ["soon-a/far", "soon-b/near"],
    standard: ["soon-a/far", "soon-b/near"],
    heavy: ["soon-a/far", "soon-b/near"],
  } } }));

  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await turnError("soon-a", "far", "429 rate limit");
    await turnError("soon-b", "near", "overloaded");
    assert.equal((await def.route(req({ reason: "user" }), makeCtx().ctx)).model.id, "near");
  });
});

test("a switch resume keeps its tier without another classifier call", async () => {
  const made = makeCtx({ configured: ["typesafe"], probabilities: { light: 1 } });
  await turnError("claude-bridge", "claude-sonnet-5-6", "429 rate limit");
  const settle = handlers.agent_before_settle as (event: unknown) => { continue: boolean } | undefined;
  assert.equal(settle({ outcome: "error" })?.continue, true);

  const state = { tier: "heavy", model: "opencode-go/glm-5.3" };
  const resumed = await def.route(req({ reason: "user", state }), made.ctx);
  assert.equal(made.calls.length, 0, "no classifier round trip before the new model starts");
  assert.equal(resumed.state.tier, "heavy");

  await def.route(req({ reason: "user", state: resumed.state }), made.ctx);
  assert.equal(made.calls.length, 1, "the next user turn is classified again");
});

test("a vision entry outside every tier still takes the image turn", async () => {
  const config = join(dir, "vision-only.json");
  writeFileSync(config, JSON.stringify({ router: { vision: ["opencode-go/kimi-k3.1-pro"] } }));
  process.env.PI_AUTO_ROUTER_CONFIG = config;
  try {
    const image = [{ role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }] }];
    const r = await def.route(req({ reason: "user", messages: image }), makeCtx().ctx);
    assert.equal(r.model.id, "kimi-k3.1-pro");
  } finally {
    process.env.PI_AUTO_ROUTER_CONFIG = baseConfig;
  }
});

test("every top-level block registers its own auto/<key> router, and an empty one names itself", async () => {
  const config = join(dir, "custom-routers.json");
  writeFileSync(config, JSON.stringify({ openai: { tiers: { heavy: ["openai-codex/gpt-6.1-sol"] } } }));
  process.env.PI_AUTO_ROUTER_CONFIG = config;
  try {
    const registered: string[] = [];
    let openai: Def | undefined;
    ext({
      registerVirtualModel: (d: Def) => {
        registered.push(d.id);
        if (d.id === "openai") openai = d;
      },
      on: () => {},
      registerCommand: () => {},
    } as never);
    assert.deepEqual(registered, ["router", "openai"]);
    assert.deepEqual(loadConfig(config).routers.get("openai")?.tiers.light, []);
    await assert.rejects(openai!.route(req({ reason: "user" }), makeCtx().ctx), /no usable model in .*auto\/openai/);
  } finally {
    process.env.PI_AUTO_ROUTER_CONFIG = baseConfig;
  }
});

test("a broken config file does not stop startup: only the built-in router registers, the turn reports the error", async () => {
  const config = join(dir, "broken.json");
  writeFileSync(config, "{");
  process.env.PI_AUTO_ROUTER_CONFIG = config;
  try {
    const registered: Def[] = [];
    ext({ registerVirtualModel: (d: Def) => registered.push(d), on: () => {}, registerCommand: () => {} } as never);
    assert.deepEqual(registered.map((d) => d.id), ["router"]);
    await assert.rejects(registered[0].route(req({ reason: "user" }), makeCtx().ctx), /invalid/);
  } finally {
    process.env.PI_AUTO_ROUTER_CONFIG = baseConfig;
  }
});

const anthropic = () => defs.anthropic;
const routeAnth = (o: Record<string, unknown>, made = makeCtx()) => anthropic().route(req(o), made.ctx);

test("anthropic router: each tier picks a Claude model", async () => {
  const cases: [string, string][] = [
    ["light", "claude-haiku-5-5"],
    ["standard", "claude-sonnet-5-6"],
    ["heavy", "claude-opus-5-5"],
  ];
  for (const [tier, id] of cases) {
    const made = makeCtx({ configured: ["typesafe"], probabilities: { [tier]: 1 } });
    const r = await routeAnth({ reason: "user" }, made);
    assert.equal(r.model.id, id);
    assert.equal(r.model.provider, "claude-bridge");
  }
});

test("anthropic router: a continuation on a model of another plan is re-picked inside its own tiers", async () => {
  const state = { tier: "standard", model: "opencode-go/kimi-k3.1-pro" };
  const r = await routeAnth({ reason: "continuation", state });
  assert.equal(r.model.id, "claude-sonnet-5-6");
  assert.notEqual(r.state, state);
});

test("anthropic router: a transient retry never sticks to a model of another plan", async () => {
  const r = await routeAnth({
    reason: "retry",
    state: { tier: "standard", model: "opencode-go/kimi-k3.1-pro" },
    failed: { model: kimi, message: { errorMessage: "fetch failed" } },
  });
  assert.equal(r.model.provider, "claude-bridge");
});

test("anthropic router: an image turn stays on Claude, and the default vision list keeps it off opus", async () => {
  const image = [{ role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }] }];
  const r = await routeAnth({ reason: "user", messages: image });
  assert.equal(r.model.provider, "claude-bridge");
  assert.equal(r.model.id, "claude-sonnet-5-6");
});

test("anthropic router: its own tiers stay separate from router's", async () => {
  const config = join(dir, "anthropic-tiers.json");
  writeFileSync(
    config,
    JSON.stringify({ router: { tiers: { heavy: ["opencode-go/glm-5.3"] } }, anthropic: { tiers: { heavy: ["claude-bridge/claude-sonnet-5-6"] } } }),
  );
  process.env.PI_AUTO_ROUTER_CONFIG = config;
  try {
    const made = makeCtx({ configured: ["typesafe"], probabilities: { heavy: 1 } });
    assert.equal((await routeAnth({ reason: "user" }, made)).model.id, "claude-sonnet-5-6");
  } finally {
    process.env.PI_AUTO_ROUTER_CONFIG = baseConfig;
  }
});

test("anthropic router: throws, naming itself, when the Claude provider has no credentials", async () => {
  const ctx = { modelRegistry: { ...makeCtx().ctx.modelRegistry, hasConfiguredAuth: () => false } };
  await assert.rejects(anthropic().route(req({ reason: "user" }), ctx), /no usable model in .*auto\/anthropic/);
});

test("plan windows: a spent monthly plan stays out for hours, a 5h plan for minutes", () => {
  // A 5h window refills within the day, so retrying after 30 minutes is cheap. A monthly plan does not refill today.
  // One call returns both durations, so a new error class cannot land in one list and miss the other.
  assert.deepEqual(benchFor("usage limit reached", "month"), { model: 30 * 60_000, plan: 6 * 60 * 60_000 });
  assert.equal(benchFor("usage limit reached", "5h").plan, 30 * 60_000);
  assert.equal(benchFor("usage limit reached", "day").plan, 2 * 60 * 60_000);
  // Only a spent plan benches the whole provider; a plain 429 or a crash benches the model alone.
  assert.equal(benchFor("429 rate limit", "month").plan, 0);
  assert.equal(benchFor("fetch failed", "month").plan, 0);
});

const weeklyError = "Claude rate limit (seven_day) — resets 2:00:00 AM: You've hit your weekly limit · resets Dec 12 at 2am (Asia/Saigon)";

test("a weekly limit benches the plan until the reset time the message names", () => {
  const at = Date.UTC(2026, 11, 9, 5, 0);
  assert.equal(benchFor(weeklyError, "5h", at).plan, Date.UTC(2026, 11, 11, 19, 0) - at);
  assert.equal(
    benchFor("You've hit your weekly limit · resets Dec 12 at 3:30pm (America/New_York)", "5h", at).plan,
    Date.UTC(2026, 11, 12, 20, 30) - at,
  );
  assert.equal(benchFor("weekly limit · resets Jan 2 at 12am (UTC)", "5h", Date.UTC(2026, 11, 30)).plan, 3 * 24 * 60 * 60_000);
  for (const unreadable of [
    "You've hit your weekly limit",
    "weekly limit · resets Dec 12 at 2am (Mars/Base)",
    "weekly limit · resets Mar 1 at 2am (UTC)",
    "weekly limit · resets Dec 9 at 4am (UTC)",
    "weekly limit · resets the 12 at 2am (UTC)",
  ]) assert.equal(benchFor(unreadable, "5h", at).plan, 24 * 60 * 60_000, unreadable);
  assert.equal(benchFor("Claude rate limit (five_hour) — resets 3pm", "5h", at).plan, 0);
  for (const type of ["seven_day_opus", "seven_day_sonnet"]) {
    const error = `Claude rate limit (${type}) — resets 2:00:00 AM: You've hit your limit`;
    assert.deepEqual(benchFor(error, "5h", at), { model: 30 * 60_000, plan: 0 }, type);
  }
});

test("the weekly limit error of a turn skips the whole Claude plan until the reset", async () => {
  const refs = ["week-t/one", "week-t/two", "week-u/one"];
  for (const ref of refs) models[ref] = { provider: ref.split("/")[0], id: ref.split("/")[1], input: ["text"] };
  const config = join(dir, "week-turn-config.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { light: refs, standard: refs, heavy: refs } } }));
  const providerOf = async () => (await def.route(req({ reason: "user" }), makeCtx().ctx)).model.provider;
  const saved = now;
  now = Date.UTC(2026, 11, 9, 5, 0);
  try {
    await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
      assert.equal(await providerOf(), "week-t");
      await turnError("week-t", "one", weeklyError);
      assert.equal(await providerOf(), "week-u", "the other model of the spent plan is skipped too");
      now = Date.UTC(2026, 11, 11, 19, 1);
      assert.equal(await providerOf(), "week-t", "back after the reset");
    });
  } finally {
    now = saved;
  }
});

test("a compaction that fails on a spent weekly plan benches that plan, so the next one runs elsewhere", async () => {
  const refs = ["week-a/one", "week-a/two", "week-b/one"];
  for (const ref of refs) models[ref] = { provider: ref.split("/")[0], id: ref.split("/")[1], input: ["text"] };
  const config = join(dir, "week-config.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { light: refs, standard: refs, heavy: refs } } }));
  const failed = handlers.session_compact_failed as (event: unknown, ctx: unknown) => Promise<void>;
  const onRouter = { model: { provider: "auto" } };
  const onPlainModel = { model: { provider: "week-a" } };
  const compactionError = `Summarization failed: Claude Code returned an error result: ${weeklyError.split(": ").at(-1)}`;
  const providerOf = async () => {
    const signal = new AbortController().signal;
    await handlers.session_before_compact({ signal });
    return (await def.route(req({ reason: "direct", signal }), makeCtx().ctx)).model.provider;
  };
  const saved = now;
  now = Date.UTC(2026, 11, 9, 5, 0);
  try {
    await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
      await failed({ errorMessage: compactionError, fromExtension: false }, onRouter);
      assert.equal(await providerOf(), "week-a", "a failure with no compaction routed yet benches nothing");
      await failed({ errorMessage: "Summarization failed: boom", fromExtension: false }, onRouter);
      assert.equal(await providerOf(), "week-a", "an error that says nothing about the plan benches nothing");
      await failed({ errorMessage: compactionError, fromExtension: true }, onRouter);
      assert.equal(await providerOf(), "week-a", "a summary supplied by an extension did not run on the router's model");
      await failed({ errorMessage: compactionError, fromExtension: false }, onPlainModel);
      assert.equal(await providerOf(), "week-a", "a compaction on a plain model never reached the router");
      await failed({ errorMessage: compactionError, fromExtension: false }, onRouter);
      assert.equal(await providerOf(), "week-b");
      now = Date.UTC(2026, 11, 11, 18, 0);
      assert.equal(await providerOf(), "week-b", "still spent an hour before the reset");
      now = Date.UTC(2026, 11, 11, 19, 1);
      assert.equal(await providerOf(), "week-a", "back after the reset");
    });
  } finally {
    now = saved;
  }
});

test("a truncated compaction tries another model without benching the plan", async () => {
  const refs = ["length-a/one", "length-a/two"];
  for (const ref of refs) models[ref] = { provider: "length-a", id: ref.split("/")[1], input: ["text"] };
  const config = join(dir, "length-config.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { light: [refs[0]], standard: [refs[1]], heavy: [refs[1]] } } }));
  const failed = handlers.session_compact_failed as (event: unknown, ctx: unknown) => Promise<void>;
  const direct = async () => {
    const signal = new AbortController().signal;
    await handlers.session_before_compact({ signal });
    return (await def.route(req({ reason: "direct", signal }), makeCtx().ctx)).model.id;
  };
  const errorMessage = "Auto-compaction failed: Summarization failed: generation hit the token cap and the summary is incomplete";
  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    assert.equal(await direct(), "one");
    const notices: string[] = [];
    await failed({ errorMessage, fromExtension: false }, {
      model: { provider: "auto" }, hasUI: true, ui: { notify: (message: string) => notices.push(message) },
    });
    assert.equal(notices[0], "Compaction summary hit the token limit. Run /compact to retry, using another model if available.");
    assert.equal((await def.route(req({ reason: "direct" }), makeCtx().ctx)).model.id, "one", "unrelated direct calls keep their normal model");
    const compactSignal = new AbortController().signal;
    await handlers.session_before_compact({ signal: compactSignal });
    assert.equal((await def.route(req({ reason: "direct", signal: new AbortController().signal }), makeCtx().ctx)).model.id, "one", "another signal is not compaction");
    const compactCtx = makeCtx().ctx;
    compactCtx.hasUI = true;
    compactCtx.ui = { notify: (message: string) => notices.push(message) };
    assert.equal((await def.route(req({ reason: "direct", signal: compactSignal }), compactCtx)).model.id, "two");
    assert.match(notices.pop()!, /length-a\/two \(compaction, previous summary hit token limit\)/);
    assert.equal((await def.route(req({ reason: "user" }), makeCtx().ctx)).model.id, "two");
    await failed({ errorMessage, fromExtension: false }, {
      model: { provider: "auto" }, hasUI: true, ui: { notify: (message: string) => notices.push(message) },
    });
    assert.equal(notices[1], notices[0], "the warning does not promise a model that is unavailable");
    assert.equal(await direct(), "one", "all models failed, so routing remains possible");
    await handlers.session_compact({});
    assert.equal(await direct(), "one", "a successful compaction clears session failures");
    await handlers.session_switch({});
    await failed({ errorMessage, fromExtension: false }, { model: { provider: "auto" } });
    assert.equal(await direct(), "one", "a new session does not attribute an old direct request");
    await failed({ errorMessage, fromExtension: false }, { model: { provider: "auto" } });
    assert.equal(await direct(), "two");
    await failed({ errorMessage: "rate limit", fromExtension: false }, { model: { provider: "auto" } });
    assert.equal(await direct(), "one", "a rate-limited alternative does not hide the original model");
    await handlers.session_compact({});
  });
});

test("a spent monthly plan is skipped for hours, so the run continues on the other plan", async () => {
  const config = join(dir, "monthly.json");
  writeFileSync(
    config,
    JSON.stringify({
      plans: { "opencode-go": "month" },
      router: { tiers: { standard: ["opencode-go/kimi-k3.1-pro", "claude-bridge/claude-sonnet-5-6"] } },
    }),
  );
  process.env.PI_AUTO_ROUTER_CONFIG = config;
  try {
    const ctx = makeCtx().ctx;
    assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "kimi-k3.1-pro");
    // A real turn routes before it ends, so the window is known by the time the error arrives.
    await handlers.turn_end({
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "usage limit reached",
        provider: "opencode-go",
        model: "kimi-k3.1-pro",
      },
    });
    const spent: Record<string, number> = JSON.parse(readFileSync(process.env.PI_AUTO_ROUTER_STATE!, "utf8"));
    assert.ok(Object.entries(spent).some(([key, until]) => key.endsWith(":opencode-go") && until > 0), "the bench is written to disk");
    assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "claude-sonnet-5-6");
    now += 5 * 60 * 60_000;
    assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "claude-sonnet-5-6");
    now += 2 * 60 * 60_000;
    assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "kimi-k3.1-pro");
  } finally {
    process.env.PI_AUTO_ROUTER_CONFIG = baseConfig;
  }
});

// A separate process shares this test's profile, state file and config, so it behaves like a restart or a subagent.
const extensionPath = join(import.meta.dirname, "..", "..", "extensions", "session", "auto-router.ts");
const probeScript = (() => {
  const file = join(dir, "state-probe.ts");
  const extension = extensionPath;
  writeFileSync(
    file,
    [
      `const m = await import(${JSON.stringify(extension)});`,
      `const defs: Record<string, any> = {};`,
      `const handlers: Record<string, any> = {};`,
      `m.default({`,
      `  registerVirtualModel: (d: any) => (defs[d.id] = d),`,
      `  on: (event: string, handler: any) => (handlers[event] = handler),`,
      `  registerCommand: () => {},`,
      `});`,
      `const config = m.loadConfig(process.env.PI_AUTO_ROUTER_CONFIG);`,
      `const router = config.routers.get("router") ?? { tiers: {}, vision: [] };`,
      `const refs = [...new Set([...Object.values(router.tiers).flat(), ...router.vision])] as string[];`,
      `const models: Record<string, any> = Object.fromEntries(`,
      `  refs.map((ref) => [ref, { provider: ref.split("/")[0], id: ref.slice(ref.indexOf("/") + 1), input: ["text"] }]),`,
      `);`,
      `const ctx = { modelRegistry: {`,
      `  find: (p: string, i: string) => models[p + "/" + i],`,
      `  hasConfiguredAuth: () => true,`,
      `  getProviderAuthStatus: () => ({ configured: false }),`,
      `  findOfType: () => undefined,`,
      `  classify: async () => ({ stopReason: "stop", answers: {} }),`,
      `} };`,
      `const r = await defs.router.route(`,
      `  { thinkingLevel: "medium", reason: "user", messages: [{ role: "user", content: "hi" }] },`,
      `  ctx,`,
      `);`,
      `console.log(r.model.provider + "/" + r.model.id);`,
      `if (process.env.PI_PROBE_ERROR) {`,
      `  await handlers.turn_end({ message: { role: "assistant", stopReason: "error",`,
      `    errorMessage: process.env.PI_PROBE_ERROR, provider: r.model.provider, model: r.model.id } });`,
      `}`,
    ].join("\n"),
  );
  return file;
})();
const runProbe = (config: string, state: string, error?: string) =>
  execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", probeScript], {
    env: {
      ...process.env,
      PI_AUTO_ROUTER_CONFIG: config,
      PI_AUTO_ROUTER_STATE: state,
      ...(error ? { PI_PROBE_ERROR: error } : {}),
    },
    encoding: "utf8",
  }).trim();

test("a bench survives a Pi restart", () => {
  const config = join(dir, "restart-config.json");
  writeFileSync(
    config,
    JSON.stringify({
      plans: { "opencode-go": "month" },
      router: { tiers: { standard: ["opencode-go/kimi-k3.1-pro", "claude-bridge/claude-sonnet-5-6"] } },
    }),
  );
  const state = join(dir, "restart-state.json");
  assert.equal(runProbe(config, state, "usage limit reached"), "opencode-go/kimi-k3.1-pro");
  // A restart forgets the in-memory map, so a spent monthly plan would be tried again and waste a turn.
  assert.equal(runProbe(config, state), "claude-bridge/claude-sonnet-5-6");
});

test("plans: bad values are rejected with the provider named", () => {
  const bad = join(dir, "bad-plans.json");
  for (const [plans, pattern] of [
    [{ "opencode-go": "monthly" }, /plans\.opencode-go must be one of 5h, day, month/],
    [{ "opencode-go": 30 }, /plans\.opencode-go must be one of/],
    [[], /plans must be an object/],
    ["month", /plans must be an object/],
  ] as const) {
    writeFileSync(bad, JSON.stringify({ plans }));
    assert.throws(() => loadConfig(bad), pattern);
  }
  const ok = join(dir, "ok-plans.json");
  writeFileSync(ok, JSON.stringify({ plans: { "opencode-go": "month", "claude-bridge": "5h" } }));
  assert.deepEqual([...loadConfig(ok).plans], [["opencode-go", "month"], ["claude-bridge", "5h"]]);
});

// These three tests use providers no other test touches, so a bench left by another test cannot change the answer.
models["probe-fast/fast-1"] = { provider: "probe-fast", id: "fast-1", input: ["text"] };
models["probe-slow/slow-1"] = { provider: "probe-slow", id: "slow-1", input: ["text"] };
const probeConfig = (path: string) => {
  writeFileSync(
    path,
    JSON.stringify({ router: { tiers: { standard: ["probe-fast/fast-1", "probe-slow/slow-1"] } } }),
  );
  return path;
};
const withEnv = async (name: string, value: string | undefined, body: () => Promise<void>) => {
  const before = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    await body();
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
};

test("a state file that cannot be read does not fail a turn", async () => {
  const asDirectory = join(dir, "state-as-directory");
  mkdirSync(asDirectory, { recursive: true });
  await withEnv("PI_AUTO_ROUTER_CONFIG", probeConfig(join(dir, "probe-a.json")), async () => {
    await withEnv("PI_AUTO_ROUTER_STATE", asDirectory, async () => {
      const r = await def.route(req({ reason: "user" }), makeCtx().ctx);
      assert.equal(r.model.id, "fast-1");
    });
  });
});

test("a corrupt state file does not fail a turn", async () => {
  const corrupt = join(dir, "corrupt-state.json");
  writeFileSync(corrupt, "{ half a file");
  await withEnv("PI_AUTO_ROUTER_CONFIG", probeConfig(join(dir, "probe-b.json")), async () => {
    await withEnv("PI_AUTO_ROUTER_STATE", corrupt, async () => {
      const r = await def.route(req({ reason: "user" }), makeCtx().ctx);
      assert.equal(r.model.id, "fast-1");
    });
  });
});

test("a bench written by another process is picked up on the next turn", async () => {
  const shared = join(dir, "shared-state.json");
  writeFileSync(shared, "{}");
  const config = probeConfig(join(dir, "probe-c.json"));
  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await withEnv("PI_AUTO_ROUTER_STATE", shared, async () => {
      const ctx = makeCtx().ctx;
      assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "fast-1");
      // A subagent benches the whole plan of one provider while this process is running.
      assert.equal(runProbe(config, shared, "429: Go usage limit exceeded"), "probe-fast/fast-1");
      assert.equal((await def.route(req({ reason: "user" }), ctx)).model.id, "slow-1");
    });
  });
});

test("sessions writing at the same time keep every cooldown", async () => {
  const shared = join(dir, "concurrent-state.json");
  writeFileSync(shared, "{}");
  const script = join(dir, "concurrent-probe.ts");
  writeFileSync(
    script,
    [
      `const m = await import(${JSON.stringify(extensionPath)});`,
      `const handlers: Record<string, any> = {};`,
      `m.default({ registerVirtualModel: () => {}, on: (e: string, h: any) => (handlers[e] = h), registerCommand: () => {} });`,
      `for (let i = 0; i < Number(process.env.PI_PROBE_WRITES); i++) {`,
      `  await handlers.turn_end({ message: { role: "assistant", stopReason: "error",`,
      `    provider: process.env.PI_PROBE_PREFIX + "-" + i, model: "m", errorMessage: "429 rate limit" } });`,
      `}`,
    ].join("\n"),
  );
  const prefixes = ["a", "b", "c", "d"];
  const writes = 25;
  const run = promisify(execFile);
  await Promise.all(
    prefixes.map((prefix) =>
      run(process.execPath, ["--experimental-strip-types", "--no-warnings", script], {
        env: { ...process.env, PI_AUTO_ROUTER_STATE: shared, PI_PROBE_WRITES: String(writes), PI_PROBE_PREFIX: prefix },
      }),
    ),
  );
  // Without the lock, concurrent read-merge-write loses most of these entries.
  const written = Object.keys(JSON.parse(readFileSync(shared, "utf8")));
  for (const prefix of prefixes) {
    for (let i = 0; i < writes; i++) {
      assert.ok(written.some((key) => key.endsWith(`:${prefix}-${i}/m`)), `lost ${prefix}-${i}`);
    }
  }
});

test("cooldowns follow the Pi profile and account that made the failed request", async () => {
  const profileA = join(dir, "bench-profile-a");
  const profileB = join(dir, "bench-profile-b");
  mkdirSync(profileA);
  mkdirSync(profileB);
  const auth = (profile: string, accountId: string, access: string) => {
    writeFileSync(join(profile, "auth.json"), JSON.stringify({ "openai-codex": { access, accountId } }));
  };
  auth(profileA, "a", "a-old-token");
  auth(profileB, "a", "a-other-profile-token");

  const openAI = { provider: "openai-codex", id: "bench-test", input: ["text"] };
  const config = join(dir, "bench-openai.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { standard: ["openai-codex/bench-test", "opencode-go/kimi-k3.1-pro"] } } }));
  const { ctx } = makeCtx();
  const find = ctx.modelRegistry.find;
  ctx.modelRegistry.find = (provider: string, id: string) => provider === openAI.provider && id === openAI.id ? openAI : find(provider, id);
  const pick = () => def.route(req({ reason: "user" }), ctx).then((result) => result.model);

  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await withEnv("PI_AUTO_ROUTER_STATE", undefined, async () => {
      await withEnv("PI_CODING_AGENT_DIR", profileA, async () => {
        assert.equal(await pick(), openAI);
        auth(profileA, "b", "b-token");
        await handlers.turn_end({ message: {
          role: "assistant", stopReason: "error", provider: openAI.provider, model: openAI.id, errorMessage: "insufficient_quota",
        } });
        const retry = await def.route(req({ reason: "retry", failed: { model: openAI, message: { errorMessage: "insufficient_quota" } } }), ctx);
        assert.equal(retry.model, openAI);
        assert.equal(await pick(), openAI);
        auth(profileA, "a", "a-new-token");
        assert.equal(await pick(), kimi);
      });
      await withEnv("PI_CODING_AGENT_DIR", profileB, async () => assert.equal(await pick(), openAI));
      await withEnv("PI_CODING_AGENT_DIR", profileA, async () => assert.equal(await pick(), kimi));
    });
  });
});

test("a later turn does not blame the account that answered an earlier turn", async () => {
  const profile = join(dir, "stale-attribution-profile");
  mkdirSync(profile);
  const auth = (accountId: string) =>
    writeFileSync(join(profile, "auth.json"), JSON.stringify({ "openai-codex": { access: "token", accountId } }));
  const openAI = { provider: "openai-codex", id: "stale-test", input: ["text"] };
  const config = join(dir, "stale-attribution.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { standard: ["openai-codex/stale-test", "opencode-go/kimi-k3.1-pro"] } } }));
  const { ctx } = makeCtx();
  const find = ctx.modelRegistry.find;
  ctx.modelRegistry.find = (provider: string, id: string) => provider === openAI.provider && id === openAI.id ? openAI : find(provider, id);
  const pick = () => def.route(req({ reason: "user" }), ctx).then((result) => result.model);

  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await withEnv("PI_CODING_AGENT_DIR", profile, async () => {
      auth("a");
      assert.equal(await pick(), openAI);
      auth("b");
      (handlers.turn_start as () => void)();
      await handlers.turn_end({ message: {
        role: "assistant", stopReason: "error", provider: openAI.provider, model: openAI.id, errorMessage: "insufficient_quota",
      } });
      assert.equal(await pick(), kimi, "account B is the one that ran out");
      auth("a");
      assert.equal(await pick(), openAI, "account A is still healthy");
    });
  });
});

test("a retry after the model is picked by hand blames the account that ran it", async () => {
  const profile = join(dir, "manual-retry-profile");
  mkdirSync(profile);
  const auth = (accountId: string) =>
    writeFileSync(join(profile, "auth.json"), JSON.stringify({ "openai-codex": { access: "token", accountId } }));
  const openAI = { provider: "openai-codex", id: "manual-retry", input: ["text"] };
  const config = join(dir, "manual-retry.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { standard: ["openai-codex/manual-retry", "opencode-go/kimi-k3.1-pro"] } } }));
  const { ctx } = makeCtx();
  const find = ctx.modelRegistry.find;
  ctx.modelRegistry.find = (provider: string, id: string) => provider === openAI.provider && id === openAI.id ? openAI : find(provider, id);
  const pick = () => def.route(req({ reason: "user" }), ctx).then((result) => result.model);

  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await withEnv("PI_CODING_AGENT_DIR", profile, async () => {
      auth("a");
      assert.equal(await pick(), openAI);
      auth("b");
      (handlers.turn_start as () => void)();
      const retry = await def.route(
        req({ reason: "retry", failed: { model: openAI, message: { errorMessage: "429 rate limit" } } }),
        ctx,
      );
      assert.equal(retry.model, kimi, "account B ran the failing request");
      assert.equal(await pick(), kimi);
      auth("a");
      assert.equal(await pick(), openAI, "account A never failed");
    });
  });
});

test("profiles that share an explicit state file still keep separate cooldowns", async () => {
  const profileA = join(dir, "shared-state-profile-a");
  const profileB = join(dir, "shared-state-profile-b");
  mkdirSync(profileA);
  mkdirSync(profileB);
  const shared = join(dir, "shared-override-state.json");
  writeFileSync(shared, "{}");
  const openAI = { provider: "openai-codex", id: "shared-test", input: ["text"] };
  const config = join(dir, "shared-state-config.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { standard: ["openai-codex/shared-test", "opencode-go/kimi-k3.1-pro"] } } }));
  const { ctx } = makeCtx();
  const find = ctx.modelRegistry.find;
  ctx.modelRegistry.find = (provider: string, id: string) => provider === openAI.provider && id === openAI.id ? openAI : find(provider, id);
  const pick = () => def.route(req({ reason: "user" }), ctx).then((result) => result.model);

  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await withEnv("PI_AUTO_ROUTER_STATE", shared, async () => {
      await withEnv("PI_CODING_AGENT_DIR", profileA, async () => {
        assert.equal(await pick(), openAI);
        await handlers.turn_end({ message: {
          role: "assistant", stopReason: "error", provider: openAI.provider, model: openAI.id, errorMessage: "insufficient_quota",
        } });
        assert.equal(await pick(), kimi);
      });
      await withEnv("PI_CODING_AGENT_DIR", profileB, async () => assert.equal(await pick(), openAI));
      await withEnv("PI_CODING_AGENT_DIR", profileA, async () => assert.equal(await pick(), kimi));
    });
  });
});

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

const withFetch = async (claudePercent: number, goPercent: number, body: () => Promise<void>) => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const windows = String(input).includes("anthropic") ? claudeUsage(claudePercent) : goUsage(goPercent);
    return new Response(JSON.stringify(windows), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await body();
  } finally {
    globalThis.fetch = original;
  }
};

// Every quota reading is a fixture for these tests, so the network is never touched.
const withQuota = async (claudePercent: number, goPercent: number, body: () => Promise<void>) => {
  now += 12 * 60 * 60_000; // let a bench left by an earlier test expire
  const auth = join(dir, `auth-${claudePercent}-${goPercent}.json`);
  writeFileSync(auth, JSON.stringify({ anthropic: { access: "token" }, "opencode-go": { key: "key" } }));
  const state = join(dir, `qstate-${claudePercent}-${goPercent}.json`);
  writeFileSync(state, "{}");
  await withEnv("PI_QUOTA_AUTH", auth, async () => {
    await withEnv("PI_AUTO_ROUTER_STATE", state, async () => {
      await withFetch(claudePercent, goPercent, async () => {
        await refreshQuota();
        await body();
      });
    });
  });
};
const quotaPick = () => def.route(req({ reason: "user" }), makeCtx().ctx).then((r) => r.model.id);

test("a plan at its cap is skipped before the turn is wasted on it", async () => {
  await withQuota(96, 10, async () => assert.equal(await quotaPick(), "kimi-k3.1-pro"));
});

test("a new user turn leaves the previous OpenAI model at the quota threshold, but a continuation keeps it", async (t) => {
  const openAI = { provider: "openai-codex", id: "codex-test", input: ["text"] };
  const ref = `${openAI.provider}/${openAI.id}`;
  const config = join(dir, "quota-openai-config.json");
  const auth = join(dir, "quota-openai-auth.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: { standard: [ref, "opencode-go/kimi-k3.1-pro"] } } }));
  writeFileSync(auth, JSON.stringify({ "openai-codex": { access: "token", accountId: "account" }, "opencode-go": { key: "key" } }));
  now += 12 * 60 * 60_000;
  let used = 84;
  t.mock.method(globalThis, "fetch", async (url: string) => Response.json(url.startsWith("https://chatgpt.com/")
    ? { rate_limit: { primary_window: { used_percent: used } } }
    : goUsage(10)));
  const { ctx } = makeCtx({ configured: ["typesafe"] });
  const find = ctx.modelRegistry.find;
  ctx.modelRegistry.find = (provider: string, id: string) => `${provider}/${id}` === ref ? openAI : find(provider, id);
  const state = { tier: "standard", model: ref };
  const route = (reason: string) => def.route(req({ reason, state, previous: { model: openAI } }), ctx);
  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await withEnv("PI_QUOTA_AUTH", auth, async () => {
      await refreshQuota();
      assert.equal((await route("user")).model, openAI);
      for (used of [85, 96]) {
        await refreshQuota();
        assert.equal((await route("user")).model, kimi);
        assert.equal((await route("continuation")).model, openAI);
      }
      const classify = ctx.modelRegistry.classify;
      ctx.modelRegistry.classify = async (...args: unknown[]) => {
        writeFileSync(auth, JSON.stringify({ "openai-codex": { access: "new-token", accountId: "new-account" }, "opencode-go": { key: "key" } }));
        used = 10;
        return classify(...args);
      };
      assert.equal((await route("user")).model, openAI);
      await refreshQuota();
    });
  });
});

test("the router keeps the previous model if the fallback shares the same quota", async () => {
  const config = join(dir, "quota-claude-aliases.json");
  writeFileSync(config, JSON.stringify({ router: { tiers: {
    standard: ["anthropic/claude-sonnet-5-6", "claude-bridge/claude-sonnet-5-6"],
  } } }));
  const previous = models["claude-bridge/claude-sonnet-5-6"];
  const alias = { ...previous, provider: "anthropic" };
  const { ctx } = makeCtx();
  ctx.modelRegistry.hasConfiguredAuth = (model: typeof previous) => model.provider === previous.provider || model.provider === alias.provider;
  const find = ctx.modelRegistry.find;
  ctx.modelRegistry.find = (provider: string, id: string) => provider === alias.provider && id === alias.id ? alias : find(provider, id);
  await withEnv("PI_AUTO_ROUTER_CONFIG", config, async () => {
    await withQuota(96, 10, async () => {
      const result = await def.route(req({ reason: "user", previous: { model: previous } }), ctx);
      assert.equal(result.model, previous);
    });
  });
});

test("a plan past the soft line hands the turn to the other plan", async () => {
  await withQuota(90, 10, async () => assert.equal(await quotaPick(), "kimi-k3.1-pro"));
});

test("at exactly the soft line the other plan takes the turn", async () => {
  await withQuota(85, 10, async () => assert.equal(await quotaPick(), "kimi-k3.1-pro"));
});

test("one step below the soft line keeps the configured order", async () => {
  await withQuota(84.99, 10, async () => assert.equal(await quotaPick(), "claude-sonnet-5-6"));
});

test("while both plans are healthy the configured order still decides", async () => {
  await withQuota(40, 10, async () => assert.equal(await quotaPick(), "claude-sonnet-5-6"));
});

test("when every plan is at its cap the turn still runs, on the plan with more room", async () => {
  await withQuota(99, 97, async () => assert.equal(await quotaPick(), "kimi-k3.1-pro"));
});

test("an unreadable plan is not pushed behind a healthy one", async () => {
  // Claude's token is expired, so its usage is unknown: the configured order must survive.
  now += 12 * 60 * 60_000;
  const auth = join(dir, "expired-auth.json");
  writeFileSync(auth, JSON.stringify({ anthropic: { access: "token", expires: 1 }, "opencode-go": { key: "key" } }));
  await withEnv("PI_QUOTA_AUTH", auth, async () => {
    await withFetch(0, 5, async () => {
      await refreshQuota();
      assert.equal(await quotaPick(), "claude-sonnet-5-6");
    });
  });
});

test("/quota reports every plan it can read", async () => {
  await withQuota(96, 42, async () => {
    const notices: string[] = [];
    await commands.quota.handler("", { ui: { notify: (message: string) => notices.push(message) } });
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Claude: 5h 96%/);
    assert.match(notices[0], /OpenCode Go: 5h 42%/);
  });
});

test("upgradeRefs moves each entry to the newest model of its provider and family", () => {
  const available = [
    "claude-bridge/claude-haiku-5-5",
    "claude-bridge/claude-haiku-4-5-20251001",
    "claude-bridge/claude-sonnet-5-6",
    "claude-bridge/claude-opus-5-5",
    "opencode-go/claude-sonnet-5-6",
    "opencode-go/kimi-k3.1-pro",
    "openai-codex/gpt-6.1-luna",
    "openai-codex/gpt-6.1-terra",
    "x/claude-sonnet-6",
    "x/claude-sonnet-7-2026-01-01",
    "x/gpt-oss-20b",
    "x/gpt-oss-120b",
    "y/deepseek-v4.1-flash",
    "y/deepseek-v4-flash-0731",
    "y/gemini-pro-preview-05-06",
    "y/llama-3-70b",
    "y/llama-3.1-70b",
    "y/moonshot-v1-8k",
    "y/moonshot-v1-128k",
    "y/model-v2-128k",
    "y/model-v2-129k",
  ];
  const cases: [string[], string[]][] = [
    [["claude-bridge/claude-haiku-4-5"], ["claude-bridge/claude-haiku-5-5"]],
    [["claude-bridge/claude-sonnet-5-5", "opencode-go/kimi-k3.1-pro"], ["claude-bridge/claude-sonnet-5-6", "opencode-go/kimi-k3.1-pro"]],
    [["openai-codex/gpt-6-luna"], ["openai-codex/gpt-6.1-luna"]],
    [["claude-bridge/claude-opus-5-5", "claude-bridge/claude-opus-5-5"], ["claude-bridge/claude-opus-5-5"]],
    [["x/claude-sonnet-5-6"], ["x/claude-sonnet-6"]],
    [["x/gpt-oss-20b"], ["x/gpt-oss-20b"]],
    // A release date is neither a version nor a target.
    [["y/deepseek-v4.1-flash"], ["y/deepseek-v4.1-flash"]],
    [["y/deepseek-v4-flash-0731"], ["y/deepseek-v4.1-flash"]],
    [["y/gemini-2.5-pro-preview"], ["y/gemini-2.5-pro-preview"]],
    // A model size is not a version number either.
    [["y/llama-3.1-70b"], ["y/llama-3.1-70b"]],
    [["y/llama-3-70b"], ["y/llama-3.1-70b"]],
    [["y/moonshot-v1-8k"], ["y/moonshot-v1-8k"]],
    [["y/model-v1-128k"], ["y/model-v2-128k"]],
    [["y/model-v1-129k"], ["y/model-v2-129k"]],
    [[], []],
  ];
  for (const [refs, want] of cases) assert.deepEqual(upgradeRefs(refs, available), want, refs.join());
});

test("/router-upgrade rewrites only the tiers that changed and keeps the rest of the file", async () => {
  const file = join(dir, "upgrade.json");
  writeFileSync(
    file,
    JSON.stringify({
      classifiers: ["typesafe/jev-latest"],
      router: { tiers: { light: ["claude-bridge/claude-haiku-4-5"], standard: ["claude-bridge/claude-sonnet-5-6"] }, vision: ["claude-bridge/claude-haiku-4-5"] },
    }),
  );
  const link = join(dir, "upgrade-link.json");
  symlinkSync(file, link);
  const notices: string[] = [];
  const asked: string[] = [];
  let accept = false;
  let whileAsking = () => {};
  const ctx = {
    ui: {
      notify: (message: string) => notices.push(message),
      confirm: async (_title: string, message: string) => {
        asked.push(message);
        whileAsking();
        return accept;
      },
    },
    modelRegistry: {
      getAvailable: () =>
        ["claude-bridge/claude-haiku-5-5", "claude-bridge/claude-sonnet-5-6"].map((ref) => {
          const [provider, id] = ref.split("/");
          return { provider, id, input: ["text"] };
        }),
    },
  };
  await withEnv("PI_AUTO_ROUTER_CONFIG", link, async () => {
    const before = readFileSync(file, "utf8");
    await commands["router-upgrade"].handler("", ctx);
    assert.equal(readFileSync(file, "utf8"), before, "a declined upgrade writes nothing");
    assert.equal(notices.at(-1), "Auto router: the config was not changed");
    assert.match(asked[0], /router light: claude-bridge\/claude-haiku-4-5 -> claude-bridge\/claude-haiku-5-5/);
    accept = true;
    // An edit made while the dialog is open must survive the write.
    whileAsking = () => writeFileSync(file, JSON.stringify({ ...JSON.parse(before), classifiers: ["typesafe/other"] }));
    await commands["router-upgrade"].handler("", ctx);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
      classifiers: ["typesafe/other"],
      router: { tiers: { light: ["claude-bridge/claude-haiku-5-5"], standard: ["claude-bridge/claude-sonnet-5-6"] }, vision: ["claude-bridge/claude-haiku-5-5"] },
    });
    assert.ok(lstatSync(link).isSymbolicLink(), "the config link survives the rewrite");
    assert.match(notices.at(-1) ?? "", /router light: claude-bridge\/claude-haiku-4-5 -> claude-bridge\/claude-haiku-5-5/);
    await commands["router-upgrade"].handler("", ctx);
  });
  assert.equal(notices.at(-1), "Auto router: every tier already uses the newest installed models");
});
