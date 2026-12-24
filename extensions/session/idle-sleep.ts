import { execFile } from "node:child_process";

// pi keeps helpers as direct children of its own process: the claude bridge's `claude --output-format` and the language servers a tool
// started (`node .../pyright-langserver --stdio`). Neither is stopped when a session is left open, and sessions here stay open for days:
// measured on this machine, four bridge helpers were direct children of idle sessions and one language server was using 54% CPU.
// MCP servers are left alone: the adapter owns their lifecycle.
type ExtensionAPI = {
  on: (event: string, handler: (event: any, ctx: any) => unknown) => void;
};

const STATUS_KEY = "idle-sleep";

export type ChildProcess = { pid: number; ppid: number; command: string };

// The command is the last column of `ps -axo pid=,ppid=,command=` and keeps its spaces, so the two numeric fields are split off and the
// rest of the line is the command.
export function parseChildProcesses(output: string): ChildProcess[] {
  const rows: ChildProcess[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] });
  }
  return rows;
}

// shortcut: allowlist by command, so a helper this list does not know stays running instead of being killed by a wrong guess.
const RECLAIMABLE = new RegExp(
  [
    /(^|\/)claude\s.*--output-format/.source,
    /\b(gopls|typescript-language-server|vtsls|pylsp|pyright-langserver|basedpyright|clangd|rust-analyzer|sourcekit-lsp)\b/.source,
    /\b(vscode-(json|css|html)-language-server|yaml-language-server|bash-language-server|lua-language-server|marksman|taplo)\b/.source,
  ].join("|"),
);

export function reclaimable(command: string): boolean {
  // A shell wrapper that only mentions the name (`sh -c "which gopls"`) is not the server.
  if (/^\S*(sh|bash|zsh)\s/.test(command)) return false;
  return RECLAIMABLE.test(command);
}

export function pickReclaimable(rows: ChildProcess[], parentPid: number): ChildProcess[] {
  return rows.filter((row) => row.ppid === parentPid && reclaimable(row.command));
}

export default function (pi: ExtensionAPI) {
  // An empty or unreadable value means the setting is absent, not that the extension is off: `0` is how you turn it off.
  const raw = process.env.PI_IDLE_SLEEP_MINUTES?.trim();
  const parsed = raw ? Number(raw) : 30;
  const minutes = Number.isFinite(parsed) ? parsed : 30;
  if (minutes <= 0) return;

  // setTimeout takes at most 2^31-1 ms: a longer window overflows and fires after 1 ms, which would release helpers the moment a session
  // starts. An idle window that far out is a way of saying "never", so the clamp is what the caller meant.
  const idleAfterMs = Math.min(minutes * 60_000, 2 ** 31 - 1);
  const killAfterMs = 5_000;
  // Ending the process cannot be undone like releasing a helper, so it is opt-in and meant for a window longer than the sleep.
  const exitParsed = Number(process.env.PI_IDLE_EXIT_MINUTES?.trim() || 0);
  const exitMinutes = Number.isFinite(exitParsed) ? exitParsed : 0;
  const exitAfterMs = Math.min(exitMinutes * 60_000, 2 ** 31 - 1);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let activity = 0;
  let ctx: any;
  let asleep = false;

  // The notify toast scrolls away in a session nobody is looking at; the status line stays until the session wakes.
  const show = (text: string | undefined) => ctx?.ui?.setStatus?.(STATUS_KEY, text);

  const release = () => {
    asleep = true;
    show(`💤 idle ${minutes}m, sleeping since ${new Date().toTimeString().slice(0, 5)}`);
    execFile("/bin/ps", ["-axo", "pid=,ppid=,command="], (error, stdout) => {
      if (error) return; // ps failing must never take the session down with it
      const victims = pickReclaimable(parseChildProcesses(stdout), process.pid);
      if (victims.length === 0) return;
      for (const victim of victims) {
        try {
          process.kill(victim.pid, "SIGTERM");
        } catch {
          // Already gone, or not ours any more.
        }
      }
      // A language server that ignores SIGTERM holds its memory until the session ends, so insist once.
      const insist = setTimeout(() => {
        for (const victim of victims) {
          try {
            process.kill(victim.pid, "SIGKILL");
          } catch {
            // Already reaped by the earlier SIGTERM.
          }
        }
      }, killAfterMs);
      insist.unref?.();
      show(`💤 idle ${minutes}m, sleeping since ${new Date().toTimeString().slice(0, 5)}, released ${victims.length} helpers`);
      ctx?.ui?.notify?.(`idle ${minutes}m: released ${victims.length} helper processes`, "info");
    });
  };

  const leave = () => {
    const seen = activity;
    // The session file is the only way back: an ephemeral session has none, and leaving it would lose the conversation.
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (!file || !ctx.shutdown) return;
    const ps = execFile("/bin/ps", ["-axo", "pid=,ppid=,command="], (error, stdout) => {
      if (error) return;
      // ps takes a moment, and activity in that moment has already re-armed the timer: this check belongs to the idle window that just ended.
      if (activity !== seen) return;
      // A child this extension does not release (a dev server, an MCP server) may still be doing work, so look again later instead of ending it.
      const busy = parseChildProcesses(stdout).some((row) => row.ppid === process.pid && row.pid !== ps.pid && !reclaimable(row.command));
      if (busy) {
        exitTimer = setTimeout(leave, exitAfterMs);
        exitTimer.unref?.();
        return;
      }
      // Printed on exit, once the TUI has released the terminal, so the way back stays on screen.
      process.once("exit", () => process.stderr.write(`pi: idle ${exitMinutes}m, exited. Resume with: pi --session "${file}"\n`));
      ctx.shutdown();
    });
  };

  const arm = () => {
    if (asleep) {
      asleep = false;
      show(undefined);
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(release, idleAfterMs);
    timer.unref?.();
    activity++;
    if (exitAfterMs > 0) {
      if (exitTimer) clearTimeout(exitTimer);
      exitTimer = setTimeout(leave, exitAfterMs);
      exitTimer.unref?.();
    }
  };

  // A turn's own tool calls start helpers after the run began, so every event that work is in flight re-arms the timer: without that, a
  // long turn crossing the idle threshold would have its language server killed under it.
  for (const event of ["input", "agent_start", "turn_start", "tool_call", "agent_end"]) {
    pi.on(event, () => {
      arm();
    });
  }

  pi.on("session_start", (_event, session) => {
    ctx = session;
    arm();
  });

  pi.on("session_shutdown", () => {
    activity++; // an exit check still waiting on ps belongs to this session and must not act on its stale ctx
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (exitTimer) clearTimeout(exitTimer);
    exitTimer = undefined;
    show(undefined);
  });
}
