// Resting models, shared by every session's worker: one small file per entry, so writers never need a lock.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Cooldowns = { until(key: string): number; rest(key: string, until: number): void };

export function fileCooldowns(
  dir = process.env.PI_ROAM_AUTO_ROUTER_STATE ?? join(homedir(), ".cache", "pi-roam-auto-router"),
): Cooldowns {
  const memory = new Map<string, number>();
  const fileOf = (key: string) => join(dir, createHash("sha256").update(key).digest("hex"));
  const until = (key: string): number => {
    let saved = 0;
    try {
      saved = Number(readFileSync(fileOf(key), "utf8")) || 0;
    } catch {
      // No entry, or an unreadable one: what this worker saw still counts.
    }
    return Math.max(saved, memory.get(key) ?? 0);
  };
  return {
    until,
    rest: (key, end) => {
      if (end <= until(key)) return;
      memory.set(key, end);
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const temp = join(dir, `${randomUUID()}.tmp`);
        writeFileSync(temp, String(end), { mode: 0o600 });
        renameSync(temp, fileOf(key));
      } catch {
        // Sharing is an optimisation: a read-only home must not fail the turn.
      }
    },
  };
}
