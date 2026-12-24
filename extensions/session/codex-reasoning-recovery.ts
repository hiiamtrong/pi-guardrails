type SelectedModel = { provider: string; api: string } | undefined;
type Message = { role: string; provider?: string; api?: string; model?: string; stopReason?: string; errorMessage?: string };
type ExtensionAPI = {
  on(event: "before_provider_request", handler: (event: { payload: unknown }, ctx: { model: SelectedModel }) => unknown): void;
  on(event: "agent_before_settle", handler: (event: {
    outcome: string;
    entries: unknown[];
    context: {
      llmMessages: Message[];
      contextEntries: { sourceEntry: { id: string }; messages: Message[] }[];
    };
  }, ctx: { model: SelectedModel }) => { continue: true; entries: unknown[] } | undefined): void;
  on(event: "session_start", handler: (event: unknown, ctx: { sessionManager: { getBranch(): { type: string; customType?: string; data?: unknown }[] } }) => void): void;
  on(event: "agent_settled", handler: () => void): void;
};

type InputItem = { type?: string; id?: string; encrypted_content?: string };
type CodexPayload = { model: string; input: InputItem[]; store: false; include: string[] };

function isCodexPayload(payload: unknown): payload is CodexPayload {
  if (!payload || typeof payload !== "object") return false;
  const body = payload as Partial<CodexPayload>;
  return typeof body.model === "string" && body.store === false && Array.isArray(body.input) &&
    Array.isArray(body.include) && body.include.includes("reasoning.encrypted_content");
}

function isToolCall(item: InputItem) {
  return item.type === "function_call" || item.type === "custom_tool_call";
}

function selectionOf(model: SelectedModel) {
  return model && `${model.provider}/${model.api}`;
}

// Tool calls after a reasoning item belong to it, so they lose their ids with it.
function replayedIds(input: InputItem[], named?: string) {
  const at = input.findIndex((item) => item.type === "reasoning" && item.id === named);
  if (!named || at < 0) return [];
  const ids = [named];
  for (const item of input.slice(at + 1)) {
    if (item.type === "reasoning") break;
    if (isToolCall(item) && item.id) ids.push(item.id);
  }
  return ids;
}

const REPLAY_ERROR = /invalid_encrypted_content|reasoning hydration failed|encrypted content (?:for item )?(\S+) could not be verified/i;
// Each recovery costs a failed request; a run that keeps failing on new items cannot be repaired by replaying it.
const MAX_RECOVERIES = 3;
// Saved as a session entry: after a reload the rejected item is still in the transcript, so the strip must come back.
const REPLAY_ENTRY = "codex-reasoning-recovery";

export default function (pi: ExtensionAPI) {
  const ignoredByModel = new Map<string, Set<string>>();
  // Only a request that replays reasoning is recorded, so a compaction summary sent in between does not erase it.
  let lastReplay: { model: string; input: InputItem[] } | undefined;
  let recoveries = 0;
  // The selection that failed. A different selection now means the user changed the model, so the strip is stale.
  let failedSelection: string | undefined;

  const resetAttempt = () => {
    lastReplay = undefined;
    recoveries = 0;
  };
  pi.on("agent_settled", resetAttempt);
  pi.on("session_start", (_event, ctx) => {
    ignoredByModel.clear();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== REPLAY_ENTRY) continue;
      const { model, ids } = entry.data as { model: string; ids: string[] };
      ignoredByModel.set(model, new Set([...ignoredByModel.get(model) ?? [], ...ids]));
    }
    failedSelection = undefined;
    resetAttempt();
  });

  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (failedSelection && selectionOf(ctx.model) !== failedSelection) {
      ignoredByModel.clear();
      failedSelection = undefined;
    }
    if (!isCodexPayload(payload)) return;
    const ignored = ignoredByModel.get(payload.model);
    const input = ignored ? payload.input.flatMap<InputItem>((item) => {
      if (!item.id || !ignored.has(item.id)) return [item];
      if (item.type === "reasoning") return [];
      if (!isToolCall(item)) return [item];
      const call = { ...item };
      delete call.id;
      return [call];
    }) : payload.input;

    if (input.some((item) => item.type === "reasoning" && item.encrypted_content && item.id)) {
      lastReplay = { model: payload.model, input };
    }
    if (ignored) return { ...payload, input };
  });

  pi.on("agent_before_settle", ({ outcome, entries, context }, ctx) => {
    if (outcome !== "error" || recoveries >= MAX_RECOVERIES || !lastReplay) return;
    const failed = context.llmMessages.at(-1);
    if (failed?.role !== "assistant" || failed.provider !== "openai-codex" || failed.api !== "openai-codex-responses" ||
        failed.model !== lastReplay.model || failed.stopReason !== "error" || !REPLAY_ERROR.test(failed.errorMessage ?? "")) return;
    const previous = context.llmMessages.at(-2);
    if (previous?.role !== "user" && previous?.role !== "toolResult") return;
    const target = context.contextEntries.find(({ messages }) => messages.includes(failed));
    if (!target) return;
    const named = REPLAY_ERROR.exec(failed.errorMessage ?? "")?.[1];
    const { model, input } = lastReplay;
    const ids = replayedIds(input, named);
    if (!ids.length) return;

    recoveries++;
    failedSelection = selectionOf(ctx.model);
    const merged = new Set([...ignoredByModel.get(model) ?? [], ...ids]);
    ignoredByModel.set(model, merged);
    return { continue: true, entries: [
      ...entries,
      { type: "context_edit", targetId: target.sourceEntry.id, replacement: null },
      { type: "custom", customType: REPLAY_ENTRY, data: { model, ids: [...merged] } },
    ] };
  });
}
