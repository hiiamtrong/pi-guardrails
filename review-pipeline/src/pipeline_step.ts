// `rv pipeline_step`, the step runner the /review-pr extension calls. Ported from Python: same subcommands, exit codes and events
// file. The tools folder comes from the launcher as the first argument, because project overrides live there.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isMain } from "./is_main.ts";
import { collect, type Event, type Item, group, model, NAME, parse, portOpen, readEvents, rowStates, STEPS, statusOf, bannerOf, fmtSecs } from "./pipeline_ui.ts";
import { alive, Stop } from "./gates/shell.ts";
import { prepare } from "./prepare.ts";

const GATES: Record<string, string> = { "00": "00", "01": "01", "02": "02", "03": "03", "04": "05", "05": "05", "06": "06", "07": "07" };
const RED_GATE = 10;
const HEAD_MOVED = 5;
const LOCK_WAIT_MS = 30_000;
const MARK: Record<string, string> = { pass: "✔", fail: "✘", manual: "☝", running: "▶", wait: "·" };
const ENGINE = join(dirname(fileURLToPath(import.meta.url)), "..");
const UI_SRC = join(dirname(fileURLToPath(import.meta.url)), "pipeline_ui.ts");

let tools = "";

const pad = (n: number) => String(n).padStart(2, "0");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A missing file is the normal case for every reader here, so it reads as empty rather than an error.
const readOr = (path: string) => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
};

export function repoRoot(): string {
  if (!process.env.RV) throw new Stop("ABORT: set RV to the review checkout (the /review-pr extension does)", 1);
  return process.env.RV;
}

const ruleRoots = () => (process.env.RULES ?? "").split(delimiter).filter(Boolean);
const workDir = (pr: string) => join(repoRoot(), "reports", "reviews", "evidence", pr, "gates");

// The file is written once per event, so a clock in it would stand still: a running time is written as
// {{since:<epoch>}} for the reader (the /review-pr extension) to turn into the time that has passed.
export function widgetLines(pr: string, events: Event[], now: number): string[] {
  const { steps, meta } = model(events);
  const since = (secs: number) => `{{since:${Math.trunc(now - secs)}}}`;
  const lines = [`Review #${pr}: ${bannerOf(steps, meta, now, since)[1]}`];
  for (const [num, name] of STEPS) {
    const s = steps[num]!;
    const red = (s.items ?? []).filter((i) => i.st === "FAIL" || i.st === "ABORT").length;
    let took = "";
    if (s.state === "running") took = ` (${since(now - s.start!)})`;
    else if (s.start && s.end) took = ` (${fmtSecs(s.end - s.start)})`;
    lines.push(`${MARK[s.state]} ${num} ${name}${took}${s.state === "fail" && red ? ` (${red} gate đỏ)` : ""}`);
  }
  return lines;
}

export function emit(work: string, pr: string, step: string, state: string, msg = "", extra: Record<string, unknown> = {}) {
  mkdirSync(work, { recursive: true });
  // Rewritten at every event: a pi restarted in another pane takes the review over, while its pid would go stale.
  if (process.env.ORCA_PANE_KEY) writeFileSync(join(work, "orca_pane"), process.env.ORCA_PANE_KEY);
  const event = { ts: Date.now() / 1000, step, state, msg, ...extra };
  appendFileSync(join(work, "events.jsonl"), JSON.stringify(event) + "\n");
  const tmp = join(work, `widget.txt.${process.pid}.tmp`);
  writeFileSync(tmp, widgetLines(pr, readEvents(join(work, "events.jsonl")), Date.now() / 1000).join("\n") + "\n");
  renameSync(tmp, join(work, "widget.txt"));
}

// Only the process that makes the marker may remove this holder's lock: two that both saw it dead would otherwise
// remove each other's new one.
// shortcut: a process killed while it holds the marker leaves it, and begin then stops after 30s naming the file.
// Expire markers by age if that ever happens.
function removeStale(lock: string, mine: string, holder: number) {
  const marker = `${lock}.takeover-${holder}`;
  try {
    linkSync(mine, marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
  try {
    // Read again: the lock may have changed hands since the holder was seen dead.
    // Object.is, so that a lock holding no number (NaN) is removed too.
    if (Object.is(Number(readOr(lock)), holder)) rmSync(lock, { force: true });
  } finally {
    rmSync(marker, { force: true });
  }
  return true;
}

// Python's fcntl.flock is not in Node. A lock file made with link() holds its pid from the start. An empty one was
// left by the Python runner, which never removed it, so it has no holder.
async function locked<T>(work: string, body: () => Promise<T>): Promise<T> {
  mkdirSync(work, { recursive: true });
  const lock = join(work, "begin.lock");
  const mine = join(work, `begin.lock.${process.pid}.tmp`);
  writeFileSync(mine, String(process.pid));
  let acquired = false;
  // A dead holder's pid can be reused by an unrelated process, so the wait has an end.
  const deadline = Date.now() + LOCK_WAIT_MS;
  try {
    while (!acquired) {
      try {
        linkSync(mine, lock);
        acquired = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        let holder: number;
        try {
          holder = Number(readFileSync(lock, "utf8"));
        } catch {
          continue; // released between the link and the read
        }
        if (holder > 0 && alive(holder)) await sleep(50);
        else if (!removeStale(lock, mine, holder)) await sleep(50);
        else continue;
        if (Date.now() > deadline) throw new Stop(`ABORT: ${lock} bị giữ quá 30 giây (pid ${holder}). Xoá file đó và ${lock}.takeover-* nếu không còn review nào đang mở.`, 1);
      }
    }
    return await body();
  } finally {
    if (acquired) rmSync(lock, { force: true });
    rmSync(mine, { force: true });
  }
}

function isUiProcess(pid: number) {
  const out = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).stdout;
  // `.py` too: a project's own override, or a server started before the port, is the same UI.
  return /pipeline_ui\.(py|ts)/.test(out);
}

async function liveServer(work: string): Promise<number | null> {
  const pid = Number(readOr(join(work, "ui.pid")));
  const port = Number(readOr(join(work, "ui.port")));
  return pid && port && alive(pid) && isUiProcess(pid) && (await portOpen(port)) ? port : null;
}

async function ensureServer(pr: string, work: string): Promise<[string, boolean]> {
  const live = await liveServer(work);
  if (live) return [`http://127.0.0.1:${live}`, false];
  rmSync(join(work, "ui.pid"), { force: true });
  rmSync(join(work, "ui.port"), { force: true });
  const log = openSync(join(work, "ui.log"), "w");
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", UI_SRC, pr, "--work", work], { detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  child.unref();
  writeFileSync(join(work, "ui.pid"), String(child.pid));
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Stop(`ABORT: UI thoát ngay (mã ${child.exitCode ?? child.signalCode}), xem ${join(work, "ui.log")}`, 1);
    }
    const port = Number(readOr(join(work, "ui.port")));
    if (port && (await portOpen(port))) return [`http://127.0.0.1:${port}`, true];
    await sleep(100);
  }
  throw new Stop(`ABORT: UI không lên sau 10 giây, xem ${join(work, "ui.log")}`, 1);
}

async function revive(pr: string, work: string) {
  if (existsSync(join(work, "ui.pid")) && !(await liveServer(work))) await locked(work, () => ensureServer(pr, work));
}

function openBrowser(url: string) {
  // No browser here is not an error: the URL is printed either way. spawnSync reports a missing opener without throwing.
  spawnSync(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore", timeout: 10_000 });
}

const stamp = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

async function cmdBegin(a: Args) {
  const work = workDir(a.pr);
  const started = await locked(work, async () => {
    const ownerFile = join(work, "owner");
    const other = a.owner && existsSync(ownerFile) ? Number(readOr(ownerFile)) || null : null;
    // A finished review keeps no one out: its Pi may stay open for hours.
    const finished = readEvents(join(work, "events.jsonl")).some((e) => e.state === "end");
    if (other && other !== a.owner && !finished && alive(other) && !a.takeover) {
      throw new Stop(`review #${a.pr} đang chạy ở tiến trình pi ${other}. Thêm --takeover nếu chắc tiến trình đó không còn dùng nó.`, 3);
    }
    if (a.owner) writeFileSync(ownerFile, String(a.owner));
    const events = join(work, "events.jsonl");
    const existing = readEvents(events);
    const resumed = existing.length > 0 && !existing.some((e) => e.state === "end") && !a.restart;
    if (existing.length && !resumed) renameSync(events, join(work, `events-${stamp(new Date())}.jsonl`));
    let next: string | null = "00";
    let done: string[] = [];
    let waiting: string | null = null;
    if (resumed) {
      const { steps } = model(existing);
      emit(work, a.pr, "-", "resume", `tiếp tục review #${a.pr}`);
      const ids = STEPS.map(([num]) => num);
      next = ids.find((num) => steps[num]!.state !== "pass") ?? null;
      done = ids.filter((num) => steps[num]!.state === "pass");
      waiting = next && steps[next]!.state === "manual" ? next : null;
    } else {
      emit(work, a.pr, "-", "begin", `review #${a.pr} bắt đầu`);
    }
    const [url, opened] = await ensureServer(a.pr, work);
    return { url, opened, resumed, next, done, waiting };
  });
  if (started.opened && !a.noOpen) openBrowser(started.url);
  console.log(JSON.stringify({ url: started.url, widget: join(work, "widget.txt"), resumed: started.resumed, next: started.next, done: started.done, waiting: started.waiting }));
}

function checkStep(step: string) {
  if (!Object.hasOwn(NAME, step)) throw new Stop(`ABORT: bước '${step}' không có, dùng một trong ${Object.keys(NAME).join(" ")}`, 1);
}

// Stops a step that would run on an older head than GitHub has now. Step 00 is how a review takes the new one.
function headGuard(pr: string, step: string, work: string) {
  // 07 reads back a review that is already posted and reports a moved head itself (after_post); stopping it would leave `end` refused.
  if (step === "00" || step === "07") return;
  const r = spawnSync(join(tools, "rv"), ["check_head", pr], { env: { ...process.env, WORK: work }, encoding: "utf8", timeout: 60_000 });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return; // a gh that hangs says nothing about the head
  if (r.error) throw r.error;
  if (r.status === HEAD_MOVED) {
    const message = r.stderr.trim();
    emit(work, pr, step, "note", message);
    throw new Stop(message, HEAD_MOVED);
  }
}

// Sorted by name within each rule root, the order the shell glob gave; .rules.md files are read by the agent, not as guides.
function stepGuides(root: string, step: string): string[] {
  const dir = join(root, "steps");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith(`${step}-`) && name.endsWith(".md") && !name.endsWith(".rules.md"))
    .sort()
    .map((name) => join(dir, name));
}

async function cmdStart(a: Args) {
  checkStep(a.step);
  headGuard(a.pr, a.step, workDir(a.pr));
  emit(workDir(a.pr), a.pr, a.step, "start", a.msg);
  await revive(a.pr, workDir(a.pr));
  const roots = ruleRoots();
  const guide = roots.flatMap((root) => stepGuides(root, a.step))[0];
  console.log(guide ? readFileSync(guide, "utf8") : `(không có file hướng dẫn cho bước ${a.step})`);
  if (["02", "03", "04", "05"].includes(a.step)) {
    // tools may be an older folder, so the guide also comes from the engine the scripts link to.
    const impact = [join(tools, "consumer-impact.md"), join(ENGINE, "consumer-impact.md")].find((p) => existsSync(p));
    if (!impact) throw new Stop("ABORT: không có consumer-impact.md trong tools hay engine", 1);
    console.log("\n" + readFileSync(impact, "utf8"));
  }
  console.log("\nThư mục rule, ưu tiên từ trên xuống (file nào có ở cả hai thì lấy bản trên): " + roots.join(", "));
}

async function cmdNote(a: Args) {
  checkStep(a.step);
  emit(workDir(a.pr), a.pr, a.step, "note", a.msg);
  await revive(a.pr, workDir(a.pr));
  console.log("ok");
}

// One ledger line per infrastructure item. spawnSync does not throw on a missing or hung recorder, so the verdict stands.
function recordInfra(pr: string, step: string, items: Item[]) {
  const head = readOr(join(workDir(pr), "head.sha"));
  for (const item of items) {
    const broken = item.msg.startsWith("rv pipeline_status báo"); // red row, no FAIL line: the last log line names the cause
    if (item.st !== "ABORT" && !broken && !item.msg.startsWith("gate của bước này không chạy")) continue;
    let message = item.st === "ABORT" ? `ABORT: ${item.msg}` : item.msg;
    if (broken && item.detail.length) message += `: ${item.detail.at(-1)}`;
    const argv = ["record", "--component", "gate", "--step", step, "--pr", pr, "--message", message];
    if (head) argv.push("--head", head);
    spawnSync(process.env.RV_BIN || join(tools, "rv"), argv, { env: { ...process.env, RV: repoRoot() }, stdio: "ignore", timeout: 30_000 });
  }
}

async function cmdDone(a: Args): Promise<number> {
  checkStep(a.step);
  const work = workDir(a.pr);
  headGuard(a.pr, a.step, work);
  await revive(a.pr, work);
  const enabled = (process.env.GATES ?? "").split(/\s+/).filter(Boolean);
  if (enabled.length && a.step !== "00" && !enabled.includes(GATES[a.step]!)) {
    const items: Item[] = [{ st: "INFO", name: "", msg: "không có gate máy cho bước này (pipeline.json): người tự kiểm theo hướng dẫn", detail: [] }];
    emit(work, a.pr, a.step, "done", "", { verdict: "pass", items });
    console.log(`VERDICT bước ${a.step} ${NAME[a.step]}: pass (không có gate máy)`);
    return 0;
  }
  const only = a.step === "00" ? GATES[a.step] : `00 ${GATES[a.step]}`;
  const r = spawnSync(join(tools, "rv"), ["pipeline_status", a.pr], {
    env: { ...process.env, ONLY: only, WORK: work, RV: repoRoot(), CALLER_RECORDS: "1" },
    encoding: "utf8",
    timeout: 900_000,
  });
  if (r.error) throw r.error; // a timed-out gate runner ends the step without a verdict, as before
  const rows = rowStates(r.stdout);
  let items: Item[];
  if (![0, 1].includes(r.status ?? -1) || !Object.keys(rows).length) {
    const reason = r.stderr.trim().split("\n").at(-1) || "không rõ lý do";
    items = [{ st: "ABORT", name: "", msg: `rv pipeline_status dừng với exit ${r.status}: ${reason}`, detail: [] }];
  } else {
    items = collect(work, rows)[a.step] ?? [{ st: "FAIL", name: "gate", msg: "gate của bước này không chạy, không có log", detail: [] }];
    if (a.step !== "00") {
      const stale = (parse(join(work, "00-intake.log")) ?? []).filter((i) => i.st === "FAIL" || i.st === "ABORT");
      items = [...stale.map((i) => ({ ...i, name: "intake" })), ...items];
    }
  }
  recordInfra(a.pr, a.step, items);
  const verdict = statusOf(items);
  emit(work, a.pr, a.step, "done", "", { verdict, items });
  for (const it of group(items)) {
    if (["FAIL", "ABORT", "MANUAL", "WARN"].includes(it.st)) {
      console.log(`${it.st.padEnd(6)} ${it.name} ${it.msg}`.trimEnd());
      for (const d of it.detail.slice(0, 6)) console.log(`         ${d}`);
    }
  }
  console.log(`VERDICT bước ${a.step} ${NAME[a.step]}: ${verdict}`);
  return verdict === "fail" ? RED_GATE : 0;
}

function cmdStop(a: Args) {
  const work = workDir(a.pr);
  const pidFile = join(work, "ui.pid");
  if (!existsSync(pidFile)) {
    console.log("không có UI đang chạy");
    return 0;
  }
  const pid = Number(readOr(pidFile));
  if (pid && alive(pid) && isUiProcess(pid)) {
    process.kill(pid, "SIGTERM");
    console.log("ok");
  } else if (pid && alive(pid)) {
    console.log(`pid ${pid} không phải server UI nên không dừng, chỉ xoá file pid`);
  } else {
    console.log("server UI đã tắt từ trước");
  }
  rmSync(pidFile, { force: true });
  rmSync(join(work, "ui.port"), { force: true });
  return 0;
}

// A kept test pod holds CPU on the node until its deadline. Best effort: spawnSync does not throw, so ending a review never fails on it.
function releasePods(pr: string) {
  spawnSync(join(tools, "rv"), ["k3s", "release", pr], { stdio: "ignore", timeout: 30_000 });
}

// Step 06 ends the same whether or not the post happened, or not at all, so tools outside (Plugboard) learn of it from step 07 alone.
function cmdEnd(a: Args) {
  const events = readEvents(join(workDir(a.pr), "events.jsonl"));
  const posted = events.map((e) => e.step === "06" && (e.state === "start" || e.state === "done")).lastIndexOf(true);
  const checked = events.slice(posted + 1).some((e) => e.step === "07" && (e.state === "start" || (e.state === "done" && e.verdict === "pass")));
  if (posted >= 0 && !checked)
    throw new Stop('rv pipeline_step end: bước 06 đã chạy mà bước 07 chưa chạy, bên ngoài sẽ tưởng review chưa post. Đã post: thêm dòng "- Trạng thái: **đã post" vào draft rồi chạy bước 07. Không post: dùng action=cancel kèm lý do.', 2);
  emit(workDir(a.pr), a.pr, "-", "end", a.msg);
  releasePods(a.pr);
  console.log("ok");
}

// Still an "end" event, so every reader that frees or restarts a finished review needs no change.
function cmdCancel(a: Args) {
  if (!a.msg.trim()) throw new Stop("rv pipeline_step cancel: cần --msg <lý do>", 2);
  emit(workDir(a.pr), a.pr, "-", "end", a.msg, { cancelled: true });
  releasePods(a.pr);
  console.log("ok");
}

type Args = { cmd: string; pr: string; step: string; msg: string; noOpen: boolean; restart: boolean; takeover: boolean; owner: number | undefined };

// The argument shapes argparse enforced: a step is positional only for start, note and done, and the begin flags
// are refused elsewhere (exit 2, as argparse did).
const COMMANDS: Record<string, string[]> = { begin: ["pr"], start: ["pr", "step"], note: ["pr", "step"], done: ["pr", "step"], end: ["pr"], cancel: ["pr"], stop: ["pr"], prepare: ["pr"] };

function parseCli(argv: string[]): Args {
  const [cmd, ...rest] = argv;
  if (!cmd || !Object.hasOwn(COMMANDS, cmd)) throw new Stop(`usage: rv pipeline_step {${Object.keys(COMMANDS).join(",")}} ...`, 2);
  // parseArgs refuses a separate value that starts with "-", which argparse took: notes are often written as list items.
  const args = rest.reduce<string[]>((all, arg) => (all.at(-1) === "--msg" ? [...all.slice(0, -1), `--msg=${arg}`] : [...all, arg]), []);
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { msg: { type: "string" }, "no-open": { type: "boolean" }, restart: { type: "boolean" }, takeover: { type: "boolean" }, owner: { type: "string" } },
    });
  } catch (error) {
    throw new Stop(`rv pipeline_step ${cmd}: ${(error as Error).message}`, 2);
  }
  const { values, positionals } = parsed;
  const names = COMMANDS[cmd]!;
  if (positionals.length !== names.length) throw new Stop(`rv pipeline_step ${cmd}: cần ${names.join(" ")}`, 2);
  if (cmd !== "begin" && (values["no-open"] || values.restart || values.takeover || values.owner !== undefined)) {
    throw new Stop(`rv pipeline_step ${cmd}: flag này chỉ dùng với begin`, 2);
  }
  const owner = values.owner === undefined ? undefined : Number(values.owner);
  if (owner !== undefined && !Number.isInteger(owner)) throw new Stop(`rv pipeline_step: --owner phải là số nguyên, không phải ${values.owner}`, 2);
  return {
    cmd,
    pr: positionals[0]!,
    step: positionals[1] ?? "",
    msg: values.msg ?? "",
    noOpen: values["no-open"] ?? false,
    restart: values.restart ?? false,
    takeover: values.takeover ?? false,
    owner,
  };
}

// argv[0] is the tools folder the launcher runs from, the rest is the command line.
export async function main(argv: string[]): Promise<number> {
  tools = argv[0] ?? "";
  const a = parseCli(argv.slice(1));
  switch (a.cmd) {
    case "begin":
      await cmdBegin(a);
      return 0;
    case "start":
      await cmdStart(a);
      return 0;
    case "note":
      await cmdNote(a);
      return 0;
    case "done":
      return cmdDone(a);
    case "prepare":
      return prepare(tools, a.pr);
    case "end":
      cmdEnd(a);
      return 0;
    case "cancel":
      cmdCancel(a);
      return 0;
    default:
      return cmdStop(a);
  }
}

if (isMain(import.meta)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Stop ? error.message : error);
      process.exitCode = error instanceof Stop ? error.code : 1;
    },
  );
}
