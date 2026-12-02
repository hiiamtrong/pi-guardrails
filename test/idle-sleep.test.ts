import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const mod = await import("../extensions/idle-sleep.ts?test=idle-sleep");
const { parseChildProcesses, reclaimable, pickReclaimable, default: idleSleep } = mod;

// Columns as `/bin/ps -axo pid=,ppid=,pcpu=,command=` prints them, including the leading spaces the format pads with.
const psOutput = [
  "   12  1  0.0 /Users/me/.pi/agent/git/github.com/hiiamtrong/pi-claude-bridge/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude --output-format stream-json",
  "   13  1  0.1 node /Users/me/.nvm/versions/node/v24.15.0/bin/pyright-langserver --stdio",
  "   14  1 54.1 node /Users/me/.nvm/versions/node/v24.15.0/bin/pyright-langserver --stdio",
  "   15  1  0.0 /bin/sh -c which gopls",
  "   16  2  0.0 node /Users/me/.pi/agent/npm/node_modules/pi-mcp-adapter/dist/index.js",
  "   17  2  0.0 sleep 30",
].join("\n");

test("parseChildProcesses reads the ps columns and keeps the spaces inside the command", () => {
  const rows = parseChildProcesses(psOutput);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows[1], {
    pid: 13,
    ppid: 1,
    cpu: 0.1,
    command: "node /Users/me/.nvm/versions/node/v24.15.0/bin/pyright-langserver --stdio",
  });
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
    pickReclaimable(rows, 1).map((row) => row.pid),
    [12, 13, 14],
  );
  assert.deepEqual(pickReclaimable(rows, 99), []);
});

// A real child, named like a language server so the allowlist matches it, is what the timer has to kill.
test("an idle session stops its helpers and leaves everything else running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "idle-sleep-"));
  const server = join(dir, "pyright-langserver");
  copyFileSync("/bin/sleep", server);
  chmodSync(server, 0o755);

  const helper = spawn(server, ["30"], { stdio: "ignore" });
  const bystander = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  const exited = new Promise((resolve) => helper.on("exit", resolve));

  process.env.PI_IDLE_SLEEP_MINUTES = "0.001"; // a fraction is accepted: the reader parses the value with Number(), not parseInt
  const handlers: Record<string, (event: any, ctx?: any) => unknown> = {};
  idleSleep({ on: (event: string, handler: any) => (handlers[event] = handler) });

  const notes: string[] = [];
  const started = Date.now();
  handlers.session_start({}, { ui: { notify: (message: string) => notes.push(message) } });
  assert.equal(await exited, null, "the helper should be stopped by the idle timer");
  assert.ok(Date.now() - started < 5_000, "the timer fired in time");
  assert.match(notes.at(-1) ?? "", /released 1 helper/);
  assert.equal(bystander.exitCode, null, "a child that is not a helper keeps running");

  bystander.kill("SIGKILL");
  handlers.session_shutdown();
  delete process.env.PI_IDLE_SLEEP_MINUTES;
});

test("PI_IDLE_SLEEP_MINUTES=0 turns the extension off instead of arming a timer at once", () => {
  process.env.PI_IDLE_SLEEP_MINUTES = "0";
  const handlers: Record<string, unknown> = {};
  idleSleep({ on: (event: string) => (handlers[event] = true) });
  assert.deepEqual(handlers, {});
  delete process.env.PI_IDLE_SLEEP_MINUTES;
});
