import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import {
  isSpent,
  piAgentDir,
  quotaAccountScopes,
  quotaPlan,
  quotaSnapshot,
  refreshQuota,
  reportQuota,
  scoreOf,
  SOFT_AT,
  utilization,
} from "../packages/quota/quota.ts";

const TIERS = ["light", "standard", "heavy"] as const;
type Tier = (typeof TIERS)[number];

type Model = { provider: string; id: string; input: string[] };
type ContentBlock = { type: string; text?: string };
type Message = { role: string; content: string | ContentBlock[] };
type RouterState = { tier: Tier; model: string };
type Request = {
  thinkingLevel: string;
  reason: "user" | "continuation" | "retry" | "direct";
  previous?: { model: Model };
  failed?: { model: Model; message: { errorMessage?: string } };
  state?: RouterState;
  messages: readonly Message[];
  signal?: AbortSignal;
};
type Route = { model: Model; thinkingLevel: string; state?: RouterState };
type ClassifierResult = {
  stopReason: string;
  answers: Record<string, { type: string; probabilities: Record<string, number> }>;
};
type Ctx = {
  hasUI?: boolean;
  ui?: { notify: (message: string, type?: "info" | "warning" | "error") => void };
  modelRegistry: {
    find: (provider: string, id: string) => Model | undefined;
    hasConfiguredAuth: (model: Model) => boolean;
    getProviderAuthStatus: (provider: string) => { configured: boolean };
    findOfType: (type: "classifier", provider: string, id: string) => Record<string, unknown> | undefined;
    classify: (
      model: Record<string, unknown>,
      context: unknown,
      options?: { signal?: AbortSignal },
    ) => Promise<ClassifierResult>;
  };
};
type TurnEnd = {
  message: { role: string; stopReason?: string; errorMessage?: string; provider?: string; model?: string };
};
type BeforeSettle = { outcome: string };
type CompactFailed = { errorMessage?: string; fromExtension: boolean };
type ExtensionAPI = {
  on: {
    (event: "turn_end", handler: (event: TurnEnd) => Promise<void>): void;
    (event: "turn_start", handler: () => void): void;
    (event: "session_start" | "session_switch" | "session_compact", handler: () => void): void;
    (event: "session_before_compact", handler: (event: { signal: AbortSignal }) => void): void;
    (event: "session_compact_failed", handler: (event: CompactFailed, ctx: { model?: { provider: string }; hasUI?: boolean; ui?: { notify: (message: string, type?: "warning") => void } }) => Promise<void>): void;
    (event: "agent_before_settle", handler: (event: BeforeSettle) => unknown): void;
  };
  registerCommand: (
    name: string,
    command: {
      description: string;
      handler: (
        args: string,
        ctx: {
          ui: {
            notify: (message: string, type?: "info" | "warning" | "error") => void;
            confirm: (title: string, message: string) => Promise<boolean>;
          };
          modelRegistry: { getAvailable: () => Model[] };
        },
      ) => Promise<void>;
    },
  ) => void;
  registerVirtualModel: (definition: {
    provider: string;
    id: string;
    name: string;
    thinkingLevels: string[];
    route: (request: Request, ctx: Ctx) => Promise<Route>;
  }) => void;
};

const configPath = () =>
  process.env.PI_AUTO_ROUTER_CONFIG ?? join(homedir(), ".pi", "agent", "auto-router.json");
const DEFAULT_TIERS: Record<Tier, string[]> = {
  light: ["claude-bridge/claude-haiku-5-5", "opencode-go/glm-5.3-flash"],
  standard: ["claude-bridge/claude-sonnet-5-6", "opencode-go/kimi-k3.1-pro"],
  heavy: ["claude-bridge/claude-opus-5-5", "opencode-go/glm-5.3"],
};
// The Anthropic-only router comes from an `anthropic` block in the config, so it never falls back to another plan.
const DEFAULT_CLASSIFIERS = ["typesafe/jev-latest", "openrouter/~typesafe/jev-latest", "opencode/jev-1.13-free"];

type Plan = { tiers: Record<Tier, string[]>; vision: string[] };
type Config = { classifiers: string[]; routers: Map<string, Plan>; plans: Map<string, PlanWindow> };
const EMPTY_TIERS: Record<Tier, string[]> = { light: [], standard: [], heavy: [] };
// Every top-level block except classifiers and plans is a router, auto/<key>; router exists even when the file omits it.
const DEFAULT_ROUTERS = new Map<string, Plan>([
  ["router", { tiers: DEFAULT_TIERS, vision: [] }],
]);

// Pi retries only transient errors; plan-exhaustion errors end the turn, so both lists are also checked at turn_end.
const QUOTA_ERROR =
  /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|quota|usage.?limit|insufficient_quota|out of budget|billing|"code"\s*:\s*"?1308(?![0-9])/i;
const OVERLOAD_ERROR = /overload|capacity|server_busy|high demand/i;
// A dropped connection says nothing about the plan, so it gets one grace retry before the model is benched briefly.
const TRANSPORT_ERROR =
  /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|socket hang up|connection (dropped|reset|refused|error|closed)|fetch failed|stream error/i;
// The plan behind the provider is spent, so its other models fail the same way; Pi never retries these (Go, Free, billing).
const PLAN_EXHAUSTED =
  /usage.?limit|weekly limit|seven_day(?![a-z_])|insufficient_quota|out of budget|billing|available balance|quota exceeded|"code"\s*:\s*"?1308(?![0-9])/i;
// Plan or region refusals do not clear on their own, so the model stays out for hours.
const REFUSED_ERROR = /not supported when using|hosted outside|model_not_found/i;
// An ended subscription refuses every model of the plan, and only its owner can bring it back.
const PLAN_ENDED = /subscription\b[\s\S]{0,80}?\bhas ended/i;
function switchReason(error: string): string {
  if (PLAN_ENDED.test(error)) return "subscription ended";
  if (QUOTA_ERROR.test(error) || PLAN_EXHAUSTED.test(error)) return "rate limit or quota";
  if (OVERLOAD_ERROR.test(error)) return "overload";
  if (TRANSPORT_ERROR.test(error)) return "connection errors";
  if (REFUSED_ERROR.test(error)) return "model or region unavailable";
  return "request failed";
}
const REFUSED_BENCH_MS = 6 * 60 * 60_000;
const QUOTA_BENCH_MS = 30 * 60_000;
const OVERLOAD_BENCH_MS = 2 * 60_000;
// How long a spent plan stays out. A 5h window refills within hours, so a short retry costs little; a monthly plan does not
// refill today, so retrying it every 30 minutes burns a failed turn each time.
const PLAN_WINDOWS = ["5h", "day", "month"] as const;
type PlanWindow = (typeof PLAN_WINDOWS)[number];
const PLAN_BENCH_MS: Record<PlanWindow, number> = { "5h": QUOTA_BENCH_MS, day: 2 * 60 * 60_000, month: 6 * 60 * 60_000 };
// A weekly limit names the moment it lifts ("resets Dec 12 at 2am (Asia/Saigon)"), so the plan waits for that moment, not a guess.
const WEEKLY_LIMIT = /weekly limit|seven_day(?![a-z_])/i;
const UNREADABLE_RESET_BENCH_MS = 24 * 60 * 60_000;
const MAX_WEEK_BENCH_MS = 8 * 24 * 60 * 60_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const RESET_AT = /resets ([a-z]{3})[a-z]* (\d{1,2}) at (\d{1,2})(?::(\d{2}))?\s*([ap])m(?: \(([^)]+)\))?/i;
function untilReset(error: string, now: number): number | undefined {
  const found = RESET_AT.exec(error);
  if (!found) return undefined;
  const [, month, day, hour, minute = "0", meridiem, zone] = found;
  const monthIndex = MONTHS.indexOf(month.toLowerCase());
  if (monthIndex < 0) return undefined;
  const hours = (Number(hour) % 12) + (meridiem.toLowerCase() === "p" ? 12 : 0);
  try {
    const clock = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    });
    const year = new Date(now).getUTCFullYear();
    for (const candidate of [year, year + 1]) {
      const wall = Date.UTC(candidate, monthIndex, Number(day), hours, Number(minute));
      const shown = Object.fromEntries(clock.formatToParts(wall).map((part) => [part.type, Number(part.value)]));
      const at = wall - (Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute) - wall);
      if (at > now) return at - now <= MAX_WEEK_BENCH_MS ? at - now : undefined;
    }
  } catch {
    // An unknown zone name throws RangeError; the caller falls back to a fixed day.
  }
  return undefined;
}
const DOWNGRADE_MIN_PROBABILITY = 0.8;
const CONTEXT_USER_MESSAGES = 3;
const benched = new Map<string, number>();
let lastPlans = new Map<string, PlanWindow>();
const RESUME_BUDGET_MS = 60_000;
let warnedNoClassifier = false;

type BenchScope = { path: string; profile: string; accounts: Map<string, string> };
function benchScope(): BenchScope {
  const dir = piAgentDir();
  return {
    path: resolve(process.env.PI_AUTO_ROUTER_STATE ?? join(dir, "auto-router-state.json")),
    profile: createHash("sha256").update(dir).digest("hex"),
    accounts: quotaAccountScopes(),
  };
}
const benchKey = (scope: BenchScope, provider: string, ref = provider): string =>
  `${scope.profile}:${scope.accounts.get(quotaPlan(provider)) ?? ""}:${ref}`;
let loadedBenchPath: string | undefined;

function readBench(path: string): [string, number][] {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.entries(value).filter((entry): entry is [string, number] =>
        typeof entry[1] === "number" && Number.isFinite(entry[1]));
    }
  } catch {
    // Routing must also work when the optional state file cannot be read.
  }
  return [];
}

function mergeEntries(target: Map<string, number>, entries: Iterable<[string, number]>): void {
  const now = Date.now();
  for (const [key, until] of target) if (until <= now) target.delete(key);
  for (const [key, until] of entries) {
    if (until > now && until > (target.get(key) ?? 0)) target.set(key, until);
  }
}

function mergeBench(path: string): void {
  if (path !== loadedBenchPath) {
    benched.clear();
    loadedBenchPath = path;
  }
  mergeEntries(benched, readBench(path));
}

async function saveBench(path: string, updates: [string, number][]): Promise<void> {
  try {
    // proper-lockfile is async and reaps stale locks; packages/claude-memory has a sync lock for its own store.
    const release = await lockfile.lock(path, { realpath: false, retries: { retries: 20, minTimeout: 10, maxTimeout: 50 } });
    try {
      const latest = new Map(readBench(path));
      mergeEntries(latest, updates);
      // The lock protects writers; the rename keeps unlocked readers from seeing partial JSON.
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify(Object.fromEntries(latest)), { flag: "wx", mode: 0o600 });
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
    } finally {
      await release();
    }
  } catch {
    // shortcut: the cache is an optimisation; a read-only home or busy lock must not break routing.
  }
}

// `model` is how long that one model stays out; `plan` is how long the whole provider does, because the other models of
// a spent plan fail the same way.
export function benchFor(error: string, window: PlanWindow = "5h", now = Date.now()): { model: number; plan: number } {
  if (PLAN_ENDED.test(error)) return { model: REFUSED_BENCH_MS, plan: REFUSED_BENCH_MS };
  const model = REFUSED_ERROR.test(error)
    ? REFUSED_BENCH_MS
    : QUOTA_ERROR.test(error)
      ? QUOTA_BENCH_MS
      : OVERLOAD_ERROR.test(error)
        ? OVERLOAD_BENCH_MS
        : 0;
  const plan = WEEKLY_LIMIT.test(error) ? (untilReset(error, now) ?? UNREADABLE_RESET_BENCH_MS) : PLAN_BENCH_MS[window];
  return { model, plan: PLAN_EXHAUSTED.test(error) ? plan : 0 };
}

const windowOf = (provider: string | undefined) => (provider && lastPlans.get(provider)) || "5h";

async function bench(
  scope: BenchScope,
  provider: string | undefined,
  model: string | undefined,
  error: string,
  modelMsOverride?: number,
): Promise<boolean> {
  if (!provider) return false;
  const { model: modelMsForError, plan: planMs } = benchFor(error, windowOf(provider));
  const modelMs = modelMsOverride ?? modelMsForError;
  if (!modelMs && !planMs) return false;
  mergeBench(scope.path);
  const now = Date.now();
  const updates: [string, number][] = [];
  if (modelMs && model) updates.push([benchKey(scope, provider, `${provider}/${model}`), now + modelMs]);
  if (planMs) updates.push([benchKey(scope, provider), now + planMs]);
  mergeEntries(benched, updates);
  await saveBench(scope.path, updates);
  return true;
}

const refOf = (model: Model) => `${model.provider}/${model.id}`;
const splitRef = (ref: string): [string, string] => {
  const [provider, ...id] = ref.split("/");
  return [provider, id.join("/")];
};

export function loadConfig(path = configPath()): Config {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    raw = "{}";
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`auto-router: invalid ${path}: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object") throw new Error(`auto-router: ${path} must be a JSON object`);
  if (parsed.tiers !== undefined || parsed.vision !== undefined)
    throw new Error(`auto-router: ${path} tiers and vision now go in a router block, e.g. "router": { "tiers": {...} }`);
  const refList = (key: string, value: unknown): string[] => {
    if (!Array.isArray(value) || !value.every((ref) => typeof ref === "string" && ref.includes("/"))) {
      throw new Error(`auto-router: ${path} ${key} must be a list of "provider/model" strings`);
    }
    return value;
  };
  const routers = new Map(DEFAULT_ROUTERS);
  for (const [id, block] of Object.entries(parsed)) {
    if (id === "classifiers" || id === "plans" || block == null) continue;
    if (typeof block !== "object" || Array.isArray(block)) throw new Error(`auto-router: ${path} ${id} must be an object`);
    const { tiers, vision } = block as { tiers?: Partial<Record<Tier, unknown>>; vision?: unknown };
    const extra = Object.keys(block).filter((key) => key !== "tiers" && key !== "vision");
    if (extra.length)
      throw new Error(
        `auto-router: ${path} ${id} has unknown key(s) ${extra.join(", ")}; a block holds tiers and vision only`,
      );
    if (tiers != null && (typeof tiers !== "object" || Array.isArray(tiers)))
      throw new Error(`auto-router: ${path} ${id}.tiers must be an object`);
    const merged = { ...(DEFAULT_ROUTERS.get(id)?.tiers ?? EMPTY_TIERS), ...tiers } as Record<Tier, string[]>;
    for (const tier of TIERS) refList(`${id}.tiers.${tier}`, merged[tier]);
    routers.set(id, { tiers: merged, vision: refList(`${id}.vision`, vision ?? []) });
  }
  return {
    classifiers: refList("classifiers", parsed.classifiers ?? DEFAULT_CLASSIFIERS),
    routers,
    plans: planWindows(parsed.plans, path),
  };
}

// Numbers before b, k, m or t are model sizes (gpt-oss-20b), so they stay part of the family.
const VERSION = /-?\d+([.-]\d+)*(?![\d.]*[bkmt](?![a-z]))/g;
const familyOf = (id: string) => id.replace(VERSION, "");
// -0731, -20251001, -05-06: a release date, which must not count as a version.
const DATE = /-?\d{8}|-\d{4}(?![\da-z])|-\d{2}-\d{2}(?![\da-z])/g;
const versionOf = (id: string) => (id.replace(DATE, "").match(VERSION)?.join(" ").match(/\d+/g) ?? []).map(Number);
function isNewer(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff > 0;
  }
  return false;
}

// Dated snapshots such as -20251001 are skipped, they are the same model as their alias.
export function upgradeRefs(refs: string[], available: string[]): string[] {
  const newest = (ref: string) => {
    const [provider, id] = splitRef(ref);
    return available
      .filter((candidate) => {
        const [candidateProvider, candidateId] = splitRef(candidate);
        const dated = candidateId.search(DATE) >= 0;
        return candidateProvider === provider && familyOf(candidateId) === familyOf(id) && !dated;
      })
      .reduce((best, candidate) => (isNewer(versionOf(splitRef(candidate)[1]), versionOf(splitRef(best)[1])) ? candidate : best), ref);
  };
  return [...new Set(refs.map(newest))];
}

// How long each provider's plan takes to refill; it sets how long a spent plan stays out of the rotation.
function planWindows(value: unknown, path: string): Map<string, PlanWindow> {
  const plans = new Map<string, PlanWindow>();
  if (value == null) return plans;
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error(`auto-router: ${path} plans must be an object of provider to ${PLAN_WINDOWS.join(" / ")}`);
  for (const [provider, window] of Object.entries(value)) {
    if (!PLAN_WINDOWS.includes(window as PlanWindow))
      throw new Error(`auto-router: ${path} plans.${provider} must be one of ${PLAN_WINDOWS.join(", ")}`);
    plans.set(provider, window as PlanWindow);
  }
  return plans;
}

function textOf(message: Message): string {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");
}

function lastUserHasImage(messages: readonly Message[]): boolean {
  const content = messages.filter((message) => message.role === "user").at(-1)?.content;
  return Array.isArray(content) && content.some((block) => block.type === "image");
}

export async function classifyTier(request: Request, ctx: Ctx, classifiers: string[]): Promise<Tier> {
  const current = request.state?.tier;
  const fallback = current ?? "standard";
  const jev = classifiers
    .map((ref) => {
      const [provider, id] = splitRef(ref);
      return ctx.modelRegistry.getProviderAuthStatus(provider).configured
        ? ctx.modelRegistry.findOfType("classifier", provider, id)
        : undefined;
    })
    .find((model) => model);
  if (!jev) {
    if (!warnedNoClassifier && ctx.hasUI && ctx.ui) {
      warnedNoClassifier = true;
      ctx.ui.notify(
        "auto-router: no classifier has credentials in Pi (mcp-env.json is not read), so every turn keeps the current tier",
        "warning",
      );
    }
    return fallback;
  }
  const users = request.messages.filter((message) => message.role === "user").slice(-CONTEXT_USER_MESSAGES);
  if (!users.length) return fallback;
  const result = await ctx.modelRegistry.classify(
    jev,
    {
      state: {
        prompt: textOf(users.at(-1)!).slice(0, 16_000),
        earlier_prompts: users.slice(0, -1).map((message) => textOf(message).slice(0, 4_000)),
        current_tier: current ?? null,
      },
      questions: {
        tier: {
          type: "choice",
          instructions:
            "How much model capability does the software engineering work requested in `prompt` need? " +
            "`earlier_prompts` is the conversation so far: a follow-up that continues that work needs the same tier as the work itself.",
          criteria: {
            light: "Trivial edits, lookups, formatting, commit messages, simple questions, one-line summaries",
            standard: "Ordinary features, fixes, reviews, tests",
            heavy: "Subtle design, cross-cutting changes, hard debugging, security-sensitive work",
          },
        },
      },
    },
    { signal: request.signal },
  );
  const answer = result.stopReason === "stop" ? result.answers.tier : undefined;
  if (answer?.type !== "choice") return fallback;
  const p = (tier: Tier) => answer.probabilities[tier] ?? 0;
  if (!TIERS.some((tier) => p(tier) > 0)) return fallback;
  const best = TIERS.reduce((a, b) => (p(b) > p(a) ? b : a));
  // A short follow-up in a heavy session must not pull it down to a cheap model and lose the cache.
  if (current && TIERS.indexOf(best) < TIERS.indexOf(current) && p(best) < DOWNGRADE_MIN_PROBABILITY) return current;
  return best;
}

export default function (pi: ExtensionAPI) {
  let benchedThisRun = false;
  // The attempt the router picked in this turn, and the errored attempt a retry may still refer to.
  let lastPick: { provider: string; model: string; scope: BenchScope } | undefined;
  let pendingRetry: typeof lastPick;
  // Compaction runs outside the turn loop, so its failure never reaches turn_end; remember where it ran to bench that model.
  let lastDirect: typeof lastPick;
  let compactSignal: AbortSignal | undefined;
  const compactLengthFailures = new Set<string>();
  const clearCompactionState = () => {
    compactLengthFailures.clear();
    lastDirect = undefined;
    compactSignal = undefined;
  };
  pi.on("session_before_compact", ({ signal }) => {
    compactSignal = signal;
    lastDirect = undefined;
  });
  pi.on("session_start", clearCompactionState);
  pi.on("session_switch", clearCompactionState);
  pi.on("session_compact", clearCompactionState);
  // A turn that never reached the router must not be blamed on the account of an earlier turn.
  let routedThisTurn = false;
  const dropped = new Map<string, number>();
  // A resumed turn can fail on the same spent plan again, so one model may only trigger a resume once a minute.
  const resumedAt = new Map<string, number>();
  let erroredRef: string | undefined;
  let skipClassifierOnce = false;
  let resumeReason = "request failed";
  pi.on("turn_start", () => {
    benchedThisRun = false;
    routedThisTurn = false;
  });
  pi.on("turn_end", async ({ message }) => {
    const errored = message.role === "assistant" && message.stopReason === "error";
    const picked = routedThisTurn && lastPick && lastPick.provider === message.provider && lastPick.model === message.model
      ? lastPick
      : undefined;
    routedThisTurn = false;
    skipClassifierOnce = false;
    if (!errored) {
      dropped.clear();
      return;
    }
    pendingRetry = picked;
    erroredRef = message.provider && message.model ? `${message.provider}/${message.model}` : undefined;
    resumeReason = switchReason(message.errorMessage ?? "");
    benchedThisRun = await bench(picked ? picked.scope : benchScope(), message.provider, message.model, message.errorMessage ?? "");
  });
  pi.on("session_compact_failed", async ({ errorMessage, fromExtension }, ctx) => {
    const failed = lastDirect;
    lastDirect = undefined;
    compactSignal = undefined;
    // A compaction on a plain model never reached route(), so lastDirect would belong to some earlier request.
    if (failed && errorMessage && !fromExtension && ctx.model?.provider === "auto") {
      if (errorMessage.includes("generation hit the token cap and the summary is incomplete")) {
        compactLengthFailures.add(`${failed.provider}/${failed.model}`);
        if (ctx.hasUI) ctx.ui?.notify("Compaction summary hit the token limit. Run /compact to retry, using another model if available.", "warning");
      } else {
        await bench(failed.scope, failed.provider, failed.model, errorMessage);
      }
    }
  });
  // Pi does not retry plan-exhaustion errors, so the run would end here; resume it once the model is benched and route() picks another.
  pi.on("agent_before_settle", ({ outcome }) => {
    if (outcome !== "error" || !benchedThisRun || !erroredRef) return;
    // pick() may only find rested models, so a resume without this guard would run the spent plan forever.
    const now = Date.now();
    if (now - (resumedAt.get(erroredRef) ?? 0) < RESUME_BUDGET_MS) return;
    resumedAt.set(erroredRef, now);
    benchedThisRun = false;
    skipClassifierOnce = true;
    return {
      continue: true,
      entries: [
        {
          type: "custom_message",
          customType: "auto-router-switch",
          display: true,
          content: "The previous model hit its usage limit and is now skipped. Answer the user's last request.",
        },
      ],
    };
  });

  const registerRouter = (id: string) =>
    pi.registerVirtualModel({
      provider: "auto",
      id,
      name: id === "router" ? "Auto router" : `Auto router (${id})`,
      thinkingLevels: ["low", "medium", "high", "xhigh"],
      async route(request, ctx): Promise<Route> {
        // A retry may refer to the attempt that just errored; any other request makes that attempt stale.
        const retried = pendingRetry;
        pendingRetry = undefined;
        let scope = benchScope();
        mergeBench(scope.path);
        let quota = quotaSnapshot();
        const config = loadConfig();
        lastPlans = config.plans;
        const { tiers, vision } = config.routers.get(id) ?? { tiers: EMPTY_TIERS, vision: [] };
        const { classifiers } = config;
        // A router only reaches models of its own plan; a state or failed model of another plan is re-picked.
        const belongs = (ref: string) => vision.includes(ref) || TIERS.some((tier) => tiers[tier].includes(ref));
        const benchUntil = (model: Model, ref: string) =>
          Math.max(
            benched.get(benchKey(scope, model.provider, ref)) ?? 0,
            benched.get(benchKey(scope, model.provider)) ?? 0,
          );
        const resolve = (ref: string) => {
          const model = belongs(ref) ? ctx.modelRegistry.find(...splitRef(ref)) : undefined;
          return model && ctx.modelRegistry.hasConfiguredAuth(model) ? { model, until: benchUntil(model, ref) } : undefined;
        };
        const usable = (ref: string) => {
          const found = resolve(ref);
          return found && found.until < Date.now() ? found.model : undefined;
        };
        const pick = (tier: Tier, skip?: string, excluded?: Set<string>): Model => {
          const near = [...TIERS].sort(
            (a, b) =>
              Math.abs(TIERS.indexOf(a) - TIERS.indexOf(tier)) - Math.abs(TIERS.indexOf(b) - TIERS.indexOf(tier)),
          );
          const candidates: { model: Model; score: number }[] = [];
          const rested: { model: Model; until: number }[] = [];
          for (const name of near) {
            for (const ref of tiers[name]) {
              const found = ref !== skip && !excluded?.has(ref) ? resolve(ref) : undefined;
              if (!found) continue;
              if (found.until < Date.now()) candidates.push({ model: found.model, score: scoreOf(quota[found.model.provider]) });
              else rested.push(found);
            }
          }
          if (!candidates.length) {
            // A rest must never block the only turn it has, so run the model that comes back soonest.
            const soonest = rested.reduce<{ model: Model; until: number } | undefined>(
              (a, b) => (!a || b.until < a.until ? b : a),
              undefined,
            );
            if (soonest) return soonest.model;
            throw new Error(
              `auto-router: no usable model in ${configPath()} auto/${id}; check /login, the model ids, and whether every model is benched after errors`,
            );
          }
          // A plan at its cap would refuse the turn, but a stale reading must never block one, so an all-spent list still runs.
          const roomy = candidates.filter((candidate) => !isSpent(quota[candidate.model.provider]));
          const pool = roomy.length ? roomy : candidates;
          // The configured order decides while a plan is healthy. Once it passes SOFT_AT the other plan gets the turn.
          const healthy = pool.find(({ model }) => {
            const used = utilization(quota[model.provider]);
            return used === undefined || used < SOFT_AT;
          });
          return (healthy ?? pool.reduce((a, b) => (b.score < a.score ? b : a))).model;
        };
        const pickVision = (): Model | undefined =>
          [...vision, ...tiers.heavy, ...tiers.standard, ...tiers.light]
            .map(usable)
            .find((model) => model?.input.includes("image"));
        const tierOf = (ref: string): Tier | undefined => TIERS.find((tier) => tiers[tier].includes(ref));
        const state = request.state;
        const route = (model: Model, tier: Tier, reason: string): Route => {
          const from = request.reason === "retry" && request.failed ? refOf(request.failed.model) : state?.model ?? (request.previous && refOf(request.previous.model));
          const to = refOf(model);
          if (ctx.hasUI && from !== to) {
            ctx.ui?.notify(`Auto router: ${from ? `${from} → ` : ""}${to} (${reason})`, "info");
          }
          lastPick = { provider: model.provider, model: model.id, scope };
          routedThisTurn = true;
          const ref = refOf(model);
          // Pi appends a session entry for every new state object, so reuse the current one when nothing changed.
          const next = state?.tier === tier && state.model === ref ? state : { tier, model: ref };
          return { model, thinkingLevel: request.thinkingLevel, state: next };
        };

        if (request.reason === "direct") {
          const isCompaction = compactSignal !== undefined && request.signal === compactSignal;
          const hasAlternative = isCompaction && [...tiers.light, ...tiers.standard, ...tiers.heavy]
            .some((ref) => !compactLengthFailures.has(ref) && usable(ref));
          const model = pick("light", undefined, hasAlternative ? compactLengthFailures : undefined);
          if (isCompaction) lastDirect = { provider: model.provider, model: model.id, scope };
          if (ctx.hasUI) {
            let reason = "direct request";
            if (isCompaction) reason = compactLengthFailures.size ? "compaction, previous summary hit token limit" : "compaction";
            ctx.ui?.notify(`Auto router: ${refOf(model)} (${reason})`, "info");
          }
          return { model, thinkingLevel: request.thinkingLevel };
        }

        if (request.reason === "retry" && request.failed) {
          const model = request.failed.model;
          const failed = refOf(model);
          const tier = state?.tier ?? tierOf(failed) ?? "standard";
          const failedOn = retried && retried.provider === model.provider && retried.model === model.id
            ? retried.scope
            : scope;
          const errorMessage = request.failed.message.errorMessage ?? "";
          const planWide = PLAN_EXHAUSTED.test(errorMessage) || PLAN_ENDED.test(errorMessage);
          const failedPlan = quotaPlan(model.provider);
          const otherUsable = TIERS.some((name) =>
            (tiers[name] ?? []).some((ref) =>
              ref !== failed &&
              usable(ref) !== undefined &&
              (!planWide || quotaPlan(splitRef(ref)[0]) !== failedPlan),
            ),
          );
          const attempts = TRANSPORT_ERROR.test(errorMessage) ? (dropped.get(failed) ?? 0) + 1 : 0;
          if (attempts) dropped.set(failed, attempts);
          const transient = attempts === 1 || !otherUsable ||
            !await bench(failedOn, model.provider, model.id, errorMessage, attempts ? OVERLOAD_BENCH_MS : undefined);
          if (scope.path !== loadedBenchPath) mergeBench(scope.path);
          if (!transient) dropped.delete(failed);
          // Transient errors retry on the same model so the prompt cache and thinking signatures stay valid.
          if (transient && belongs(failed)) return route(model, tier, "retry");
          const sameAccount = benchKey(failedOn, model.provider) === benchKey(scope, model.provider);
          return route(pick(tier, sameAccount ? failed : undefined), tier, switchReason(errorMessage));
        }

        // Tool follow-ups keep the model of the turn so the prompt cache stays valid.
        if (request.reason === "continuation" && state) {
          return route(usable(state.model) ?? pick(state.tier), state.tier, "previous model unavailable");
        }

        if (lastUserHasImage(request.messages)) {
          const model = pickVision();
          if (model) return route(model, state?.tier ?? "standard", "image input");
        }
        const resuming = skipClassifierOnce;
        const tier = resuming && state ? state.tier : await classifyTier(request, ctx, classifiers);
        skipClassifierOnce = false;
        scope = benchScope();
        mergeBench(scope.path);
        quota = quotaSnapshot();
        const previous = request.previous?.model;
        const keep =
          previous && (!state || state.tier === tier) && tiers[tier].includes(refOf(previous))
            ? usable(refOf(previous))
            : undefined;
        if (keep && (utilization(quota[keep.provider]) ?? 0) < SOFT_AT) return route(keep, tier, `${tier} tier`);
        const preferred = pick(tier);
        let reason = `${tier} tier or model availability`;
        if (resuming) reason = resumeReason;
        else if (keep) reason = "quota usage";
        else if (state && state.tier !== tier) reason = `${tier} tier`;
        return route(keep && quotaPlan(keep.provider) === quotaPlan(preferred.provider) ? keep : preferred, tier, reason);
      },
    });

  pi.registerCommand("quota", {
    description: "Show how much of each subscription's limit is already spent, per window",
    handler: async (_args, ctx) => {
      const snapshot = await refreshQuota();
      ctx.ui.notify(Object.keys(snapshot).length ? reportQuota(snapshot) : "Quota credentials changed during refresh. Run /quota again.", "info");
    },
  });

  pi.registerCommand("router-upgrade", {
    description: "Move each router tier and vision entry to the newest installed model of the same family and provider",
    handler: async (_args, ctx) => {
      const path = configPath();
      const config = loadConfig(path);
      const available = ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`);
      const changes: { id: string; key: Tier | "vision"; refs: string[] }[] = [];
      const notes: string[] = [];
      for (const [id, plan] of config.routers) {
        for (const key of [...TIERS, "vision"] as const) {
          const refs = key === "vision" ? plan.vision : plan.tiers[key];
          const moves = refs.flatMap((ref) => {
            const [next] = upgradeRefs([ref], available);
            return next === ref ? [] : [`${ref} -> ${next}`];
          });
          if (!moves.length) continue;
          notes.push(`${id} ${key}: ${moves.join(", ")}`);
          changes.push({ id, key, refs: upgradeRefs(refs, available) });
        }
      }
      if (!notes.length) return ctx.ui.notify("Auto router: every tier already uses the newest installed models", "info");
      // A model name does not always tell which release is newer (grok-4.20 against grok-4.7), so a person decides.
      if (!(await ctx.ui.confirm("Upgrade the auto router models?", notes.join("\n"))))
        return ctx.ui.notify("Auto router: the config was not changed", "info");
      // Read after the dialog, so an edit made while it was open is kept.
      const exists = existsSync(path);
      const raw = (exists ? JSON.parse(readFileSync(path, "utf8")) : {}) as Record<string, { tiers?: Record<string, string[]>; vision?: string[] } | null>;
      for (const { id, key, refs } of changes)
        raw[id] = key === "vision" ? { ...raw[id], vision: refs } : { ...raw[id], tiers: { ...raw[id]?.tiers, [key]: refs } };
      // A rename onto a symlink would replace the link, so write to the file it points at.
      const target = exists ? realpathSync(path) : path;
      // Same temp-then-rename as saveBench, so a turn never reads half a config.
      const temp = `${target}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`, { flag: "wx" });
        renameSync(temp, target);
      } finally {
        rmSync(temp, { force: true });
      }
      ctx.ui.notify(`Auto router upgraded, the next turn uses it:\n${notes.join("\n")}`, "info");
    },
  });

  let ids: string[];
  // A broken file is reported on the next turn; startup must not fail on it.
  try {
    ids = [...loadConfig().routers.keys()];
  } catch {
    ids = [...DEFAULT_ROUTERS.keys()];
  }
  for (const id of ids) registerRouter(id);
}
