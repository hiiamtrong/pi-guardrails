import { createHash } from "node:crypto";

type Item = { type?: string; call_id?: string; [key: string]: unknown };
type Payload = { model: string; input: Item[]; store: false; include: string[] };
type Model = { provider: string; api: string } | undefined;
type Message = { role: string; provider?: string; api?: string; model?: string; stopReason?: string; errorMessage?: string };
type Recovery = { model: string; id: string; replacement: string };
type Context = { model: Model };
type SessionContext = { sessionManager: { getBranch(): { type: string; customType?: string; data?: unknown }[] } };
type ExtensionAPI = {
  on(event: "before_provider_request", handler: (event: { payload: unknown }, ctx: Context) => unknown): void;
  on(event: "agent_before_settle", handler: (event: {
    outcome: string; entries: unknown[];
    context: { llmMessages: Message[]; contextEntries: { sourceEntry: { id: string }; messages: Message[] }[] };
  }, ctx: Context) => { continue: true; entries: unknown[] } | undefined): void;
  on(event: "session_start" | "session_tree", handler: (event: unknown, ctx: SessionContext) => void): void;
  on(event: "agent_settled", handler: () => void): void;
};

const ENTRY = "codex-tool-recovery";
const ERROR = /^Codex error: No tool call found for function call output with call_id (toolu_[A-Za-z0-9_-]+)\.?\s*$/i;
const FOREIGN_ID = /^toolu_[A-Za-z0-9_-]+$/;
const MAX_RECOVERIES = 3;
const replacementFor = (id: string) => `call_pi_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;

function codexPayload(value: unknown): value is Payload {
  if (!value || typeof value !== "object") return false;
  const body = value as Partial<Payload>;
  return typeof body.model === "string" && body.store === false && Array.isArray(body.input) &&
    Array.isArray(body.include) && body.include.includes("reasoning.encrypted_content");
}

function call(item: Item) { return item.type === "function_call" || item.type === "custom_tool_call"; }
function output(item: Item) { return item.type === "function_call_output" || item.type === "custom_tool_call_output"; }

export default function (pi: ExtensionAPI) {
  const repairs = new Map<string, Recovery>();
  let last: { model: string; input: Item[] } | undefined;
  let attempts = 0;
  const key = (model: string, id: string) => `${model}:${id}`;
  const reset = () => { last = undefined; attempts = 0; };

  pi.on("agent_settled", reset);
  const restore = (_event: unknown, ctx: SessionContext) => {
    repairs.clear();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== ENTRY || !entry.data || typeof entry.data !== "object") continue;
      const saved = entry.data as Partial<Recovery>;
      if (typeof saved.model === "string" && typeof saved.id === "string" && FOREIGN_ID.test(saved.id) &&
          saved.replacement === replacementFor(saved.id)) {
        repairs.set(key(saved.model, saved.id), saved as Recovery);
      }
    }
    reset();
  };
  pi.on("session_start", restore);
  pi.on("session_tree", restore);

  pi.on("before_provider_request", ({ payload }, ctx) => {
    // The selected model can be this package's virtual router rather than the physical Codex model.
    if ((ctx.model?.provider !== "openai-codex" && ctx.model?.provider !== "auto") || !codexPayload(payload)) return;
    const applicable = new Map<string, Recovery>();
    for (const repair of repairs.values()) {
      if (repair.model !== payload.model) continue;
      const calls = payload.input.filter((item) => item?.call_id === repair.id && call(item));
      const outputs = payload.input.filter((item) => item?.call_id === repair.id && output(item));
      if (outputs.length !== 1) continue;
      if (calls.length === 1 && calls[0].id === undefined &&
          (calls[0].type === "function_call" ? "function_call_output" : "custom_tool_call_output") === outputs[0].type &&
          !payload.input.some((item) => item?.call_id === repair.replacement)) {
        applicable.set(repair.id, repair);
      }
    }
    const input = payload.input.flatMap((item) => {
      if (!item || typeof item !== "object" || !item.call_id || (!call(item) && !output(item))) return [item];
      const repair = applicable.get(item.call_id);
      if (!repair) return [item];
      return [{ ...item, call_id: repair.replacement }];
    });
    last = { model: payload.model, input };
    if (applicable.size) return { ...payload, input };
  });

  pi.on("agent_before_settle", ({ outcome, entries, context }, ctx) => {
    if (outcome !== "error" || attempts >= MAX_RECOVERIES || !last ||
        (ctx.model?.provider !== "openai-codex" && ctx.model?.provider !== "auto")) return;
    const failed = context.llmMessages.at(-1);
    if (failed?.role !== "assistant" || failed.provider !== "openai-codex" || failed.api !== "openai-codex-responses" ||
        failed.model !== last.model || failed.stopReason !== "error") return;
    const previous = context.llmMessages.at(-2);
    if (previous?.role !== "user" && previous?.role !== "toolResult") return;
    const id = ERROR.exec(failed.errorMessage ?? "")?.[1];
    if (!id || !FOREIGN_ID.test(id) || repairs.has(key(last.model, id))) return;
    const calls = last.input.filter((item) => item && item.call_id === id && call(item));
    const outputs = last.input.filter((item) => item && item.call_id === id && output(item));
    if (calls.length !== 1 || outputs.length !== 1) return;
    // Foreign calls have no Responses item ID; changing a native call could break its reasoning linkage.
    if (calls[0].id !== undefined ||
        (calls[0].type === "function_call" ? "function_call_output" : "custom_tool_call_output") !== outputs[0].type) return;
    const replacement = replacementFor(id);
    if (last.input.some((item) => item?.call_id === replacement)) return;
    const target = context.contextEntries.find(({ messages }) => messages.includes(failed));
    if (!target) return;
    const repair = { model: last.model, id, replacement };
    repairs.set(key(repair.model, repair.id), repair);
    attempts++;
    return { continue: true, entries: [
      ...entries,
      { type: "context_edit", targetId: target.sourceEntry.id, replacement: null },
      { type: "custom", customType: ENTRY, data: repair },
    ] };
  });
}
