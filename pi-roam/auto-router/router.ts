// One request of a virtual model: choose the tier, try its models in order, move on when a plan or model is out.
// Everything about Pi Roam comes in through `RouterHost`, so the tests run this file as it is.
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  isContextOverflow,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext as ModelContext,
} from "@earendil-works/pi-roam/v1/worker";
import { type Config, type Plan, splitRef, TIERS, type Tier } from "./config.ts";
import type { Cooldowns } from "./cooldowns.ts";
import { isTransport, restFor, SHORT_REST_MS, switchReason } from "./policy.ts";
import { type QuotaSnapshot, reportQuota, SOFT_AT, SPENT_AT, utilization } from "./quota.ts";
import { upgradesOf, writeUpgrades } from "./upgrade.ts";

/** A real model the session's agents may use now. */
export type Upstream = {
  readonly model: Model<Api>;
  /** The sign-in it runs on: a spent plan rests everything with this id. */
  readonly account: string;
  stream(context: ModelContext, options: SimpleStreamOptions | undefined): Promise<AsyncIterable<AssistantMessageEvent>>;
};
export type TierQuestion = { prompt: string; earlier_prompts: string[]; current_tier: Tier | null };
export type Classified = { tiers: Record<string, number> } | { failed: readonly string[] };
export type RouterHost = {
  find(ref: string, signal: AbortSignal | undefined): Promise<Upstream | undefined>;
  /** Each tier's probability (`tiers`), or why there is none: each classifier tried with its error, none if not signed in. */
  classify(
    refs: readonly string[],
    question: TierQuestion,
    signal: AbortSignal | undefined,
  ): Promise<Classified>;
  quota(): QuotaSnapshot;
  refreshQuota(): Promise<QuotaSnapshot>;
  /** The model ids each provider named in `providers` offers. */
  offered(providers: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>>;
  /** Shows a line in the conversation; the model never sees it. */
  notify(sessionId: string | undefined, text: string, level: "info" | "warning", to?: string): Promise<void>;
};

type SessionState = {
  turn: number;
  tier: Tier;
  /** The model the last request went to. */
  ref: string | undefined;
  image: boolean;
  /** Why the last request failed, until one succeeds: what a switch is then blamed on. */
  failure?: string | undefined;
  /** The run may be continued once on another model (`takeResume`). */
  resumable?: boolean;
  /** The next message only continues a failed run: it keeps the tier and explains the switch with this. */
  resuming?: string | undefined;
};
type Found = { ref: string; upstream: Upstream; until: number };

const DOWNGRADE_MIN_PROBABILITY = 0.8;
const RESUME_BUDGET_MS = 60_000;
const MAX_SESSIONS = 200;

const SENDER = /^\s*<sender\b[^>]*\/>\s*/;
const rawText = (message: Message): string => {
  if (message.role !== "user") return "";
  return typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("\n");
};
// Pi Roam starts each input with who sent it; that says nothing about the work.
const textOf = (message: Message): string => rawText(message).replace(SENDER, "");
const byPerson = (message: Message): boolean => /\bkind="person"/.test(SENDER.exec(rawText(message))?.[0] ?? "");
const hasImage = (message: Message | undefined): boolean =>
  message?.role === "user" && Array.isArray(message.content) && message.content.some((part) => part.type === "image");

export class Router {
  readonly #host: RouterHost;
  readonly #cooldowns: Cooldowns;
  readonly #now: () => number;
  readonly #sessions = new Map<string, SessionState>();
  /** Dropped connections per model since its last answer, in this worker. */
  readonly #drops = new Map<string, number>();
  readonly #resumedAt = new Map<string, number>();
  /** The models whose summary hit the token cap, by conversation, until a compaction succeeds. */
  readonly #cutSummaries = new Map<string, Set<string>>();
  /** What was said about the classifier already: each trouble is told once per worker. */
  readonly #warned = new Set<string>();

  constructor(host: RouterHost, cooldowns: Cooldowns, now: () => number = Date.now) {
    this.#host = host;
    this.#cooldowns = cooldowns;
    this.#now = now;
  }

  async *stream(
    config: Config,
    id: string,
    context: ModelContext,
    options: SimpleStreamOptions | undefined,
  ): AsyncGenerator<AssistantMessageEvent> {
    const plan = config.routers.get(id);
    if (!plan) throw new Error(`auto-router: no router "${id}" in the config; refresh the provider's models`);
    const session = options?.sessionId;
    // Durable asks for no caching only when it summarises.
    if (options?.cacheRetention === "none") {
      yield* this.#compaction(config, id, plan, context, options);
      return;
    }
    const last = context.messages.at(-1);
    const reply = last?.role === "user" ? await this.#command(config, last) : undefined;
    if (reply !== undefined) {
      yield* said(reply, id);
      return;
    }

    const found = await this.#find([...TIERS.flatMap((tier) => plan.tiers[tier]), ...plan.vision], options?.signal);
    const { state, from, first, reason } = await this.#turn(config, plan, id, context, options, found);
    let choice = first ?? this.#none(id);
    let why = reason;
    let previous = from;
    const tried = new Set<string>();
    const spent = new Set<string>();
    for (;;) {
      if (previous !== choice.ref) await this.#announce(session, previous, choice.ref, why);
      state.ref = choice.ref;
      tried.add(choice.ref);
      const outcome = yield* this.#attempt(config, choice, context, options, state);
      if (outcome.kind === "ended") return;
      if (outcome.kind === "plan") spent.add(choice.upstream.account);
      const next = this.#pick(plan, state, found, (each) => tried.has(each.ref) || spent.has(each.upstream.account));
      if (!next) {
        if ("event" in outcome) {
          yield outcome.event;
          return;
        }
        throw outcome.error;
      }
      previous = choice.ref;
      why = "event" in outcome ? switchReason(errorOf(outcome.event)) : "request failed";
      choice = next;
    }
  }

  /**
   * Whether a run that just ended in an error should go on once by itself: its model is resting and another request
   * would go elsewhere. One model asks for this at most once a minute, so a plan with no other provider can't loop.
   */
  takeResume(sessionId: string): boolean {
    for (const [key, state] of this.#sessions) {
      if (!key.endsWith(`:${sessionId}`) || !state.resumable || !state.ref) continue;
      state.resumable = false;
      if (this.#now() - (this.#resumedAt.get(state.ref) ?? Number.NEGATIVE_INFINITY) < RESUME_BUDGET_MS) return false;
      this.#resumedAt.set(state.ref, this.#now());
      state.resuming = state.failure ?? "request failed";
      return true;
    }
    return false;
  }

  /** One model's try: its events, held back until it says something, so a failure before that can go to the next. */
  async *#attempt(
    config: Config,
    { ref, upstream }: Found,
    context: ModelContext,
    options: SimpleStreamOptions | undefined,
    state: SessionState,
  ): AsyncGenerator<
    AssistantMessageEvent,
    { kind: "ended" } | { kind: "model" | "plan"; event: AssistantMessageEvent } | { kind: "model"; error: unknown }
  > {
    const held: AssistantMessageEvent[] = [];
    let answering = false;
    try {
      for await (const event of await upstream.stream(context, options)) {
        if (event.type === "error") {
          const error = errorOf(event);
          const quiet = event.reason === "aborted" || isContextOverflow(event.error);
          const verdict = quiet ? "report" : this.#rest(config, ref, upstream, error);
          if (!quiet) state.failure = switchReason(error);
          state.resumable = verdict !== "report";
          if (!answering && verdict !== "report") return { kind: verdict, event };
          yield* held;
          yield event;
          return { kind: "ended" };
        }
        if (!answering && event.type !== "done" && event.partial.content.length === 0) {
          held.push(event);
          continue;
        }
        if (!answering) {
          answering = true;
          yield* held;
        }
        if (event.type === "done") {
          this.#drops.clear();
          state.failure = undefined;
          state.resumable = false;
        }
        yield event;
      }
      return { kind: "ended" };
    } catch (error) {
      // A sign-in that lapsed or was taken back: nothing was sent, so another model may still take the turn.
      if (answering || options?.signal?.aborted) throw error;
      return { kind: "model", error };
    }
  }

  /** The model for this request and why: classified once per message, kept for its tool calls and retries. */
  async #turn(
    config: Config,
    plan: Plan,
    id: string,
    context: ModelContext,
    options: SimpleStreamOptions | undefined,
    found: readonly Found[],
  ): Promise<{ state: SessionState; from: string | undefined; first: Found | undefined; reason: string }> {
    const users = context.messages.filter((message) => message.role === "user");
    const turn = users.at(-1)?.timestamp ?? 0;
    const key = `${id}:${options?.sessionId ?? ""}`;
    const known = this.#sessions.get(key) ?? this.#restored(plan, context.messages);
    const from = known?.ref ?? lastRef(context.messages);
    const ready = (ref: string | undefined) => found.find((each) => each.ref === ref && each.until <= this.#now());

    if (known && known.turn === turn) {
      this.#remember(key, known);
      const reason = known.failure ?? "previous model unavailable";
      return { state: known, from, first: ready(known.ref) ?? this.#pick(plan, known, found), reason };
    }
    const next = (tier: Tier, image: boolean): SessionState => {
      const state: SessionState = { turn, tier, ref: known?.ref, image };
      this.#remember(key, state);
      return state;
    };
    if (hasImage(users.at(-1))) {
      const image = this.#vision(plan, found);
      if (image) return { state: next(known?.tier ?? "standard", true), from, first: image, reason: "image input" };
    }
    const resuming = known?.resuming;
    const tier = known && resuming ? known.tier : await this.#classify(config, users, known?.tier, options);
    const state = next(tier, false);
    const keep = from && plan.tiers[tier].includes(from) && (!known || known.tier === tier) ? ready(from) : undefined;
    const quota = this.#host.quota();
    if (keep && (utilization(quota.get(keep.upstream.account), this.#now()) ?? 0) < SOFT_AT)
      return { state, from, first: keep, reason: `${tier} tier` };
    const preferred = this.#pick(plan, state, found);
    let reason = `${tier} tier or model availability`;
    if (resuming) reason = resuming;
    else if (keep) reason = "quota usage";
    else if (known && known.tier !== tier) reason = `${tier} tier`;
    const same = keep && preferred && keep.upstream.account === preferred.upstream.account;
    return { state, from, first: same ? keep : preferred, reason };
  }

  /**
   * The best model left of `state`'s tier, then of the nearest tiers: the configured order while a plan is below 85%,
   * else the emptiest one, a plan at 95% only when every one is. With nothing ready at first, the soonest back.
   */
  #pick(plan: Plan, state: SessionState, found: readonly Found[], skip: (each: Found) => boolean = () => false) {
    if (state.image) {
      const image = this.#vision(plan, found.filter((each) => !skip(each)));
      if (image) return image;
    }
    const at = TIERS.indexOf(state.tier);
    const near = [...TIERS].sort((a, b) => Math.abs(TIERS.indexOf(a) - at) - Math.abs(TIERS.indexOf(b) - at));
    const all = this.#listed(near.flatMap((tier) => plan.tiers[tier]), found);
    const left = all.filter((each) => !skip(each) && each.until <= this.#now());
    if (!left.length) {
      const untried = all.some(skip) ? [] : [...all];
      return untried.sort((a, b) => a.until - b.until)[0];
    }
    const quota = this.#host.quota();
    const used = (each: Found) => utilization(quota.get(each.upstream.account), this.#now());
    const roomy = left.filter((each) => (used(each) ?? 0) < SPENT_AT);
    const pool = roomy.length ? roomy : left;
    const healthy = pool.find((each) => (used(each) ?? 0) < SOFT_AT);
    return healthy ?? pool.reduce((a, b) => ((used(b) ?? SOFT_AT) < (used(a) ?? SOFT_AT) ? b : a));
  }

  #vision(plan: Plan, found: readonly Found[]): Found | undefined {
    return this.#listed([...plan.vision, ...plan.tiers.heavy, ...plan.tiers.standard, ...plan.tiers.light], found).find(
      (each) => each.until <= this.#now() && each.upstream.model.input.includes("image"),
    );
  }

  #listed(refs: readonly string[], found: readonly Found[]): Found[] {
    return [...new Set(refs)].flatMap((ref) => found.find((each) => each.ref === ref) ?? []);
  }

  /** The refs that exist and are signed in, each with when it is back from its rest. */
  async #find(refs: readonly string[], signal: AbortSignal | undefined): Promise<Found[]> {
    const found = await Promise.all(
      [...new Set(refs)].map(async (ref) => {
        const upstream = await this.#host.find(ref, signal).catch(() => undefined);
        if (!upstream) return [];
        const own = this.#cooldowns.until(`${upstream.account}/${upstream.model.id}`);
        return [{ ref, upstream, until: Math.max(own, this.#cooldowns.until(upstream.account)) }];
      }),
    );
    return found.flat();
  }

  #none(id: string): never {
    throw new Error(
      `auto-router: no model of "${id}" is usable here; check its config, the model ids and your sign-ins`,
    );
  }

  /** Summaries run on `light`, never move the conversation's tier, and avoid a model whose last summary was cut off. */
  async *#compaction(
    config: Config,
    id: string,
    plan: Plan,
    context: ModelContext,
    options: SimpleStreamOptions,
  ): AsyncGenerator<AssistantMessageEvent> {
    const session = options.sessionId;
    const cut = this.#cutSummaries.get(session ?? "") ?? new Set<string>();
    const found = await this.#find(TIERS.flatMap((tier) => plan.tiers[tier]), options.signal);
    const state: SessionState = { turn: 0, tier: "light", ref: undefined, image: false };
    const alternative = found.some((each) => each.until <= this.#now() && !cut.has(each.ref));
    const usable = alternative ? found.filter((each) => !cut.has(each.ref)) : found;
    let why = cut.size ? "compaction, previous summary hit token limit" : "compaction";
    let choice = this.#pick(plan, state, usable) ?? this.#none(id);
    let previous: string | undefined;
    const tried = new Set<string>();
    const spent = new Set<string>();
    for (;;) {
      await this.#announce(session, previous, choice.ref, why);
      tried.add(choice.ref);
      const events = this.#attempt(config, choice, context, options, state);
      let step = await events.next();
      for (; !step.done; step = await events.next()) {
        const event = step.value;
        if (event.type === "done" && event.reason === "length") {
          this.#cutSummaries.set(session ?? "", cut.add(choice.ref));
          const text = "Compaction summary hit the token limit. Run /compact to retry, using another model if available.";
          await this.#host.notify(session, text, "warning").catch(() => {});
        } else if (event.type === "done") this.#cutSummaries.delete(session ?? "");
        yield event;
      }
      const outcome = step.value;
      if (outcome.kind === "ended") return;
      if (outcome.kind === "plan") spent.add(choice.upstream.account);
      const next = this.#pick(plan, state, usable, (each) => tried.has(each.ref) || spent.has(each.upstream.account));
      if (!next) {
        if (!("event" in outcome)) throw outcome.error;
        yield outcome.event;
        return;
      }
      previous = choice.ref;
      why = "event" in outcome ? switchReason(errorOf(outcome.event)) : "request failed";
      choice = next;
    }
  }

  /** `/quota` and `/router-upgrade`: answered here, without a model. */
  async #command(config: Config, message: Message): Promise<string | undefined> {
    const text = textOf(message).trim();
    if (text === "/quota") return reportQuota(await this.#host.refreshQuota(), this.#now());
    if (text !== "/router-upgrade" && text !== "/router-upgrade confirm") return undefined;
    const refs = [...config.routers.values()].flatMap((plan) => [...TIERS.flatMap((tier) => plan.tiers[tier]), ...plan.vision]);
    const offered = await this.#host.offered([...new Set(refs.map((ref) => splitRef(ref)[0]))]);
    const upgrades = upgradesOf(config, (provider) => offered.get(provider) ?? []);
    if (!upgrades.length) return "Auto router: every tier already uses the newest installed models";
    const notes = upgrades.map(({ note }) => `- ${note}`).join("\n");
    // A name does not always tell which release is newer, so a person decides.
    if (text === "/router-upgrade")
      return `Upgrade the auto router models?\n\n${notes}\n\nSend \`/router-upgrade confirm\` to write this to the config.`;
    if (!byPerson(message)) return "Auto router: only a person can confirm an upgrade; the config was not changed";
    writeUpgrades(upgrades);
    return `Auto router upgraded, the next turn uses it:\n\n${notes}`;
  }

  async #announce(session: string | undefined, from: string | undefined, to: string, reason: string): Promise<void> {
    // A notice is never worth a turn.
    await this.#host.notify(session, `Auto router: ${from ? `${from} → ` : ""}${to} (${reason})`, "info", to).catch(() => {});
  }

  #remember(key: string, state: SessionState): void {
    this.#sessions.delete(key);
    this.#sessions.set(key, state);
    for (const oldest of this.#sessions.keys()) {
      if (this.#sessions.size <= MAX_SESSIONS) break;
      this.#sessions.delete(oldest);
    }
  }

  /** After a worker restart the transcript still says which model answered last, and for which user message. */
  #restored(plan: Plan, messages: readonly Message[]): SessionState | undefined {
    const at = messages.findLastIndex(answered);
    const last = lastRef(messages);
    const refs = TIERS.flatMap((tier) => plan.tiers[tier].map((ref) => ({ tier, ref })));
    const match = refs.find(({ ref }) => last !== undefined && normal(ref) === last);
    if (!match) return undefined;
    const turn = messages.slice(0, at).findLast((message) => message.role === "user")?.timestamp ?? 0;
    return { turn, tier: match.tier, ref: match.ref, image: false };
  }

  async #classify(
    config: Config,
    users: readonly Message[],
    current: Tier | undefined,
    options: SimpleStreamOptions | undefined,
  ): Promise<Tier> {
    const fallback = current ?? "standard";
    const last = users.at(-1);
    if (!last) return fallback;
    const question = {
      prompt: textOf(last).slice(0, 16_000),
      earlier_prompts: users.slice(-3, -1).map((message) => textOf(message).slice(0, 4_000)),
      current_tier: current ?? null,
    };
    const answer = await this.#host.classify(config.classifiers, question, options?.signal);
    if ("failed" in answer) {
      const what = answer.failed.length ? `no classifier answered (${answer.failed.join("; ")})` : "no classifier is signed in";
      if (!this.#warned.has(what)) {
        this.#warned.add(what);
        const text = `auto-router: ${what}, so turns keep the current tier`;
        await this.#host.notify(options?.sessionId, text, "warning").catch(() => {});
      }
      return fallback;
    }
    const p = (tier: Tier) => answer.tiers[tier] ?? 0;
    if (!TIERS.some((tier) => p(tier) > 0)) return fallback;
    const best = TIERS.reduce((a, b) => (p(b) > p(a) ? b : a));
    // A short follow-up must not pull hard work down to a cheap model and lose the cache.
    if (current && TIERS.indexOf(best) < TIERS.indexOf(current) && p(best) < DOWNGRADE_MIN_PROBABILITY) return current;
    return best;
  }

  /** Rests what `error` says is out. `report`: the request ends with this error (Pi retries a transient one itself). */
  #rest(config: Config, ref: string, upstream: Upstream, error: string): "report" | "model" | "plan" {
    const [provider] = splitRef(ref);
    const { model, plan } = restFor(error, config.plans.get(provider), this.#now());
    const own = `${upstream.account}/${upstream.model.id}`;
    if (isTransport(error)) {
      // One dropped connection says nothing: Pi retries it on the same model. A second one moves on.
      const drops = (this.#drops.get(ref) ?? 0) + 1;
      this.#drops.set(ref, drops);
      if (drops < 2) return "report";
      this.#drops.delete(ref);
      this.#cooldowns.rest(own, this.#now() + SHORT_REST_MS);
    } else if (!model && !plan) return "report";
    if (model) this.#cooldowns.rest(own, this.#now() + model);
    if (plan) this.#cooldowns.rest(upstream.account, this.#now() + plan);
    return plan ? "plan" : "model";
  }
}

const errorOf = (event: AssistantMessageEvent) => (event.type === "error" ? (event.error.errorMessage ?? "") : "");
const answered = (message: Message): boolean =>
  message.role === "assistant" && message.stopReason !== "error" && message.provider !== "auto";
function lastRef(messages: readonly Message[]): string | undefined {
  const last = messages.findLast(answered);
  return last?.role === "assistant" ? `${last.provider}/${last.model}` : undefined;
}

/** The router's own answer to a command. */
function* said(text: string, id: string): Generator<AssistantMessageEvent> {
  const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "auto-router",
    provider: "auto",
    model: id,
    usage: { ...none, totalTokens: 0, cost: { ...none, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  };
  yield { type: "text_delta", contentIndex: 0, delta: text, partial: message };
  yield { type: "done", reason: "stop", message };
}

/** The extension's `claude-bridge` is the Anthropic sign-in here, so an existing config keeps working. */
export const providerTypeOf = (provider: string) => (provider === "claude-bridge" ? "anthropic" : provider);
const normal = (ref: string) => {
  const [provider, model] = splitRef(ref);
  return `${providerTypeOf(provider)}/${model}`;
};
