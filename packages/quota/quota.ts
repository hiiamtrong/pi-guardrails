// Reads how much of each subscription's limit is already spent, so the router can skip a plan that is about to refuse
// and the user can see the numbers. No provider documents these endpoints: they are the ones the provider's own clients
// use, so every call is defensive and a failure only removes the hint, never a turn.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type QuotaWindow = { label: string; percent: number; resetsAt?: string };
export type ProviderQuota = { windows: QuotaWindow[]; error?: string };
export type QuotaSnapshot = Record<string, ProviderQuota>;

// At or above SPENT_AT the plan is treated as exhausted, so a turn is not wasted on it. Above SOFT_AT a plan stops
// being the first choice, which spreads the load before either plan hits its cap.
export const SPENT_AT = 95;
export const SOFT_AT = 85;
const TTL_MS = 60_000;
const TIMEOUT_MS = 2_500;

export function piAgentDir(): string {
  // Pi sets PI_CODING_AGENT_DIR when --agent-dir is used.
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return resolve(dir === "~" || dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir);
}

const PROVIDER_PLAN: Record<string, string> = {
  "claude-bridge": "anthropic",
  anthropic: "anthropic",
  "openai-codex": "openai-codex",
  "opencode-go": "opencode-go",
};
const plans = [...new Set(Object.values(PROVIDER_PLAN))];

export const quotaPlan = (provider: string): string => PROVIDER_PLAN[provider] ?? provider;

const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const isoOf = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export function parseClaudeUsage(json: unknown): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  const add = (label: string, node: unknown) => {
    if (!node || typeof node !== "object") return;
    const percent = number((node as { utilization?: unknown }).utilization);
    if (percent === undefined) return;
    windows.push({ label, percent, resetsAt: isoOf((node as { resets_at?: unknown }).resets_at) });
  };
  add("5h", (json as { five_hour?: unknown } | null)?.five_hour);
  add("wk", (json as { seven_day?: unknown } | null)?.seven_day);
  return windows;
}

export function parseGoUsage(json: unknown): QuotaWindow[] {
  const usage = (json as { usage?: Record<string, unknown> } | null)?.usage;
  if (!usage || typeof usage !== "object") return [];
  const windows: QuotaWindow[] = [];
  for (const [label, key] of [
    ["5h", "rolling"],
    ["wk", "weekly"],
    ["30d", "monthly"],
  ] as const) {
    const node = usage[key];
    if (!node || typeof node !== "object") continue;
    const percent = number((node as { percent?: unknown }).percent);
    if (percent === undefined) continue;
    windows.push({ label, percent, resetsAt: isoOf((node as { resetsAt?: unknown }).resetsAt) });
  }
  return windows;
}

export function parseOpenAIUsage(json: unknown): QuotaWindow[] {
  const rateLimit = (json as { rate_limit?: Record<string, unknown> } | null)?.rate_limit;
  const windows: QuotaWindow[] = [];
  for (const [key, fallback] of [["primary_window", "primary"], ["secondary_window", "secondary"]] as const) {
    const node = rateLimit?.[key] as { used_percent?: unknown; limit_window_seconds?: unknown; reset_at?: unknown } | null;
    if (!node || typeof node !== "object") continue;
    const percent = number(node.used_percent);
    if (percent === undefined) continue;
    const seconds = number(node.limit_window_seconds);
    const label = seconds && seconds > 0 && seconds % 86400 === 0 ? `${seconds / 86400}d`
      : seconds && seconds > 0 && seconds % 3600 === 0 ? `${seconds / 3600}h` : fallback;
    const reset = number(node.reset_at);
    const date = reset === undefined ? undefined : new Date(reset * 1000);
    const resetsAt = date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
    windows.push({ label, percent, resetsAt });
  }
  return windows;
}

type Credential = { value: string; accountId?: string };

// Each request spells its URL out, so no value can be routed into fetch by another file.
const PLAN_REQUEST: Record<string, (credential: Credential, signal: AbortSignal) => Promise<Response>> = {
  anthropic: ({ value }, signal) =>
    fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${value}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
      },
      signal,
    }),
  "openai-codex": ({ value, accountId }, signal) =>
    fetch("https://chatgpt.com/backend-api/wham/usage", {
      headers: { Authorization: `Bearer ${value}`, "ChatGPT-Account-Id": accountId!, Accept: "application/json" },
      redirect: "error",
      signal,
    }),
  "opencode-go": ({ value }, signal) =>
    fetch("https://opencode.ai/zen/go/v1/usage", {
      headers: { Authorization: `Bearer ${value}`, Accept: "application/json" },
      signal,
    }),
};

const PLAN_PARSE: Record<string, (json: unknown) => QuotaWindow[]> = {
  anthropic: parseClaudeUsage,
  "openai-codex": parseOpenAIUsage,
  "opencode-go": parseGoUsage,
};

type AuthStore = Record<string, { access?: unknown; key?: unknown; expires?: unknown; accountId?: unknown }>;
type Auth = { path: string } & ({ store: AuthStore | null } | { error: string });

function readAuth(path = resolve(process.env.PI_QUOTA_AUTH ?? join(piAgentDir(), "auth.json"))): Auth {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { path, error: "no auth file" };
  }
  try {
    return { path, store: JSON.parse(raw) };
  } catch {
    return { path, error: "auth file is not JSON" };
  }
}

export function quotaAccountScopes(): Map<string, string> {
  const auth = readAuth(join(piAgentDir(), "auth.json"));
  const scopes = new Map<string, string>();
  if ("store" in auth) {
    for (const plan of plans) {
      const id = auth.store?.[plan]?.accountId;
      if (typeof id === "string" && id) scopes.set(plan, createHash("sha256").update(id).digest("hex"));
    }
  }
  return scopes;
}

function credential(auth: Auth, plan: string): Credential | { error: string } {
  if ("error" in auth) return { error: auth.error };
  const entry = auth.store?.[plan];
  const value = plan === "openai-codex" ? entry?.access : entry?.access ?? entry?.key;
  if (!entry || typeof value !== "string" || !value) return { error: `no ${plan} credential` };
  // Pi refreshes this token when it uses the provider; reading it after it expired would only get a 401.
  if (typeof entry.expires === "number" && entry.expires < Date.now()) return { error: `${plan} token expired` };
  if (plan === "openai-codex" && (typeof entry.accountId !== "string" || !entry.accountId)) {
    return { error: "no openai-codex account ID" };
  }
  return { value, accountId: typeof entry.accountId === "string" ? entry.accountId : undefined };
}

async function fetchPlan(auth: Auth, plan: string, signal: AbortSignal): Promise<ProviderQuota> {
  const credentialValue = credential(auth, plan);
  if ("error" in credentialValue) return { windows: [], error: credentialValue.error };
  try {
    const response = await PLAN_REQUEST[plan](credentialValue, signal);
    if (!response.ok) return { windows: [], error: `HTTP ${response.status}` };
    const windows = PLAN_PARSE[plan](await response.json());
    return windows.length ? { windows } : { windows: [], error: "unexpected response" };
  } catch {
    // Fetch can include a rejected header value in its error message.
    return { windows: [], error: "request failed" };
  }
}

type QuotaCache = { key: string; at: number; data: QuotaSnapshot; inflight?: Promise<QuotaSnapshot> };
let cache: QuotaCache | undefined;

function cacheFor(auth: Auth): QuotaCache {
  const credentials = plans.map((plan) => credential(auth, plan));
  const key = createHash("sha256").update(JSON.stringify([auth.path, credentials])).digest("hex");
  if (cache?.key !== key) cache = { key, at: -Infinity, data: {} };
  return cache;
}

export function quotaSnapshot(): QuotaSnapshot {
  const auth = readAuth();
  const current = cacheFor(auth);
  // Don't delay model selection for an HTTP request.
  if (Date.now() - current.at >= TTL_MS) startRefresh(auth, current);
  return current.data;
}

export async function refreshQuota(): Promise<QuotaSnapshot> {
  const auth = readAuth();
  const current = cacheFor(auth);
  const result = await startRefresh(auth, current);
  const latestAuth = readAuth();
  const latest = cacheFor(latestAuth);
  if (current === latest) return result;
  if (Object.keys(latest.data).length) return latest.data;
  const retried = await startRefresh(latestAuth, latest);
  return latest === cacheFor(readAuth()) ? retried : {};
}

function startRefresh(auth: Auth, current: QuotaCache): Promise<QuotaSnapshot> {
  return current.inflight ??= readQuota(auth, current).finally(() => { current.inflight = undefined; });
}

async function readQuota(auth: Auth, current: QuotaCache): Promise<QuotaSnapshot> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const read = new Map(
    await Promise.all(
      plans.map(async (plan) => [plan, await fetchPlan(auth, plan, signal)] as const),
    ),
  );
  const active = cacheFor(readAuth());
  if (current !== active) return {};
  const data: QuotaSnapshot = {};
  for (const [provider, plan] of Object.entries(PROVIDER_PLAN)) data[provider] = read.get(plan)!;
  current.at = Date.now();
  current.data = data;
  return data;
}

/** The highest window, which is the one that will refuse the next request. */
export function utilization(quota: ProviderQuota | undefined, now = Date.now()): number | undefined {
  const windows = quota?.windows.filter(({ resetsAt }) => {
    const reset = resetsAt ? Date.parse(resetsAt) : NaN;
    return !Number.isFinite(reset) || reset > now;
  });
  return windows?.length ? Math.max(...windows.map(({ percent }) => percent)) : undefined;
}

export const isSpent = (quota: ProviderQuota | undefined) => (utilization(quota) ?? 0) >= SPENT_AT;

/** A plan with no reading counts as neither healthy nor close to its cap, so the caller's own order decides. */
export const scoreOf = (quota: ProviderQuota | undefined) => utilization(quota) ?? SOFT_AT;

const PLAN_LABEL: Record<string, string> = { anthropic: "Claude", "openai-codex": "OpenAI", "opencode-go": "OpenCode Go" };

/** One line per plan, so the two providers that share a plan do not print it twice. */
export function reportQuota(snapshot: QuotaSnapshot, now = Date.now()): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const [provider, quota] of Object.entries(snapshot)) {
    const plan = PROVIDER_PLAN[provider];
    if (!plan || seen.has(plan)) continue;
    seen.add(plan);
    const label = PLAN_LABEL[plan] ?? plan;
    if (quota.error) {
      lines.push(`${label}: ${quota.error}`);
      continue;
    }
    const windows = quota.windows.map((window) => `${window.label} ${Math.round(window.percent)}%${resetsIn(window.resetsAt, now)}`);
    lines.push(`${label}: ${windows.join("  ")}`);
  }
  return lines.length ? lines.join("\n") : "quota: no subscription source";
}

export function resetsIn(resetsAt: string | undefined, now = Date.now()): string {
  if (!resetsAt) return "";
  const ms = Date.parse(resetsAt) - now;
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return " (now)";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return ` (in ${minutes}m)`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest ? ` (in ${hours}h ${rest}m)` : ` (in ${hours}h)`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? ` (in ${days}d ${hours % 24}h)` : ` (in ${days}d)`;
}
