import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const mod = await import("../../extensions/session/idle-sleep.ts");
const { parseChildProcesses, reclaimable, pickReclaimable, default: idleSleep } = mod;
type ChildProcess = import("../../extensions/session/idle-sleep.ts").ChildProcess;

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

function load(env: string, exitEnv?: string) {
  process.env.PI_IDLE_SLEEP_MINUTES = env;
  if (exitEnv === undefined) delete process.env.PI_IDLE_EXIT_MINUTES;
  else process.env.PI_IDLE_EXIT_MINUTES = exitEnv;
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

// The exit path prints its resume line from a process "exit" listener; capture it instead of letting the test run print it.
function captureExitHint() {
  const originalOnce = process.once;
  const listeners: (() => void)[] = [];
  process.once = ((event: string, listener: () => void) => {
    if (event === "exit") listeners.push(listener);
    else originalOnce.call(process, event, listener);
    return process;
  }) as typeof process.once;
  return {
    listeners,
    restore: () => {
      process.once = originalOnce;
    },
  };
}

const sessionWith = (shutdown: () => void, file: string | null = "/tmp/s/2026_abc.jsonl") => ({
  ui: { notify: () => {} },
  sessionManager: { getSessionFile: () => file },
  shutdown,
});

async function until(condition: () => boolean, ms = 3_000) {
  for (const deadline = Date.now() + ms; !condition() && Date.now() < deadline; ) await wait(20);
  return condition();
}

test("PI_IDLE_EXIT_MINUTES shuts the idle session down and prints how to resume it", async () => {
  const hint = captureExitHint();
  const originalWrite = process.stderr.write;
  const printed: string[] = [];
  process.stderr.write = ((text: string) => {
    printed.push(text);
    return true;
  }) as typeof process.stderr.write;
  try {
    let shutdowns = 0;
    const handlers = load("100000", "0.001");
    handlers.session_start({}, sessionWith(() => shutdowns++));
    assert.ok(await until(() => shutdowns > 0), "the idle session asks pi to shut down");
    assert.equal(hint.listeners.length, 1);
    hint.listeners[0]();
    assert.match(printed.join(""), /Resume with: pi --session "\/tmp\/s\/2026_abc\.jsonl"/);
    handlers.session_shutdown({});
  } finally {
    process.stderr.write = originalWrite;
    hint.restore();
    delete process.env.PI_IDLE_SLEEP_MINUTES;
    delete process.env.PI_IDLE_EXIT_MINUTES;
  }
});

test("the session does not exit while a child the extension does not release is running, and exits once it is gone", async () => {
  const hint = captureExitHint();
  const bystander = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  try {
    let shutdowns = 0;
    const handlers = load("100000", "0.01");
    handlers.session_start({}, sessionWith(() => shutdowns++));
    await wait(1_500);
    assert.equal(shutdowns, 0, "a running child keeps the session open");

    bystander.kill("SIGKILL");
    assert.ok(await until(() => shutdowns > 0), "the next check finds no child and exits");
    handlers.session_shutdown({});
  } finally {
    bystander.kill("SIGKILL");
    hint.restore();
    delete process.env.PI_IDLE_SLEEP_MINUTES;
    delete process.env.PI_IDLE_EXIT_MINUTES;
  }
});

test("work in flight pushes the exit deadline out instead of letting it fire mid-turn", async () => {
  const hint = captureExitHint();
  try {
    let shutdowns = 0;
    const handlers = load("100000", "0.03"); // 1.8 s
    handlers.session_start({}, sessionWith(() => shutdowns++));
    await wait(1_200);
    handlers.tool_call({});
    await wait(1_200); // 2.4 s in: past the first deadline, before the pushed-out one
    assert.equal(shutdowns, 0, "the session was working, so it must not be shut down");

    assert.ok(await until(() => shutdowns > 0), "it is shut down once the work stops");
    handlers.session_shutdown({});
  } finally {
    hint.restore();
    delete process.env.PI_IDLE_SLEEP_MINUTES;
    delete process.env.PI_IDLE_EXIT_MINUTES;
  }
});

// ps takes a moment after the exit timer fires. Activity in that moment belongs to a new idle window, so the old check must not shut down.
test("activity while the exit check is running cancels that check", async () => {
  const hint = captureExitHint();
  try {
    let shutdowns = 0;
    let injected = false;
    const handlers = load("100000", "0.01"); // 0.6 s
    handlers.session_start(
      {},
      {
        ...sessionWith(() => shutdowns++),
        // leave() reads the session file right before it runs ps, so this is the moment between the timer firing and ps answering.
        sessionManager: {
          getSessionFile: () => {
            if (!injected) {
              injected = true;
              handlers.tool_call({});
            }
            return "/tmp/s/2026_abc.jsonl";
          },
        },
      },
    );
    await wait(900); // the first deadline (0.6 s) has passed and its ps has answered
    assert.equal(shutdowns, 0, "the check that saw activity must not shut the session down");

    assert.ok(await until(() => shutdowns > 0), "the next idle window still ends the session");
    handlers.session_shutdown({});
  } finally {
    hint.restore();
    delete process.env.PI_IDLE_SLEEP_MINUTES;
    delete process.env.PI_IDLE_EXIT_MINUTES;
  }
});

test("a session that ends while the exit check is running is not shut down by it", async () => {
  const hint = captureExitHint();
  try {
    let shutdowns = 0;
    let injected = false;
    const handlers = load("100000", "0.001");
    handlers.session_start(
      {},
      {
        ...sessionWith(() => shutdowns++),
        // The session ends between the timer firing and ps answering, as when the user switches session.
        sessionManager: {
          getSessionFile: () => {
            if (!injected) {
              injected = true;
              handlers.session_shutdown({});
            }
            return "/tmp/s/2026_abc.jsonl";
          },
        },
      },
    );
    await wait(500);
    assert.equal(shutdowns, 0, "the ended session must not shut pi down through its stale context");
  } finally {
    hint.restore();
    delete process.env.PI_IDLE_SLEEP_MINUTES;
    delete process.env.PI_IDLE_EXIT_MINUTES;
  }
});

test("a session with no session file is never shut down, because it could not be resumed", async () => {
  let shutdowns = 0;
  const handlers = load("100000", "0.001");
  handlers.session_start({}, sessionWith(() => shutdowns++, null));
  await wait(300);
  assert.equal(shutdowns, 0);
  handlers.session_shutdown({});
  delete process.env.PI_IDLE_SLEEP_MINUTES;
  delete process.env.PI_IDLE_EXIT_MINUTES;
});

test("without PI_IDLE_EXIT_MINUTES, or with a value that is not a positive number, the session never exits", async () => {
  for (const value of [undefined, "", "0", "-5", "soon"]) {
    let shutdowns = 0;
    const handlers = load("0.001", value);
    handlers.session_start({}, sessionWith(() => shutdowns++));
    await wait(200);
    assert.equal(shutdowns, 0, `exit value ${JSON.stringify(value)}`);
    handlers.session_shutdown({});
  }
  delete process.env.PI_IDLE_SLEEP_MINUTES;
  delete process.env.PI_IDLE_EXIT_MINUTES;
});
