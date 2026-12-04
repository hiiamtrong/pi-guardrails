import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const mod = await import("../extensions/idle-sleep.ts");
const { parseChildProcesses, reclaimable, pickReclaimable, default: idleSleep } = mod;
type ChildProcess = import("../extensions/idle-sleep.ts").ChildProcess;

// Columns as `/bin/ps -axo pid=,ppid=,command=` prints them, including the leading spaces the format pads with.
const psOutput = [
  "   12  1 /Users/me/.pi/agent/git/github.com/hiiamtrong/pi-claude-bridge/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude --output-format stream-json",
  "   13  1 node /Users/me/.nvm/versions/node/v24.15.0/bin/pyright-langserver --stdio",
  "   14  1 node /Users/me/.nvm/versions/node/v24.15.0/bin/pyright-langserver --stdio",
  "   15  1 /bin/sh -c which gopls",
  "   16  2 node /Users/me/.pi/agent/npm/node_modules/pi-mcp-adapter/dist/index.js",
  "   17  2 sleep 30",
].join("\n");

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A real child, named like a language server so the allowlist matches it, is what the timer has to kill. It is a symlink to /bin/sleep:
// a copy loses the code signature it is killed for on Apple silicon, which would look like the timer working.
function startHelper() {
  const dir = mkdtempSync(join(tmpdir(), "idle-sleep-"));
  const helperPath = join(dir, "pyright-langserver");
  symlinkSync("/bin/sleep", helperPath);
  const child = spawn(helperPath, ["30"], { stdio: "ignore" });
  // exitCode stays null for a child killed by a signal, so "still running" has to come from the exit event and not from that field.
  const state = { exited: false, signal: null as NodeJS.Signals | null };
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on("exit", (code, signal) => {
      state.exited = true;
      state.signal = signal;
      resolve({ code, signal });
    }),
  );
  return { child, state, exited };
}

function load(env: string) {
  process.env.PI_IDLE_SLEEP_MINUTES = env;
  const handlers: Record<string, (event: any, ctx?: any) => unknown> = {};
  idleSleep({ on: (event: string, handler: any) => (handlers[event] = handler) });
  return handlers;
}

test("parseChildProcesses reads the ps columns and keeps the spaces inside the command", () => {
  const rows = parseChildProcesses(psOutput);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows[1], { pid: 13, ppid: 1, command: "node /Users/me/.nvm/versions/node/v24.15.0/bin/pyright-langserver --stdio" });
  assert.deepEqual(parseChildProcesses("   not a ps row\n"), []);
});

test("a bridge helper and a language server are reclaimable, a shell wrapper naming one is not", () => {
  for (const row of parseChildProcesses(psOutput)) {
    const expected = row.pid === 12 || row.pid === 13 || row.pid === 14;
    assert.equal(reclaimable(row.command), expected, row.command);
  }
});

test("pickReclaimable keeps only this session's own helpers", () => {
  const rows = parseChildProcesses(psOutput);
  assert.deepEqual(
    pickReclaimable(rows, 1).map((row: ChildProcess) => row.pid),
    [12, 13, 14],
  );
  assert.deepEqual(pickReclaimable(rows, 99), []);
});

test("an idle session stops its helpers and leaves everything else running", async () => {
  const helper = startHelper();
  const bystander = spawn("/bin/sleep", ["30"], { stdio: "ignore" });

  const handlers = load("0.001"); // a fraction is accepted: the reader parses the value with Number(), not parseInt
  const notes: string[] = [];
  handlers.session_start({}, { ui: { notify: (message: string) => notes.push(message) } });
  assert.equal((await helper.exited).signal, "SIGTERM", "the helper is stopped by the idle timer");
  assert.match(notes.at(-1) ?? "", /released 1 helper/);
  assert.equal(bystander.exitCode, null);
  assert.equal(bystander.signalCode, null, "a child that is not a helper keeps running");

  bystander.kill("SIGKILL");
  handlers.session_shutdown({});
  delete process.env.PI_IDLE_SLEEP_MINUTES;
});

// Without the re-arm, the deadline set at session_start fires during a turn and kills the language server the turn is using.
test("work in flight pushes the deadline out instead of letting it fire mid-turn", async () => {
  const helper = startHelper();
  const handlers = load("0.05");
  handlers.session_start({}, { ui: { notify: () => {} } });

  await wait(2_000);
  handlers.tool_call({});
  await wait(1_500);
  assert.equal(helper.state.exited, false, "the timer must not fire while the session is working");

  assert.equal((await helper.exited).signal, "SIGTERM", "the helper is stopped once the work stops");
  handlers.session_shutdown({});
  delete process.env.PI_IDLE_SLEEP_MINUTES;
});

test("a sleeping session shows a status that the next activity clears", async () => {
  const helper = startHelper();
  const handlers = load("0.001");
  const status: (string | undefined)[] = [];
  handlers.session_start({}, { ui: { notify: () => {}, setStatus: (_key: string, text?: string) => status.push(text) } });
  await helper.exited;
  await wait(100);
  assert.match(status.at(-1) ?? "", /sleeping since \d\d:\d\d, released 1 helpers/);

  handlers.input({});
  assert.equal(status.at(-1), undefined, "activity wakes the session and removes the status");
  handlers.session_shutdown({});
  delete process.env.PI_IDLE_SLEEP_MINUTES;
});

test("an empty PI_IDLE_SLEEP_MINUTES means the default, not off", () => {
  const handlers = load("");
  assert.ok(handlers.session_start, "the extension still arms its timer");
  handlers.session_shutdown({});
  delete process.env.PI_IDLE_SLEEP_MINUTES;
});

test("a value that is not a number falls back to the default instead of turning the extension off", () => {
  const handlers = load("30m");
  assert.ok(handlers.session_start, "the extension still arms its timer");
  handlers.session_shutdown({});
  delete process.env.PI_IDLE_SLEEP_MINUTES;
});

test("a huge idle window does not overflow into an immediate release", async () => {
  const helper = startHelper();
  const handlers = load("100000");
  handlers.session_start({}, { ui: { notify: () => {} } });

  await wait(200);
  assert.equal(helper.state.exited, false, "the timer must not fire right after the session starts");

  helper.child.kill("SIGKILL");
  await helper.exited;
  handlers.session_shutdown({});
  delete process.env.PI_IDLE_SLEEP_MINUTES;
});

test("PI_IDLE_SLEEP_MINUTES=0 turns the extension off instead of arming a timer at once", () => {
  const handlers = load("0");
  assert.deepEqual(handlers, {});
  delete process.env.PI_IDLE_SLEEP_MINUTES;
});
