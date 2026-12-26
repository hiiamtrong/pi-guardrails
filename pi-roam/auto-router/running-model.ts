// Which real model a conversation on the router runs on, read from what its page already follows.
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { RouterNotice } from "./contract.ts";

/** `provider/model` of the newest switch or answer; `undefined` off the router, or before its first request. */
export function runningModel(view: ConversationView | null | undefined, routers: ReadonlySet<string>): string | undefined {
  const chosen = view?.docs["pi.agent"]?.model as { provider?: string } | null | undefined;
  if (!view || !chosen?.provider || !routers.has(chosen.provider)) return undefined;
  for (const entry of view.entries.toReversed()) {
    // A switch is noted before its answer starts, so it is what runs now.
    if (entry.kind === RouterNotice.kind) {
      const { to } = entry.data as { to?: string };
      if (to) return to;
      continue;
    }
    const message = entry.kind === "pi.assistant" ? entry.model?.[0] : undefined;
    // The router's own answers (/quota) name no real model.
    if (message?.role === "assistant" && message.provider !== "auto") return `${message.provider}/${message.model}`;
  }
  return undefined;
}
