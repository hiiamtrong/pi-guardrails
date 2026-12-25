// Which errors rest a model or a whole plan, and for how long: ported from extensions/session/auto-router.ts.
import type { PlanWindow } from "./config.ts";

const QUOTA =
  /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|quota|usage.?limit|insufficient_quota|out of budget|billing|"code"\s*:\s*"?1308(?![0-9])/i;
const OVERLOAD = /overload|capacity|server_busy|high demand/i;
const TRANSPORT =
  /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|socket hang up|connection (dropped|reset|refused|error|closed)|fetch failed|stream error/i;
const PLAN_EXHAUSTED =
  /usage.?limit|weekly limit|seven_day(?![a-z_])|insufficient_quota|out of budget|billing|available balance|quota exceeded|"code"\s*:\s*"?1308(?![0-9])/i;
const REFUSED = /not supported when using|hosted outside|model_not_found/i;
const PLAN_ENDED = /subscription\b[\s\S]{0,80}?\bhas ended/i;
const WEEKLY = /weekly limit|seven_day(?![a-z_])/i;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const SHORT_REST_MS = 2 * MINUTE;
const PLAN_REST_MS: Record<PlanWindow, number> = { "5h": 30 * MINUTE, day: 2 * HOUR, month: 6 * HOUR };
const MAX_WEEK_MS = 8 * 24 * HOUR;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const RESET_AT = /resets ([a-z]{3})[a-z]* (\d{1,2}) at (\d{1,2})(?::(\d{2}))?\s*([ap])m(?: \(([^)]+)\))?/i;

/** The wait a weekly limit names ("resets Dec 12 at 2am (Asia/Saigon)"), if it can be read. */
function untilReset(error: string, now: number): number | undefined {
  const found = RESET_AT.exec(error);
  if (!found) return undefined;
  const [, month = "", day, hour, minute = "0", half = "", zone] = found;
  const monthIndex = MONTHS.indexOf(month.toLowerCase());
  if (monthIndex < 0) return undefined;
  const hours = (Number(hour) % 12) + (half.toLowerCase() === "p" ? 12 : 0);
  try {
    const clock = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    });
    const year = new Date(now).getUTCFullYear();
    for (const candidate of [year, year + 1]) {
      const wall = Date.UTC(candidate, monthIndex, Number(day), hours, Number(minute));
      const parts = new Map(clock.formatToParts(wall).map((part) => [part.type as string, Number(part.value)]));
      const part = (name: string) => parts.get(name) ?? 0;
      const shown = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"));
      const at = wall - (shown - wall);
      if (at > now) return at - now <= MAX_WEEK_MS ? at - now : undefined;
    }
  } catch {
    // An unknown zone name throws; the caller waits a day.
  }
  return undefined;
}

/** How long `error` rests the model, and every model of its provider (0: not at all). */
export function restFor(error: string, window: PlanWindow = "5h", now = Date.now()): { model: number; plan: number } {
  if (PLAN_ENDED.test(error)) return { model: 6 * HOUR, plan: 6 * HOUR };
  const model = REFUSED.test(error) ? 6 * HOUR : QUOTA.test(error) ? 30 * MINUTE : OVERLOAD.test(error) ? SHORT_REST_MS : 0;
  if (!PLAN_EXHAUSTED.test(error)) return { model, plan: 0 };
  return { model, plan: WEEKLY.test(error) ? (untilReset(error, now) ?? 24 * HOUR) : PLAN_REST_MS[window] };
}

export const isTransport = (error: string) => TRANSPORT.test(error);

/** Why the router left a model, in the words of its notice: never the error's own text. */
export function switchReason(error: string): string {
  if (PLAN_ENDED.test(error)) return "subscription ended";
  if (QUOTA.test(error) || PLAN_EXHAUSTED.test(error)) return "rate limit or quota";
  if (OVERLOAD.test(error)) return "overload";
  if (TRANSPORT.test(error)) return "connection errors";
  if (REFUSED.test(error)) return "model or region unavailable";
  return "request failed";
}
