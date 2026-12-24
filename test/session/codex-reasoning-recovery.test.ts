import assert from "node:assert/strict";
import test from "node:test";
import recovery from "../../extensions/session/codex-reasoning-recovery.ts";

const codex = { provider: "openai-codex", api: "openai-codex-responses" };

function load(store: unknown[] = []) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  recovery({ on: (name, handler) => { handlers[name] = handler; } });
  const ctx = { model: codex as { provider: string; api: string } | undefined };
  return {
    ctx,
    before_provider_request: (event: { payload: unknown }) => handlers.before_provider_request(event, ctx),
    agent_before_settle: (event: any) => {
      const result = handlers.agent_before_settle(event, ctx);
      store.push(...(result?.entries ?? []).filter((entry: { type: string }) => entry.type === "custom"));
      return result;
    },
    agent_settled: () => handlers.agent_settled(),
    session_start: (branch: unknown[] = store) =>
      handlers.session_start({ reason: "reload" }, { sessionManager: { getBranch: () => branch } }),
  };
}

const model = "gpt-6.2-sol";
const reasoning = { type: "reasoning", id: "rs_old", encrypted_content: "opaque" };
const call = { type: "function_call", id: "fc_old", call_id: "call_a", name: "read", arguments: "{}" };
const custom = { type: "custom_tool_call", id: "ctc_old", call_id: "call_b", name: "write", input: "example" };
const result = { type: "function_call_output", call_id: "call_a", output: "contents" };
const customResult = { type: "custom_tool_call_output", call_id: "call_b", output: "done" };
const text = { type: "message", role: "assistant", id: "msg_old", content: [] };
const payload = {
  model, store: false, include: ["reasoning.encrypted_content"],
  input: [reasoning, text, call, custom, result, customResult],
};

const rejected = (id: string) => ({ errorMessage: `The encrypted content for item ${id} could not be verified.` });
const contextEdit = { type: "context_edit", targetId: "failed-assistant", replacement: null };
const replayEntry = (ids: string[]) => ({ type: "custom", customType: "codex-reasoning-recovery", data: { model, ids } });
const stripped = [text,
  { type: "function_call", call_id: "call_a", name: "read", arguments: "{}" },
  { type: "custom_tool_call", call_id: "call_b", name: "write", input: "example" },
  result, customResult];

function settle(message: object = {}, previousRole = "toolResult", outcome = "error") {
  const failed = {
    role: "assistant", stopReason: "error", provider: "openai-codex", api: "openai-codex-responses", model,
    errorMessage: "Codex error: The encrypted content for item rs_old could not be verified. Reason: reasoning hydration failed: Encrypted content could not be decrypted or parsed.",
    ...message,
  };
  return {
    outcome,
    entries: [{ type: "custom", customType: "unrelated" }],
    context: {
      llmMessages: [{ role: "system" }, { role: previousRole }, failed],
      contextEntries: [{ sourceEntry: { id: "failed-assistant" }, messages: [failed] }],
    },
  };
}

test("retries by removing failed replay and paired item IDs without rewriting tool calls or transcript", () => {
  const h = load();
  const original = structuredClone(payload);
  const event = settle();
  assert.equal(h.before_provider_request({ payload }), undefined);
  assert.deepEqual(h.agent_before_settle(event), {
    continue: true,
    entries: [...event.entries, contextEdit, replayEntry(["rs_old", "fc_old", "ctc_old"])],
  });
  assert.deepEqual(h.before_provider_request({ payload }), { ...payload, input: stripped });
  assert.deepEqual(payload, original);
});

test("keeps new reasoning across follow-ups and allows three recoveries per run", () => {
  const h = load();
  h.before_provider_request({ payload });
  assert.equal(h.agent_before_settle(settle())?.continue, true);
  const freshReasoning = { ...reasoning, id: "rs_fresh" };
  const freshCall = { ...call, id: "fc_fresh", call_id: "call_fresh" };
  const next = { ...payload, input: [...payload.input, freshReasoning, freshCall] };
  assert.deepEqual(h.before_provider_request({ payload: next }).input.slice(-2), [freshReasoning, freshCall]);
  assert.equal(h.agent_before_settle(settle(rejected("rs_fresh")))?.continue, true);
  assert.equal(h.agent_before_settle(settle(rejected("rs_fresh")))?.continue, true);
  assert.equal(h.agent_before_settle(settle(rejected("rs_fresh"))), undefined);
  h.agent_settled();
  assert.ok(!h.before_provider_request({ payload: next }).input.some((item: { type: string }) => item.type === "reasoning"));
  h.session_start([]);
  assert.equal(h.before_provider_request({ payload: next }), undefined);
});

test("only recovers matching Codex errors with replayed reasoning and a runnable preceding message", () => {
  const h = load();
  h.before_provider_request({ payload });
  for (const event of [
    settle({ provider: "openai" }), settle({ model: "different" }), settle({ api: "other" }),
    settle({ stopReason: "aborted" }), settle({ errorMessage: "rate limit exceeded" }), settle({ errorMessage: "invalid_encrypted_content" }),
    settle({}, "assistant"), settle({}, "system"), settle({}, "toolResult", "aborted"),
  ]) assert.equal(h.agent_before_settle(event), undefined);
  h.before_provider_request({ payload: { ...payload, store: true } });
  assert.equal(h.agent_before_settle(settle())?.continue, true);
});

test("a request without replayed reasoning, such as a compaction summary, keeps the failed request's record", () => {
  const h = load();
  h.before_provider_request({ payload });
  h.before_provider_request({ payload: { ...payload, input: [text] } });
  assert.equal(h.agent_before_settle(settle())?.continue, true);
});

test("drops the strip once the selected model changes", () => {
  const h = load();
  h.before_provider_request({ payload });
  assert.equal(h.agent_before_settle(settle())?.continue, true);
  assert.notEqual(h.before_provider_request({ payload }), undefined);
  h.ctx.model = { provider: "gateway", api: "openai-completions" };
  assert.equal(h.before_provider_request({ payload }), undefined);
  h.ctx.model = codex;
  assert.equal(h.before_provider_request({ payload }), undefined);
});

test("ignores a payload that is absent, not an object, or lacks an input list", () => {
  const h = load();
  for (const value of [null, undefined, 0, "payload", [], { model, store: false, include: ["reasoning.encrypted_content"] }]) {
    assert.equal(h.before_provider_request({ payload: value }), undefined);
  }
  assert.equal(h.agent_before_settle(settle()), undefined);
});

test("an empty input list or include list is not a request to remember", () => {
  const h = load();
  assert.equal(h.before_provider_request({ payload: { ...payload, input: [] } }), undefined);
  assert.equal(h.before_provider_request({ payload: { ...payload, include: [] } }), undefined);
  assert.equal(h.before_provider_request({ payload: { ...payload, include: ["reasoning.summary"] } }), undefined);
  assert.equal(h.before_provider_request({ payload: { ...payload, model: "" } }), undefined);
  assert.equal(h.agent_before_settle(settle()), undefined);
});

test("empty or id-less items are kept and never strip a request", () => {
  const h = load();
  const blank = {};
  const noId = { type: "reasoning", encrypted_content: "opaque" };
  const emptyId = { type: "function_call", id: "", call_id: "call_z", name: "read", arguments: "{}" };
  assert.equal(h.before_provider_request({ payload: { ...payload, input: [blank, noId, emptyId] } }), undefined);
  assert.equal(h.agent_before_settle(settle()), undefined);
  h.before_provider_request({ payload });
  assert.equal(h.agent_before_settle(settle())?.continue, true);
  assert.deepEqual(h.before_provider_request({ payload: { ...payload, input: [blank, noId, emptyId] } }).input, [
    blank, noId, emptyId,
  ]);
});

test("does nothing when the boundary carries no messages or no matching entry", () => {
  const h = load();
  h.before_provider_request({ payload });
  const base = settle();
  assert.equal(h.agent_before_settle({ ...base, context: { llmMessages: [], contextEntries: [] } }), undefined);
  assert.equal(h.agent_before_settle({ ...base, context: { ...base.context, contextEntries: [] } }), undefined);
  assert.deepEqual(h.agent_before_settle({ ...base, entries: [] }), {
    continue: true,
    entries: [contextEdit, replayEntry(["rs_old", "fc_old", "ctc_old"])],
  });
});

test("a recovery survives a reload, and a new session without it starts clean", () => {
  const store: unknown[] = [];
  const before = load(store);
  before.before_provider_request({ payload });
  assert.equal(before.agent_before_settle(settle())?.continue, true);
  const reloaded = load(store);
  reloaded.session_start();
  assert.deepEqual(reloaded.before_provider_request({ payload }), { ...payload, input: stripped });
  const fresh = load(store);
  fresh.session_start([]);
  assert.equal(fresh.before_provider_request({ payload }), undefined);
});

test("drops only the named reasoning item and the tool calls after it, keeping earlier thinking", () => {
  const h = load();
  const first = { type: "reasoning", id: "rs_1", encrypted_content: "opaque" };
  const second = { type: "reasoning", id: "rs_2", encrypted_content: "opaque" };
  const two = { ...payload, input: [first, call, second, custom] };
  h.before_provider_request({ payload: two });
  assert.equal(h.agent_before_settle(settle({ errorMessage: "The encrypted content for item rs_9 could not be verified." })), undefined);
  assert.equal(h.agent_before_settle(settle({ errorMessage: "The encrypted content for item rs_2 could not be verified. Reason: reasoning hydration failed" }))?.continue, true);
  assert.deepEqual(h.before_provider_request({ payload: two }).input, [
    first, call, { type: "custom_tool_call", call_id: "call_b", name: "write", input: "example" },
  ]);
});

test("an error that names no item never matches an id-less reasoning item", () => {
  const h = load();
  h.before_provider_request({ payload: { ...payload, input: [{ type: "reasoning", encrypted_content: "opaque" }, reasoning] } });
  assert.equal(h.agent_before_settle(settle({ errorMessage: "invalid_encrypted_content" })), undefined);
});

test("a malformed input item throws, and Pi sends the original payload, so the earlier record still applies", () => {
  const h = load();
  h.before_provider_request({ payload });
  assert.throws(() => h.before_provider_request({ payload: { ...payload, input: [null] } }), TypeError);
  assert.equal(h.agent_before_settle(settle())?.continue, true);
});
