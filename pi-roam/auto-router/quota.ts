// How much of each subscription is spent, ported from packages/quota/quota.ts. The credential of each reading comes
// from the provider's own sign-in in Pi Roam instead of auth.json. The endpoints are the providers' clients' own and
// undocumented, so a failure only removes the hint.
export type QuotaWindow = { label: string; percent: number; resetsAt?: string | undefined };
export type AccountQuota = { type: string; windows: QuotaWindow[]; error?: string };
/** Readings by sign-in. */
export type QuotaSnapshot = ReadonlyMap<string, AccountQuota>;
export type QuotaAccount = { account: string; type: string; token(signal: AbortSignal): Promise<string | undefined> };

export const SPENT_AT = 95;
export const SOFT_AT = 85;
const TTL_MS = 60_000;
const TIMEOUT_MS = 2_500;
const LABEL: Record<string, string> = { anthropic: "Claude", "openai-codex": "OpenAI", "opencode-go": "OpenCode Go" };
export const hasQuota = (type: string) => Object.hasOwn(LABEL, type);

const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const isoOf = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

export function parseUsage(type: string, json: unknown): QuotaWindow[] {
  if (type === "openai-codex") return parseOpenAI(json);
  const [root, percentKey, resetKey, names] =
    type === "anthropic"
      ? ([json, "utilization", "resets_at", [["5h", "five_hour"], ["wk", "seven_day"]]] as const)
      : ([field(json, "usage"), "percent", "resetsAt", [["5h", "rolling"], ["wk", "weekly"], ["30d", "monthly"]]] as const);
  return names.flatMap(([label, key]) => {
    const node = field(root, key);
    const percent = number(field(node, percentKey));
    return percent === undefined ? [] : [{ label, percent, resetsAt: isoOf(field(node, resetKey)) }];
  });
}

function parseOpenAI(json: unknown): QuotaWindow[] {
  return (["primary", "secondary"] as const).flatMap((name) => {
    const node = field(field(json, "rate_limit"), `${name}_window`);
    const percent = number(field(node, "used_percent"));
    if (percent === undefined) return [];
    const seconds = number(field(node, "limit_window_seconds")) ?? 0;
    const label =
      seconds > 0 && seconds % 86_400 === 0 ? `${seconds / 86_400}d` : seconds > 0 && seconds % 3_600 === 0 ? `${seconds / 3_600}h` : name;
    const date = new Date((number(field(node, "reset_at")) ?? Number.NaN) * 1000);
    return [{ label, percent, resetsAt: Number.isFinite(date.getTime()) ? date.toISOString() : undefined }];
  });
}

/** The ChatGPT account a Codex token is for, from its claims. */
function codexAccount(token: string): string | undefined {
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    const id = field(field(claims, "https://api.openai.com/auth"), "chatgpt_account_id");
    return typeof id === "string" && id ? id : undefined;
  } catch {
    return undefined;
  }
}

// Each URL is spelled out here, so nothing read elsewhere decides where a token goes; a redirect is refused.
function request(type: string, token: string, signal: AbortSignal): Promise<Response> | undefined {
  const init = (headers: Record<string, string>): RequestInit => ({
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...headers },
    redirect: "error",
    signal,
  });
  if (type === "anthropic")
    return fetch("https://api.anthropic.com/api/oauth/usage", init({ "anthropic-beta": "oauth-2025-04-20" }));
  if (type === "opencode-go") return fetch("https://opencode.ai/zen/go/v1/usage", init({}));
  const id = codexAccount(token);
  return id === undefined ? undefined : fetch("https://chatgpt.com/backend-api/wham/usage", init({ "ChatGPT-Account-Id": id }));
}

async function read({ type, token }: QuotaAccount): Promise<AccountQuota> {
  const fail = (error: string): AccountQuota => ({ type, windows: [], error });
  try {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const value = await token(signal);
    if (!value) return fail(`no ${type} credential`);
    const answer = request(type, value, signal);
    if (!answer) return fail(`no ${type} account ID`);
    const response = await answer;
    if (!response.ok) return fail(`HTTP ${response.status}`);
    const windows = parseUsage(type, await response.json());
    return windows.length ? { type, windows } : fail("unexpected response");
  } catch {
    // Fetch may quote a rejected header value in its message.
    return fail("request failed");
  }
}

export class Quotas {
  readonly #accounts: () => readonly QuotaAccount[];
  #at = Number.NEGATIVE_INFINITY;
  #data: QuotaSnapshot = new Map();
  #inflight: Promise<QuotaSnapshot> | undefined;

  constructor(accounts: () => readonly QuotaAccount[]) {
    this.#accounts = accounts;
  }

  /** The last reading, renewed in the background once a minute: choosing a model never waits for it. */
  snapshot(): QuotaSnapshot {
    if (Date.now() - this.#at >= TTL_MS) void this.refresh();
    return this.#data;
  }

  refresh(): Promise<QuotaSnapshot> {
    this.#inflight ??= Promise.all(this.#accounts().map(async (each) => [each.account, await read(each)] as const))
      .then((readings) => {
        this.#data = new Map(readings);
        this.#at = Date.now();
        return this.#data;
      })
      .finally(() => {
        this.#inflight = undefined;
      });
    return this.#inflight;
  }
}

/** The fullest window still running: the one that refuses the next request. */
export function utilization(quota: AccountQuota | undefined, now = Date.now()): number | undefined {
  const running = quota?.windows.filter(({ resetsAt }) => {
    const reset = resetsAt ? Date.parse(resetsAt) : Number.NaN;
    return !Number.isFinite(reset) || reset > now;
  });
  return running?.length ? Math.max(...running.map(({ percent }) => percent)) : undefined;
}

export function reportQuota(snapshot: QuotaSnapshot, now = Date.now()): string {
  const lines = [...snapshot.values()].map(({ type, windows, error }) => {
    const label = LABEL[type] ?? type;
    if (error) return `${label}: ${error}`;
    return `${label}: ${windows.map((each) => `${each.label} ${Math.round(each.percent)}%${resetsIn(each.resetsAt, now)}`).join("  ")}`;
  });
  return lines.length ? lines.join("\n") : "quota: no subscription source";
}

function resetsIn(resetsAt: string | undefined, now: number): string {
  const ms = resetsAt ? Date.parse(resetsAt) - now : Number.NaN;
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return " (now)";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return ` (in ${minutes}m)`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? ` (in ${hours}h ${minutes % 60}m)` : ` (in ${hours}h)`;
  return hours % 24 ? ` (in ${Math.floor(hours / 24)}d ${hours % 24}h)` : ` (in ${Math.floor(hours / 24)}d)`;
}
