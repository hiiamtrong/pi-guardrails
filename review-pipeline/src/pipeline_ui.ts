// The review page on 127.0.0.1 and the step model behind it. Ported from Python: same markup, same labels, same
// events file. The page only reads the review; pipeline_step.ts writes it.
import { existsSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isMain } from "./is_main.ts";
import { B, readText } from "./gates/python.ts";
import { Stop } from "./gates/shell.ts";

export const STEPS: [string, string, string][] = [
  ["00", "intake", "PR đúng người, đúng head, đã fetch"],
  ["01", "comments", "mọi review và comment, kể cả bot, đã xếp loại"],
  ["02", "map", "impact map và các điểm ngoài diff"],
  ["03", "verify", "chạy test, trial, mutant, probe có bằng chứng"],
  ["04", "outside-diff", "dữ liệu bị xoá, bước chạy tay, request thật qua service kia"],
  ["05", "draft", "7 điểm, rủi ro chưa kiểm, giọng, bằng chứng"],
  ["06", "post", "pin khớp, người review đã OK, guard"],
  ["07", "after", "comment mới, review so với head"],
];
export const NAME = Object.fromEntries(STEPS.map(([num, name]) => [num, name]));
const PURPOSE = Object.fromEntries(STEPS.map(([num, , purpose]) => [num, purpose]));
const LOGS: Record<string, string> = { "00": "00-intake", "01": "01-comments", "02": "02-impact-map", "03": "03-runs", "04": "04-outside", "06": "06-pin", "07": "07-after" };
const STEP04 = /^(data-|rollout|release-lbl|cross)/;
const LINE = new RegExp(`^(?<pre>[A-Z]+):\\s+(?<st>PASS|FAIL|MANUAL|WARN|INFO|ABORT)${B}\\s*(?<rest>.*)$`, "u");
const ROW = /^(?<num>\d\d)\s+\S+\s+(?<st>PASS|FAIL|ABORT)\s+rc=(?<rc>\d+)/gm;
const LABEL: Record<string, string> = { pass: "XONG", fail: "LỖI", manual: "CHỜ NGƯỜI", running: "ĐANG LÀM", wait: "CHƯA TỚI" };
const ICON: Record<string, string> = { PASS: "✔", FAIL: "✘", ABORT: "✘", MANUAL: "☝", WARN: "⚠", INFO: "·" };
const IDLE_WARN_SECONDS = 300;
export const PORTS = Array.from({ length: 100 }, (_, i) => 8765 + i);

export type Item = { st: string; name: string; msg: string; detail: string[] };
export type Event = { ts: number; step?: string; state?: string; msg?: string; verdict?: string; items?: Item[]; cancelled?: boolean };
export type StepState = { state: string; start: number | null; end: number | null; notes: [number, string][]; items: Item[] | null; msg: string };
export type Meta = { begin: number | null; end: number | null; endMsg: string; cancelled: boolean; last: string | null; lastTs: number | null };

const E = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
const pad = (n: number) => String(n).padStart(2, "0");

// Python's splitlines: it also breaks on form feed, vertical tab and the Unicode line separators.
function splitLines(text: string) {
  const parts = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/);
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

export function parse(path: string): Item[] | null {
  if (!existsSync(path)) return null;
  const items: Item[] = [];
  let last: Item | null = null;
  for (const raw of splitLines(readText(path))) {
    const m = LINE.exec(raw);
    if (m) {
      let name = "";
      let msg = m.groups!.rest!.trim();
      if (m.groups!.pre === "DRAFT") {
        const at = msg.indexOf(" ");
        name = at < 0 ? msg : msg.slice(0, at);
        msg = at < 0 ? "" : msg.slice(at + 1).trim();
      }
      last = { st: m.groups!.st!, name, msg, detail: [] };
      items.push(last);
    } else if (raw.trim() && last !== null && raw.startsWith(" ")) {
      last.detail.push(raw.trim());
    } else if (raw.trim()) {
      last = { st: "INFO", name: "", msg: raw.trim(), detail: [] };
      items.push(last);
    }
  }
  return items;
}

const logTail = (path: string, n = 6) => (existsSync(path) ? splitLines(readText(path)).slice(-n) : []);

export function statusOf(items: Item[] | null) {
  if (items === null) return "wait";
  const sts = new Set(items.map((i) => i.st));
  if (sts.has("FAIL") || sts.has("ABORT")) return "fail";
  return sts.has("MANUAL") ? "manual" : "pass";
}

// The gate runner's ROW lines, one state per two-digit step number.
export function rowStates(text: string): Record<string, string> {
  const rows: Record<string, string> = {};
  for (const m of text.matchAll(ROW)) rows[m.groups!.num!] = m.groups!.st!;
  return rows;
}

export function collect(work: string, rows: Record<string, string>) {
  const steps: Record<string, Item[] | null> = Object.fromEntries(STEPS.map(([num]) => [num, Object.hasOwn(LOGS, num) ? parse(join(work, `${LOGS[num]}.log`)) : null]));
  const draft = parse(join(work, "05-draft.log"));
  const unreported = Object.keys(LOGS).filter((num) => (rows[num] ?? "PASS") !== "PASS" && statusOf(steps[num]!) !== "fail");
  if ((rows["05"] ?? "PASS") !== "PASS" && statusOf(draft) !== "fail") unreported.push("05");
  if (draft !== null) {
    steps["04"] = draft.filter((i) => STEP04.test(i.name) || i.name === "consumer");
    steps["05"] = draft.filter((i) => !STEP04.test(i.name));
  }
  for (const num of unreported) {
    const log = join(work, num === "05" ? "05-draft.log" : `${LOGS[num]}.log`);
    const item: Item = { st: "FAIL", name: "gate", detail: logTail(log), msg: `rv pipeline_status báo ${rows[num]} cho bước này nhưng log không có dòng FAIL nào: gate có thể đã chạy hỏng` };
    steps[num] = [...(steps[num] ?? []), item];
  }
  return steps;
}

export function readEvents(path: string): Event[] {
  if (!existsSync(path)) return [];
  const out: Event[] = [];
  for (const line of splitLines(readText(path))) {
    try {
      out.push(JSON.parse(line));
    } catch {
      // A line still being written is skipped, the next read gets it whole.
    }
  }
  return out;
}

export function model(events: Event[]) {
  const steps: Record<string, StepState> = Object.fromEntries(STEPS.map(([num]) => [num, { state: "wait", start: null, end: null, notes: [], items: null, msg: "" }]));
  const meta: Meta = { begin: null, end: null, endMsg: "", cancelled: false, last: null, lastTs: null };
  for (const ev of events) {
    const kind = ev.state;
    const num = ev.step;
    meta.lastTs = ev.ts ?? meta.lastTs;
    if (kind === "begin") meta.begin = ev.ts;
    else if (kind === "end") {
      meta.end = ev.ts;
      meta.endMsg = ev.msg ?? "";
      meta.cancelled = ev.cancelled === true;
    } else if (num !== undefined && Object.hasOwn(steps, num)) {
      const s = steps[num];
      meta.last = num;
      if (kind === "start") Object.assign(s, { state: "running", start: ev.ts, end: null, notes: [], items: null, msg: ev.msg ?? "" });
      else if (kind === "note") s.notes.push([ev.ts, ev.msg ?? ""]);
      else if (kind === "done") Object.assign(s, { state: ev.verdict ?? "fail", end: ev.ts, items: ev.items ?? [] });
    }
  }
  // The pipeline runs one step at a time. A step the agent reopened and left open is abandoned once a later step moves
  // on or the review ends; leaving it "running" would show two steps in progress, or a finished review as busy.
  for (const num of STEPS.map(([n]) => n).filter((n) => steps[n]!.state === "running")) {
    if (meta.end || STEPS.some(([m]) => m > num && steps[m]!.state !== "wait")) steps[num]!.state = "wait";
  }
  return { steps, meta };
}

// Three or more identical gate failures collapse into one row that names the places, so a 40-file rename reads as one line.
export function group(items: Item[]): Item[] {
  const reason = (i: Item) => {
    const at = i.msg.lastIndexOf("': ");
    return at < 0 ? i.msg : i.msg.slice(at + 3);
  };
  const key = (i: Item) => JSON.stringify([i.st, i.name, reason(i)]);
  const counts = new Map<string, Item[]>();
  for (const i of items) {
    if ((i.st === "FAIL" || i.st === "ABORT") && i.msg.includes("': ")) counts.set(key(i), [...(counts.get(key(i)) ?? []), i]);
  }
  const out: Item[] = [];
  const done = new Set<string>();
  for (const i of items) {
    const k = key(i);
    const same = counts.get(k);
    if (!same || same.length < 3) out.push(i);
    else if (!done.has(k)) {
      done.add(k);
      const where = same.map((x) => x.msg.split(": ")[0]!);
      out.push({ st: i.st, name: i.name, msg: `${where.length} lần: ${reason(i)}`, detail: where });
    }
  }
  return out;
}

export function fmtSecs(n: number) {
  const secs = Math.trunc(n);
  return secs >= 60 ? `${Math.floor(secs / 60)}m${pad(secs % 60)}s` : `${secs}s`;
}

export const clock = (ts: number) => {
  const d = new Date(ts * 1000);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

// Python's rstrip(': '): the sentence ends with its last word, not a separator left over from an empty note.
const trimTail = (text: string) => text.replace(/[: ]+$/, "");

export function bannerOf(steps: Record<string, StepState>, meta: Meta, now: number, fmt = fmtSecs): [string, string] {
  if (meta.end && meta.cancelled) return ["wait", `Đã huỷ: ${meta.endMsg}`];
  if (meta.end) return ["ok", `Xong: ${meta.endMsg || "review kết thúc"}`];
  const running = STEPS.map(([num]) => num).filter((num) => steps[num]!.state === "running");
  if (running.length) {
    const n = running.at(-1)!;
    const s = steps[n]!;
    const nowDoing = s.notes.length ? s.notes.at(-1)![1] : s.msg;
    const idle = now - (meta.lastTs || s.start!);
    if (idle >= IDLE_WARN_SECONDS) {
      return ["wait", trimTail(`Bước ${n} ${NAME[n]} đang làm nhưng ${fmt(idle)} chưa có ghi chú mới: agent có thể đang chạy lệnh dài hoặc đã dừng (lần cuối: ${nowDoing})`)];
    }
    return ["run", trimTail(`Đang ở bước ${n} ${NAME[n]} (${fmt(now - s.start!)}): ${nowDoing}`)];
  }
  const n = meta.last;
  if (n === null) return ["wait", meta.begin ? "Chưa bắt đầu bước nào" : "Chưa có review nào chạy"];
  const s = steps[n]!;
  if (s.state === "fail") {
    const red = (s.items ?? []).filter((i) => i.st === "FAIL" || i.st === "ABORT").length;
    return ["bad", `Bước ${n} ${NAME[n]} lỗi: ${red} gate đỏ. Sửa rồi chạy lại gate của bước này`];
  }
  if (s.state === "manual") {
    return n === "05" ? ["wait", "Bước 05 draft xong: chờ bạn đọc bản nháp rồi nói OK post"] : ["wait", `Bước ${n} ${NAME[n]} chờ bạn kiểm tay`];
  }
  return ["wait", `Bước ${n} ${NAME[n]} đã xong, bước kế chưa bắt đầu`];
}

function itemHtml(it: Item) {
  const nm = it.name ? `<code>${E(it.name)}</code> ` : "";
  const out = [`<div class="row ${it.st.toLowerCase()}"><span class="i">${ICON[it.st]}</span>${nm}${E(it.msg)}`];
  if (it.detail.length) out.push(`<ul>${it.detail.slice(0, 12).map((d) => `<li>${E(d)}</li>`).join("")}</ul>`);
  out.push("</div>");
  return out.join("");
}

export function render(pr: string, events: Event[], now: number): string {
  const { steps, meta } = model(events);
  const [kind, text] = bannerOf(steps, meta, now);
  const cur = STEPS.map(([num]) => num).find((num) => steps[num]!.state === "running") ?? meta.last;
  const out = ["<div id=\"app\">", `<div class="banner ${kind}">${E(text)}</div>`];
  const started = meta.begin ? `bắt đầu ${clock(meta.begin)} · ` : "";
  out.push(`<div class="meta">PR #${E(pr)} · ${started}cập nhật ${clock(now)}</div><div class="flow">`);
  for (const [num, name] of STEPS) {
    const s = steps[num]!;
    out.push(`<a href="#s${num}" class="node ${s.state}${num === cur ? " cur" : ""}"><span class="n">${num}</span>${E(name)}<span class="s">${LABEL[s.state]}</span></a>`);
  }
  out.push("</div>");
  for (const [num, name] of STEPS) {
    const s = steps[num]!;
    const timing = s.start ? ` · ${clock(s.start)} · ${fmtSecs((s.end || now) - s.start)}` : "";
    const red = (s.items ?? []).filter((i) => i.st === "FAIL" || i.st === "ABORT").length;
    const opened = ["running", "fail", "manual"].includes(s.state) ? " open" : "";
    out.push(`<details id="s${num}" class="step ${s.state}"${opened}><summary><b>${num} ${E(name)}</b> <span class="tag ${s.state}">${LABEL[s.state]}</span> <span class="purpose">${E(PURPOSE[num]!)}</span>${timing}${red ? ` · ${red} lỗi` : ""}</summary>`);
    if (s.state === "wait") out.push("<p class=\"empty\">Chưa tới bước này.</p>");
    if (s.msg && s.state !== "wait") out.push(`<div class="row info"><span class="i">▶</span>${E(s.msg)}</div>`);
    for (const [ts, msg] of s.notes.slice(-8)) out.push(`<div class="row note"><span class="i">·</span><span class="t">${clock(ts)}</span> ${E(msg)}</div>`);
    for (const it of group(s.items ?? [])) {
      if (it.st === "INFO" && s.state === "pass") continue;
      out.push(itemHtml(it));
    }
    out.push("</details>");
  }
  out.push("<details class=\"step log\"><summary><b>Nhật ký</b> <span class=\"purpose\">mọi sự kiện theo thời gian</span></summary>");
  for (const ev of events.slice(-60)) {
    const label = ev.step !== undefined && Object.hasOwn(steps, ev.step) ? ev.step : "-";
    out.push(`<div class="row note"><span class="t">${clock(ev.ts)}</span> <code>${E(label)} ${E(String(ev.state))}</code> ${E(String(ev.msg ?? ""))}</div>`);
  }
  out.push("</details></div>");
  return out.join("\n");
}

export const pageHtml = (pr: string, app: string) => `<!doctype html><html lang="vi"><meta charset="utf-8"><title>Review #${pr}</title>
<style>
body{font:14px/1.45 -apple-system,Segoe UI,sans-serif;margin:0;padding:18px;background:#f6f7f9;color:#1d2330}
.banner{padding:12px 16px;border-radius:8px;font-size:16px;font-weight:600;margin-bottom:8px}
.banner.bad{background:#fde8e8;color:#9b1c1c}.banner.wait{background:#fff4d6;color:#7a5600}.banner.ok{background:#dcf5e3;color:#0f5c2b}.banner.run{background:#e0ecff;color:#123d99}
.meta{color:#5b6475;margin-bottom:12px}
.flow{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:16px}
.node{flex:1 1 110px;min-width:110px;padding:8px 10px;border-radius:8px;text-decoration:none;color:inherit;background:#eceef2;border:2px solid transparent;display:flex;flex-direction:column}
.node .n{font-size:11px;color:#5b6475}.node .s{font-size:11px;margin-top:2px;font-weight:600}
.node.pass{background:#dcf5e3}.node.fail{background:#fde8e8}.node.manual{background:#fff4d6}.node.running{background:#e0ecff}.node.wait{color:#7a8394}
.node.cur{border-color:#1d4ed8}
.step{background:#fff;border:1px solid #dfe3ea;border-radius:8px;margin-bottom:8px;padding:6px 12px}
.step.fail{border-left:5px solid #d93025}.step.manual{border-left:5px solid #e0a100}.step.pass{border-left:5px solid #1a9c4b}.step.running{border-left:5px solid #1d4ed8}
summary{cursor:pointer;padding:4px 0}.purpose{color:#5b6475;margin-left:6px}
.tag{font-size:11px;font-weight:700;padding:2px 7px;border-radius:10px;background:#e8eaef}
.tag.fail{background:#d93025;color:#fff}.tag.pass{background:#1a9c4b;color:#fff}.tag.manual{background:#e0a100;color:#fff}.tag.running{background:#1d4ed8;color:#fff}
.row{padding:5px 8px;margin:3px 0;border-radius:5px;word-break:break-word}
.row.fail,.row.abort{background:#fdecea}.row.manual{background:#fff8e1}.row.warn{background:#fff3e0}.row.pass{color:#3f6b4f}.row.info{background:#eef3ff}.row.note .t{color:#7a8394;font-size:12px}
.row .i{display:inline-block;width:18px;font-weight:700}
code{background:#eef0f4;padding:1px 5px;border-radius:4px}
ul{margin:4px 0 2px 24px;padding:0;font-size:13px;color:#4a5365}li{overflow-wrap:anywhere}.empty{color:#7a8394}
</style><body>
${app}
<script>
const chosen=new Map();let last=null;
document.addEventListener('click',e=>{const s=e.target.closest('summary');if(s){const d=s.parentElement;setTimeout(()=>chosen.set(d.id,d.open))}});
setInterval(async()=>{try{const t=await (await fetch(location.pathname,{cache:'no-store'})).text();if(t===last)return;last=t;
const n=new DOMParser().parseFromString(t,'text/html').getElementById('app');if(!n)return;
document.getElementById('app').replaceWith(n);
document.querySelectorAll('details').forEach(d=>{if(chosen.has(d.id))d.open=chosen.get(d.id)});}catch(e){}},2000);
</script></html>`;

export const page = (pr: string, work: string) => pageHtml(pr, render(pr, readEvents(join(work, "events.jsonl")), Date.now() / 1000));

// Connecting is the check that also sees a listener on 0.0.0.0: Node sets SO_REUSEADDR on its own listeners, so a bind
// alone would take a port away from a wildcard server that Python's bind refused.
export const portOpen = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 300 });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
  });

// The first candidate that is free and still listens after the probe; a port taken in between is the next candidate.
export async function bind(handler: (req: IncomingMessage, res: ServerResponse) => void, candidates: number[] = PORTS): Promise<Server> {
  for (const candidate of candidates) {
    if (await portOpen(candidate)) continue;
    const server = createServer(handler);
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => reject(error);
        server.once("error", failed);
        server.listen(candidate, "127.0.0.1", () => {
          server.off("error", failed);
          resolve();
        });
      });
      return server;
    } catch {
      // Lost the port between the probe and the listen: try the next one.
    }
  }
  throw new Stop(`không còn cổng trống trong ${candidates[0]}-${candidates.at(-1)}`, 1);
}

export async function serve(pr: string, work: string, port: number) {
  const own = new Set<string>();
  const server = await bind((req, res) => {
    if (!own.has(req.headers.host ?? "")) {
      res.writeHead(403).end();
      return;
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    const data = Buffer.from(page(pr, work));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": data.length }).end(data);
  }, port ? [port] : PORTS);
  const bound = (server.address() as AddressInfo).port;
  own.add(`127.0.0.1:${bound}`).add(`localhost:${bound}`);
  writeFileSync(join(work, "ui.port"), String(bound));
  console.log(`http://127.0.0.1:${bound}`);
}

export async function main(argv: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { work: { type: "string" }, port: { type: "string" }, once: { type: "string" } } });
  } catch (error) {
    throw new Stop(`pipeline_ui: ${(error as Error).message}`, 2);
  }
  const { values, positionals } = parsed;
  const [pr] = positionals;
  if (!pr || !values.work) throw new Stop("usage: pipeline_ui.ts <pr> --work <dir> [--port N] [--once FILE]", 2);
  if (values.once) writeFileSync(values.once, page(pr, values.work));
  else await serve(pr, values.work, Number(values.port ?? 0));
}

if (isMain(import.meta)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Stop ? error.message : error);
    process.exitCode = error instanceof Stop ? error.code : 1;
  });
}
