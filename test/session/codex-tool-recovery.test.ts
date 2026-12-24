import assert from "node:assert/strict";
import test from "node:test";
import recovery from "../../extensions/session/codex-tool-recovery.ts";

const model = "gpt-6.1-terra";
const id = "toolu_01Vh89yfqoJGwpaX3Q5rM8R3";
const codex = { provider: "openai-codex", api: "openai-codex-responses" };
const call = { type: "function_call", call_id: id, name: "bash", arguments: "{}" };
const result = { type: "function_call_output", call_id: id, output: "result" };
const payload = { model, store: false as const, include: ["reasoning.encrypted_content"], input: [call, result] };

function setup(store: any[] = []) {
  const handlers: Record<string, (...args: any[]) => any> = {};
  recovery({ on: (name, handler) => { handlers[name] = handler; } });
  const warnings: string[] = [];
  const ctx = { model: codex as typeof codex | undefined, ui: { notify: (message: string) => warnings.push(message) } };
  return {
    ctx, warnings,
    request: (value: unknown) => handlers.before_provider_request({ payload: value }, ctx),
    settle: (event: any) => {
      const result = handlers.agent_before_settle(event, ctx);
      store.push(...(result?.entries ?? []).filter((entry: any) => entry.type === "custom"));
      return result;
    },
    reload: () => handlers.session_start({}, { sessionManager: { getBranch: () => store } }),
    tree: (branch: unknown[]) => handlers.session_tree({}, { sessionManager: { getBranch: () => branch } }),
    done: () => handlers.agent_settled(),
  };
}

function failure(error = `Codex error: No tool call found for function call output with call_id ${id}.`) {
  const message = { role: "assistant", ...codex, model, stopReason: "error", errorMessage: error };
  return { outcome: "error", entries: [], context: {
    llmMessages: [{ role: "user" }, message],
    contextEntries: [{ sourceEntry: { id: "failed" }, messages: [message] }],
  } };
}

test("retries a rejected foreign call by renaming both IDs without changing the session or output", () => {
  const store: any[] = [];
  const h = setup(store);
  const original = structuredClone(payload);
  assert.equal(h.request(payload), undefined);
  const event = h.settle(failure());
  assert.equal(event.continue, true);
  assert.deepEqual(event.entries[0], { type: "context_edit", targetId: "failed", replacement: null });
  const repaired = h.request(payload);
  assert.match(repaired.input[0].call_id, /^call_pi_[a-f0-9]{32}$/);
  assert.equal(repaired.input[0].call_id, repaired.input[1].call_id);
  assert.equal(repaired.input[1].output, "result");
  assert.deepEqual(payload, original);
  const reloaded = setup(store);
  reloaded.reload();
  assert.deepEqual(reloaded.request(payload), repaired);
  assert.equal(reloaded.request({ ...payload, model: "other" }), undefined);
  assert.equal(h.warnings.length, 0);
});

test("an orphan result is never omitted or retried, after a user or tool result", () => {
  for (const role of ["user", "toolResult"]) {
    const h = setup();
    const orphan = { ...payload, input: [result] };
    h.request(orphan);
    const event = failure();
    event.context.llmMessages[0] = { role };
    assert.equal(h.settle(event), undefined);
    assert.equal(h.request(orphan), undefined);
    assert.deepEqual(orphan.input, [result]);
  }
});

test("changing branches restores only repairs belonging to the selected branch", () => {
  const store: any[] = [];
  const h = setup(store); h.request(payload); h.settle(failure());
  const repaired = h.request(payload);
  h.tree([]);
  assert.equal(h.request(payload), undefined);
  h.tree(store);
  assert.deepEqual(h.request(payload), repaired);
});

test("old orphan-removal records stay ignored across reload and branch changes", () => {
  const oldBranch = [{ type: "custom", customType: "codex-tool-recovery", data: { model, id, replacement: null } }];
  const h = setup(oldBranch);
  const orphan = { ...payload, input: [result] };
  h.reload();
  assert.equal(h.request(orphan), undefined);
  h.tree([]);
  assert.equal(h.request(orphan), undefined);
  h.tree(oldBranch);
  assert.equal(h.request(orphan), undefined);
  assert.deepEqual(orphan.input, [result]);
});

test("a provider that persistently rejects the original ID accepts the repaired pair", () => {
  const h = setup();
  const provider = (body: typeof payload) => {
    const [sentCall, sentResult] = body.input;
    assert.equal(sentCall.call_id, sentResult.call_id);
    if (sentCall.call_id === id) return { error: `Codex error: No tool call found for function call output with call_id ${id}.` };
    return { text: "accepted" };
  };
  assert.ok(provider(payload).error);
  assert.ok(provider(payload).error);
  h.request(payload);
  assert.equal(h.settle(failure(provider(payload).error)).continue, true);
  assert.equal(provider(h.request(payload)).text, "accepted");
  assert.deepEqual(payload.input, [call, result]);
});

test("does not recover safety refusals, unrelated errors, wrong models, duplicate results or native calls", () => {
  for (const [request, error] of [
    [payload, "Codex error: This content was flagged for possible cybersecurity risk."],
    [payload, `Codex error: This content was flagged for possible cybersecurity risk. No tool call found for function call output with call_id ${id}.`],
    [payload, "Codex error: rate limit"],
    [{ ...payload, input: [call, result, result] }, undefined],
    [{ ...payload, input: [{ ...call, id: "fc_native" }, result] }, undefined],
    [{ ...payload, input: [call, { ...result, type: "custom_tool_call_output" }] }, undefined],
  ] as const) {
    const h = setup(); h.request(request);
    assert.equal(h.settle(failure(error)), undefined);
  }
  const h = setup(); h.request(payload);
  const f = failure();
  Object.assign(f.context.llmMessages[1], { model: "other" });
  assert.equal(h.settle(f), undefined);
});

test("rejects native orphan results and invalid persisted repairs", () => {
  const h = setup();
  const native = "call_native";
  h.request({ ...payload, input: [{ ...result, call_id: native }] });
  assert.equal(h.settle(failure(`Codex error: No tool call found for function call output with call_id ${native}.`)), undefined);
  const reloaded = setup([
    { type: "custom", customType: "codex-tool-recovery", data: { model, id: native, replacement: null } },
    { type: "custom", customType: "codex-tool-recovery", data: { model, id, replacement: null } },
    { type: "custom", customType: "codex-tool-recovery", data: { model, id, replacement: "call_forged" } },
  ]);
  reloaded.reload();
  assert.equal(reloaded.request(payload), undefined);
  assert.equal(reloaded.request({ ...payload, input: [{ ...result, call_id: native }] }), undefined);
});

test("does not apply a saved repair when later requests contain duplicates, mismatched types or a collision", () => {
  const store: any[] = [];
  const h = setup(store); h.request(payload); h.settle(failure());
  const replacement = h.request(payload).input[0].call_id;
  const reloaded = setup(store); reloaded.reload();
  for (const input of [
    [call, call, result], [call, result, result], [call, { ...result, type: "custom_tool_call_output" }],
    [call, result, { ...call, call_id: replacement }], [{ ...call, id: "fc_native" }, result],
  ]) assert.equal(reloaded.request({ ...payload, input }), undefined);
});

test("repairs Codex requests routed through a virtual model but not another provider", () => {
  const h = setup();
  h.ctx.model = { provider: "auto", api: "virtual" };
  h.request(payload);
  assert.equal(h.settle(failure()).continue, true);
  assert.match(h.request(payload).input[0].call_id, /^call_pi_/);
  h.ctx.model = { provider: "openai", api: "openai-responses" };
  assert.equal(h.request(payload), undefined);
  assert.equal(h.settle(failure()), undefined);
});

test("does not retry the same error twice and resets the per-run limit after settling", () => {
  const h = setup(); h.request(payload);
  assert.equal(h.settle(failure()).continue, true);
  h.request(payload);
  assert.equal(h.settle(failure()), undefined);
  h.done();
  assert.ok(h.request(payload));
});

test("limits distinct repairs per run and allows another after settling", () => {
  const h = setup();
  for (let i = 0; i < 4; i++) {
    const nextId = `toolu_example${i}`;
    h.request({ ...payload, input: [{ ...call, call_id: nextId }, { ...result, call_id: nextId }] });
    const event = failure(`Codex error: No tool call found for function call output with call_id ${nextId}.`);
    assert.equal(h.settle(event)?.continue, i < 3 ? true : undefined);
  }
  h.done();
  const nextId = "toolu_example3";
  h.request({ ...payload, input: [{ ...call, call_id: nextId }, { ...result, call_id: nextId }] });
  assert.equal(h.settle(failure(`Codex error: No tool call found for function call output with call_id ${nextId}.`))?.continue, true);
});

test("ignores non-Codex and malformed payloads and never acts without the failed entry", () => {
  const h = setup();
  for (const value of [null, {}, { ...payload, store: true }, { ...payload, include: [] }]) assert.equal(h.request(value), undefined);
  assert.equal(h.settle(failure()), undefined);
  h.request(payload);
  const f = failure(); f.context.contextEntries = [];
  assert.equal(h.settle(f), undefined);
});
