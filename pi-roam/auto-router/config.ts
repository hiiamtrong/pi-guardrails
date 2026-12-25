// Same file shape as the pi-guardrails extension: every top-level block except the reserved keys is one router.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const TIERS = ["light", "standard", "heavy"] as const;
export type Tier = (typeof TIERS)[number];
export const PLAN_WINDOWS = ["5h", "day", "month"] as const;
export type PlanWindow = (typeof PLAN_WINDOWS)[number];
export type Plan = { tiers: Record<Tier, string[]>; vision: string[] };
export type Config = {
  classifiers: string[];
  plans: Map<string, PlanWindow>;
  contextWindow: number;
  routers: Map<string, Plan>;
};

const RESERVED = new Set(["classifiers", "plans", "contextWindow"]);
const DEFAULT_ROUTER: Plan = {
  tiers: {
    light: ["anthropic/claude-haiku-5-5", "openai-codex/gpt-6-luna"],
    standard: ["anthropic/claude-sonnet-5-6", "openai-codex/gpt-6.1-terra"],
    heavy: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6.1-sol"],
  },
  vision: [],
};
const DEFAULT_CLASSIFIERS = ["radius/jev", "typesafe/jev-latest", "openrouter/~typesafe/jev-latest"];
// One window for every model behind the router, because Pi compacts by the virtual model's size.
const DEFAULT_CONTEXT_WINDOW = 200_000;

export const configPath = () =>
  process.env.PI_ROAM_AUTO_ROUTER_CONFIG ?? join(homedir(), ".config", "pi", "auto-router.json");

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function splitRef(ref: string): [provider: string, model: string] {
  const slash = ref.indexOf("/");
  return [ref.slice(0, slash), ref.slice(slash + 1)];
}

export function loadConfig(path = configPath()): Config {
  let raw = "{}";
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return parseConfig(raw, path);
}

export function parseConfig(raw: string, path = "config"): Config {
  const fail = (what: string): never => {
    throw new Error(`auto-router: ${path} ${what}`);
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return fail(`is not valid JSON: ${(error as Error).message}`);
  }
  if (!isObject(parsed)) return fail("must be a JSON object");
  if (parsed.tiers !== undefined || parsed.vision !== undefined)
    fail('tiers and vision go in a router block, e.g. "router": { "tiers": {...} }');
  const refs = (key: string, value: unknown): string[] => {
    if (!Array.isArray(value) || !value.every((ref) => typeof ref === "string" && /^[^/]+\/.+/.test(ref)))
      return fail(`${key} must be a list of "provider/model" strings`);
    return value;
  };
  const plans = new Map<string, PlanWindow>();
  if (parsed.plans !== undefined) {
    if (!isObject(parsed.plans)) return fail("plans must be an object");
    for (const [provider, window] of Object.entries(parsed.plans)) {
      if (!PLAN_WINDOWS.includes(window as PlanWindow)) fail(`plans.${provider} must be one of ${PLAN_WINDOWS.join(", ")}`);
      plans.set(provider, window as PlanWindow);
    }
  }
  const contextWindow = parsed.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  if (typeof contextWindow !== "number" || !Number.isInteger(contextWindow) || contextWindow < 1)
    return fail("contextWindow must be a positive integer");
  const routers = new Map<string, Plan>([["router", DEFAULT_ROUTER]]);
  for (const [id, block] of Object.entries(parsed)) {
    if (RESERVED.has(id)) continue;
    if (!isObject(block)) return fail(`${id} must be an object`);
    const extra = Object.keys(block).filter((key) => key !== "tiers" && key !== "vision");
    if (extra.length) fail(`${id} has unknown key(s) ${extra.join(", ")}`);
    const tiers = block.tiers ?? {};
    if (!isObject(tiers)) return fail(`${id}.tiers must be an object`);
    const base = id === "router" ? DEFAULT_ROUTER.tiers : { light: [], standard: [], heavy: [] };
    routers.set(id, {
      tiers: {
        light: refs(`${id}.tiers.light`, tiers.light ?? base.light),
        standard: refs(`${id}.tiers.standard`, tiers.standard ?? base.standard),
        heavy: refs(`${id}.tiers.heavy`, tiers.heavy ?? base.heavy),
      },
      vision: refs(`${id}.vision`, block.vision ?? []),
    });
  }
  return { classifiers: refs("classifiers", parsed.classifiers ?? DEFAULT_CLASSIFIERS), plans, contextWindow, routers };
}
