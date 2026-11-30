// Reads how much of each subscription's limit is already spent, so the router can skip a plan that is about to refuse
// and the user can see the numbers. No provider documents these endpoints: they are the ones the provider's own clients
// use, so every call is defensive and a failure only removes the hint, never a turn.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type QuotaWindow = { label: string; percent: number; resetsAt?: string };
export type ProviderQuota = { windows: QuotaWindow[]; error?: string };
export type QuotaSnapshot = Record<string, ProviderQuota>;

// At or above SPENT_AT the plan is treated as exhausted, so a turn is not wasted on it. Above SOFT_AT a plan stops
// being the first choice, which spreads the load before either plan hits its cap.
export const SPENT_AT = 95;
export const SOFT_AT = 85;
const TTL_MS = 60_000;
const TIMEOUT_MS = 2_500;

const authPath = () => process.env.PI_QUOTA_AUTH ?? join(homedir(), ".pi", "agent", "auth.json");

const PROVIDER_PLAN: Record<string, string> = {
  "claude-bridge": "anthropic",
  anthropic: "anthropic",
  "opencode-go": "opencode-go",
};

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

// Each request spells its URL out, so no value can be routed into fetch by another file.
const PLAN_REQUEST: Record<string, (credential: string, signal: AbortSignal) => Promise<Response>> = {
  anthropic: (credential, signal) =>
    fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${credential}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
      },
      signal,
    }),
  "opencode-go": (credential, signal) =>
    fetch("https://opencode.ai/zen/go/v1/usage", {
      headers: { Authorization: `Bearer ${credential}`, Accept: "application/json" },
      signal,
    }),
};

const PLAN_PARSE: Record<string, (json: unknown) => QuotaWindow[]> = {
  anthropic: parseClaudeUsage,
  "opencode-go": parseGoUsage,
};

function credential(plan: string): { value: string } | { error: string } {
  let raw: string;
  try {
    raw = readFileSync(authPath(), "utf8");
  } catch {
    return { error: "no auth file" };
  }
  let store: Record<string, { access?: unknown; key?: unknown; expires?: unknown }>;
  try {
    store = JSON.parse(raw);
  } catch {
    return { error: "auth file is not JSON" };
  }
  const entry = store?.[plan];
  const value = entry?.access ?? entry?.key;
  if (typeof value !== "string" || !value) return { error: `no ${plan} credential` };
  // Pi refreshes this token when it uses the provider; reading it after it expired would only get a 401.
  if (typeof entry.expires === "number" && entry.expires < Date.now()) return { error: `${plan} token expired` };
  return { value };
}

async function fetchPlan(plan: string, signal: AbortSignal): Promise<ProviderQuota> {
  const credentialValue = credential(plan);
  if ("error" in credentialValue) return { windows: [], error: credentialValue.error };
  try {
    const response = await PLAN_REQUEST[plan](credentialValue.value, signal);
    if (!response.ok) return { windows: [], error: `HTTP ${response.status}` };
    const windows = PLAN_PARSE[plan](await response.json());
    return windows.length ? { windows } : { windows: [], error: "unexpected response" };
  } catch (error) {
    return { windows: [], error: error instanceof Error ? error.message : "request failed" };
  }
}

let cache: { at: number; data: QuotaSnapshot } = { at: 0, data: {} };
let inflight: Promise<QuotaSnapshot> | undefined;

/**
 * The last reading, without waiting on the network. The first call after a turn starts a background refresh and
 * returns what is known, so routing never blocks on an HTTP call.
 */
export function quotaSnapshot(): QuotaSnapshot {
  if (!inflight && Date.now() - cache.at >= TTL_MS) {
    inflight = refreshQuota().finally(() => {
      inflight = undefined;
    });
  }
  return cache.data;
}

export async function refreshQuota(): Promise<QuotaSnapshot> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const plans = [...new Set(Object.values(PROVIDER_PLAN))];
  const read = new Map(
    await Promise.all(
      plans.map(async (plan) => [plan, await fetchPlan(plan, signal)] as const),
    ),
  );
  const data: QuotaSnapshot = {};
  for (const [provider, plan] of Object.entries(PROVIDER_PLAN)) data[provider] = read.get(plan)!;
  cache = { at: Date.now(), data };
  return data;
}

/** The highest window, which is the one that will refuse the next request. */
export function utilization(quota: ProviderQuota | undefined): number | undefined {
  if (!quota?.windows.length) return undefined;
  return Math.max(...quota.windows.map((window) => window.percent));
}

export const isSpent = (quota: ProviderQuota | undefined) => (utilization(quota) ?? 0) >= SPENT_AT;

/** A plan with no reading counts as neither healthy nor close to its cap, so the caller's own order decides. */
export const scoreOf = (quota: ProviderQuota | undefined) => utilization(quota) ?? SOFT_AT;

const PLAN_LABEL: Record<string, string> = { anthropic: "Claude", "opencode-go": "OpenCode Go" };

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
