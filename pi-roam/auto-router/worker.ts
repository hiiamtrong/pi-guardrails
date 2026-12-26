// The router on a session's worker: a virtual model's request goes to a real model through the provider reference the
// session's agents already hold, so taking Use back from a provider takes it from the router too.
import { BACKGROUND_CONTEXT, type Context, contribute, defineFacet, type Provider, uuidv7, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ModelProvider, type ModelId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import {
  type AnyModel,
  type AssistantMessageEvent,
  CompactionTask,
  type ConversationId,
  clampThinkingLevel,
  GenerationTask,
  hook,
  isModelType,
  lazyStream,
  mergeHeaders,
  normalizeContext,
  ProviderDoc,
  type SimpleStreamOptions,
  WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import { HeldThings, type InterfaceHeld, SessionHarness, thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { loadConfig, splitRef } from "./config.ts";
import { RouterKind, RouterNotice } from "./contract.ts";
import { fileCooldowns } from "./cooldowns.ts";
import { routerPlugin } from "./plugin.ts";
import { hasQuota, Quotas } from "./quota.ts";
import { CHAT_INSTRUCTIONS, parseTier, TIER_QUESTION } from "./tier-question.ts";
import { providerTypeOf, Router, type RouterHost } from "./router.ts";

type Held = InterfaceHeld<typeof ModelProvider>;
// Each one tried delays the answer: a classifier model takes a fraction of a second, a chat model up to several.
const CLASSIFIER_TIMEOUT_MS = 3_000;
const CHAT_CLASSIFIER_TIMEOUT_MS = 10_000;
// One that timed out is not waited for again at every message.
const SLOW_CLASSIFIER_REST_MS = 10 * 60_000;

export default defineFacet((host, self) => {
  contribute(host, routerPlugin.id("worker"), (object) => {
    const holding = object.registry(HeldThings);
    const code = object.registry(ModelProviderCode);
    const runtime = object.registry(WorkerRuntime);
    const harness = object.registry(SessionHarness);
    const cooldowns = fileCooldowns();
    /** Which conversation each provider session is: a request names only the latter. */
    const conversations = new Map<string, ConversationId>();

    /** The providers the agents may Use now, nearest first, without the router itself. */
    const providers = (): Held[] => {
      const found = new Map<string, Held>();
      for (const list of holding.value?.things.values() ?? [])
        for (const held of list)
          if (held.implements === ModelProvider.name && held.kind !== RouterKind.name && held.granted.has("use"))
            found.set(held.thing, held as unknown as Held);
      return [...found.values()].sort((a, b) => b.depth - a.depth);
    };
    const contextOf = (signal: AbortSignal | undefined) =>
      signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;

    const definitionOf = async (held: Held, model: string, signal: AbortSignal | undefined): Promise<AnyModel> => {
      const workspace = holding.value!.here.info.value.workspace;
      return (await runtime.value.host.root(async (ctx) => {
        const models = await ctx.get(SessionModels, { workspace, agents: "own" });
        return models.definition!({ provider: held.thing, model: model as ModelId }, ctx);
      }, contextOf(signal))) as AnyModel;
    };
    const lookup = async (ref: string, signal: AbortSignal | undefined) => {
      const [provider, id] = splitRef(ref);
      const type = providerTypeOf(provider);
      for (const held of providers()) {
        if (held.thing !== provider && held.ref.info.value.providerType !== type) continue;
        if (held.ref.info.value.status !== "signedIn") continue;
        // Several sign-ins of one provider: the next one may offer the model.
        const model = await definitionOf(held, id, signal).catch(() => undefined);
        if (model) return { held, model };
      }
      return undefined;
    };
    /** The provider's request code and one request's auth, from its own reference. */
    const open = async (held: Held, model: AnyModel, signal: AbortSignal | undefined) => {
      const entry = code.value.get(held.kind)?.value;
      if (!entry || !held.ref.authorize) throw new Error(`auto-router: ${held.kind} can't take requests here`);
      const [provider, auth] = await Promise.all([entry.load(), held.ref.authorize({}, contextOf(signal))]);
      return { provider, auth, model: { ...model, provider: provider.id, baseUrl: auth.auth.baseUrl ?? model.baseUrl } };
    };

    /**
     * A classifier from pi-ai's own list: Pi Roam lists an OpenRouter sign-in by its account's models, which leaves its
     * classifiers out although the account can call them.
     */
    const shippedClassifier = async (ref: string) => {
      const [provider, id] = splitRef(ref);
      for (const held of providers()) {
        const { providerType, status } = held.ref.info.value;
        if ((held.thing !== provider && providerType !== providerTypeOf(provider)) || status !== "signedIn") continue;
        const shipped = await code.value.get(held.kind)?.value.load();
        const model = shipped?.getAllModels?.().find((each) => each.id === id && isModelType(each, "classifier"));
        if (model) return { held, model };
      }
      return undefined;
    };
    const quotas = new Quotas(() =>
      providers().flatMap((held) => {
        const { providerType: type, method } = held.ref.info.value;
        // An API key has no subscription to read.
        if (!hasQuota(type) || (type !== "opencode-go" && method !== "oauth")) return [];
        const token = async (signal: AbortSignal) => (await held.ref.authorize?.({}, contextOf(signal)))?.auth.apiKey;
        return [{ account: held.thing, type, token }];
      }),
    );

    const upstreams: RouterHost = {
      quota: () => quotas.snapshot(),
      refreshQuota: () => quotas.refresh(),
      offered: async (names) => {
        const workspace = holding.value!.here.info.value.workspace;
        const rows = await runtime.value.host.root(async (ctx) => {
          const models = await ctx.get(SessionModels, { workspace, agents: "own" });
          return models.list!({}, ctx);
        }, BACKGROUND_CONTEXT);
        const held = providers();
        return new Map(
          names.map((name) => {
            const things = new Set(
              held
                .filter(({ thing, ref }) => thing === name || ref.info.value.providerType === providerTypeOf(name))
                .map(({ thing }) => thing),
            );
            return [name, rows.filter((row) => things.has(row.provider)).flatMap((row) => row.models.map(({ model }) => model))];
          }),
        );
      },
      notify: async (sessionId, text, level, to) => {
        const id = sessionId === undefined ? undefined : conversations.get(sessionId);
        const conversation = id === undefined ? undefined : await harness.value?.durable.conversation(id, BACKGROUND_CONTEXT);
        await conversation?.commit(async (tx) => {
          await tx.appendEntry(RouterNotice, conversation.id, { data: { text, level, ...(to === undefined ? {} : { to }) } });
        }, BACKGROUND_CONTEXT);
      },
      find: async (ref, signal) => {
        const found = await lookup(ref, signal);
        if (!found || !isModelType(found.model, "chat")) return undefined;
        const { held, model } = found;
        return {
          model,
          account: held.thing,
          stream: async (context, options) => {
            const { provider, auth, model: sent } = await open(held, model, options?.signal);
            const { apiKey: _router, env, headers, reasoning, maxTokens, ...rest } = options ?? {};
            const level = reasoning === undefined ? undefined : clampThinkingLevel(model, reasoning);
            const authed: SimpleStreamOptions = {
              ...rest,
              ...(level === undefined || level === "off" ? {} : { reasoning: level }),
              ...(maxTokens === undefined ? {} : { maxTokens: Math.min(maxTokens, model.maxTokens) }),
              ...(auth.auth.apiKey === undefined ? {} : { apiKey: auth.auth.apiKey }),
              headers: mergeHeaders(auth.auth.headers, headers) ?? {},
              env: { ...auth.env, ...env },
            };
            return redacted(provider.streamSimple(sent as typeof model, context, authed), secretsOf(auth.auth));
          },
        };
      },
      classify: async (refs, question, signal) => {
        const failed: string[] = [];
        for (const ref of refs) {
          let secrets: Secrets = [];
          let limit = signal;
          const slow = `classifier:${ref}`;
          if (cooldowns.until(slow) > Date.now()) {
            failed.push(`${ref}: resting after a timeout`);
            continue;
          }
          const timedOut = () => {
            cooldowns.rest(slow, Date.now() + SLOW_CLASSIFIER_REST_MS);
            return "timed out";
          };
          try {
            const found = (await lookup(ref, signal)) ?? (await shippedClassifier(ref));
            if (!found) continue;
            const chat = isModelType(found.model, "chat");
            // A plan known to be out would only add its refusal to the wait.
            const resting = Math.max(cooldowns.until(found.held.thing), cooldowns.until(`${found.held.thing}/${found.model.id}`));
            if (chat && resting > Date.now()) {
              failed.push(`${ref}: resting after an error`);
              continue;
            }
            const timeout = AbortSignal.timeout(chat ? CHAT_CLASSIFIER_TIMEOUT_MS : CLASSIFIER_TIMEOUT_MS);
            limit = signal ? AbortSignal.any([timeout, signal]) : timeout;
            const { provider, auth, model } = await open(found.held, found.model, limit);
            secrets = secretsOf(auth.auth);
            const options = { ...auth.auth, env: auth.env ?? {}, signal: limit };
            let error: string | undefined;
            if (isModelType(model, "chat")) {
              const messages = [{ role: "user" as const, content: JSON.stringify(question), timestamp: Date.now() }];
              const context = normalizeContext({ systemPrompt: CHAT_INSTRUCTIONS, messages });
              const said = await provider.streamSimple(model, context, { ...options, cacheRetention: "none" }).result();
              const tiers = parseTier(said.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
              if (said.stopReason === "stop" && tiers) return { tiers };
              error = said.errorMessage ?? "not a tier";
            } else if (isModelType(model, "classifier")) {
              const result = await provider.classify?.(model, { state: question, questions: { tier: TIER_QUESTION } }, options);
              const answer = result?.stopReason === "stop" ? result.answers.tier : undefined;
              if (answer?.type === "choice") return { tiers: answer.probabilities };
              error = result?.errorMessage;
            }
            signal?.throwIfAborted();
            failed.push(`${ref}: ${limit.aborted ? timedOut() : cleaned(error ?? "no answer", secrets).slice(0, 200)}`);
          } catch (error) {
            // Routing without a classifier keeps the tier; a turn never fails on it.
            if (signal?.aborted) throw error;
            failed.push(`${ref}: ${limit?.aborted ? timedOut() : cleaned(String(error), secrets).slice(0, 200)}`);
          }
        }
        return { failed };
      },
    };
    const router = new Router(upstreams, cooldowns);

    /** Learns the conversation's provider session before its request goes out. */
    const learn = async (id: ConversationId, context: Context): Promise<void> => {
      if ([...conversations.values()].includes(id)) return;
      const conversation = await harness.value?.durable.conversation(id, context);
      const session = await conversation?.commit(async (tx) => (await tx.doc(ProviderDoc, id)).sessionId, context);
      if (session !== undefined) conversations.set(session, id);
    };
    const hooks = [
      hook(GenerationTask, {
        beforeRequest: async (_request, api, context) => {
          await learn(api.conversationId, context);
          return undefined;
        },
        // Pi ends a run on a spent plan instead of retrying it: go on once, the next request goes to another model.
        onRunEnd: async (end, api) => {
          if (end.kind !== "unanswered" || end.reason !== "model_error") return;
          const open = harness.value;
          const session = [...conversations].find(([, id]) => id === api.conversationId)?.[0];
          if (!open || session === undefined || !router.takeResume(session)) return;
          const conversation = await open.durable.conversation(api.conversationId, BACKGROUND_CONTEXT);
          const record = await conversation?.commit((tx) => tx.conversation(api.conversationId), BACKGROUND_CONTEXT);
          // A subagent's failure is already its owner's to handle.
          if (record === undefined || record.owner !== undefined) return;
          await open.submit(
            conversationKey(api.conversationId),
            {
              text: "The previous model is unavailable and is now skipped. Answer the user's last request.",
              requestId: uuidv7(),
              author: { kind: "plugin", plugin: routerPlugin.name, name: "Auto router" },
            },
            BACKGROUND_CONTEXT,
          );
        },
      }),
      hook(CompactionTask, {
        beforeCompact: async (_compaction, api, context) => {
          await learn(api.conversationId, context);
          return undefined;
        },
      }),
    ];
    thingHarness(object, RouterKind, () => ({ hooks }));

    const stream: Provider["streamSimple"] = (model, context, options) =>
      lazyStream(model, async () => router.stream(loadConfig(), model.id, context, options), undefined, options?.signal);
    const provider: Provider = {
      id: "auto",
      name: "Auto router",
      auth: {},
      getModels: () => [],
      stream: (model, context, options) => stream(model, context, options as SimpleStreamOptions),
      streamSimple: stream,
    };
    object.contribute(ModelProviderCode, [{ kind: RouterKind.name, load: async () => provider }]);
  });
});

type Secrets = readonly (string | null | undefined)[];
const secretsOf = (auth: { apiKey?: string | undefined; headers?: Record<string, string | null> | undefined }): Secrets => [
  auth.apiKey,
  ...Object.values(auth.headers ?? {}),
];
const cleaned = (text: string, secrets: Secrets): string =>
  secrets.reduce<string>((clean, secret) => (secret && secret.length >= 4 ? clean.replaceAll(secret, "[redacted]") : clean), text);

/** The stream with the request's credentials taken out of an error's text, which the conversation keeps. */
async function* redacted(
  events: AsyncIterable<AssistantMessageEvent>,
  secrets: Secrets,
): AsyncGenerator<AssistantMessageEvent> {
  for await (const event of events) {
    const text = event.type === "error" ? event.error.errorMessage : undefined;
    if (event.type !== "error" || text === undefined) {
      yield event;
      continue;
    }
    yield { ...event, error: { ...event.error, errorMessage: cleaned(text, secrets) } };
  }
}
