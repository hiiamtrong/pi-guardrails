// /router-upgrade: the newest model of the same provider and family for each config entry, ported from the extension.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { type Config, configPath, splitRef, TIERS, type Tier } from "./config.ts";

// Numbers before b, k, m or t are model sizes (gpt-oss-20b), so they stay part of the family.
const VERSION = /-?\d+([.-]\d+)*(?![\d.]*[bkmt](?![a-z]))/g;
// -0731, -20251001, -05-06: a release date, which must not count as a version.
const DATE = /-?\d{8}|-\d{4}(?![\da-z])|-\d{2}-\d{2}(?![\da-z])/g;
const familyOf = (id: string) => id.replace(VERSION, "");
const versionOf = (id: string) => (id.replace(DATE, "").match(VERSION)?.join(" ").match(/\d+/g) ?? []).map(Number);
function isNewer(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff > 0;
  }
  return false;
}

/** `modelsOf` answers the model ids the provider part of a ref offers now. */
export function upgradeRef(ref: string, modelsOf: (provider: string) => readonly string[]): string {
  const [provider, id] = splitRef(ref);
  const best = modelsOf(provider)
    .filter((candidate) => familyOf(candidate) === familyOf(id) && candidate.search(DATE) < 0)
    .reduce((a, b) => (isNewer(versionOf(b), versionOf(a)) ? b : a), id);
  return `${provider}/${best}`;
}

export type Upgrade = { id: string; key: Tier | "vision"; refs: string[]; note: string };
export function upgradesOf(config: Config, modelsOf: (provider: string) => readonly string[]): Upgrade[] {
  const upgrades: Upgrade[] = [];
  for (const [id, plan] of config.routers) {
    for (const key of [...TIERS, "vision"] as const) {
      const refs = key === "vision" ? plan.vision : plan.tiers[key];
      const next = refs.map((ref) => upgradeRef(ref, modelsOf));
      const moves = refs.flatMap((ref, at) => (next[at] === ref ? [] : [`${ref} -> ${next[at]}`]));
      if (moves.length) upgrades.push({ id, key, refs: [...new Set(next)], note: `${id} ${key}: ${moves.join(", ")}` });
    }
  }
  return upgrades;
}

/** Rewrites only the lists that changed, in the file a symlink points at, never leaving half a file. */
export function writeUpgrades(upgrades: readonly Upgrade[], path = configPath()): void {
  const exists = existsSync(path);
  type Block = { tiers?: Record<string, string[]>; vision?: string[] };
  const raw = (exists ? JSON.parse(readFileSync(path, "utf8")) : {}) as Record<string, Block | null>;
  for (const { id, key, refs } of upgrades)
    raw[id] = key === "vision" ? { ...raw[id], vision: refs } : { ...raw[id], tiers: { ...raw[id]?.tiers, [key]: refs } };
  const target = exists ? realpathSync(path) : path;
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`, { flag: "wx" });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}
