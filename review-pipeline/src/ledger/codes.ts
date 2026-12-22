export type ErrorClass = "infra" | "content" | "moved";

// The closed set of error codes: one place to add a code, so a count never splits across two spellings.
export const CODES = {
  WORKTREE_MISSING: "infra",
  K3S_VOID: "infra",
  K3S_TIMEOUT: "infra",
  K3S_UNAVAILABLE: "infra",
  POD_STALE_DEPS: "infra",
  GH_NETWORK: "infra",
  GATE_SKIPPED: "infra",
  GATE_ABORT: "infra",
  TOOL_NOT_EXECUTABLE: "infra",
  TOOL_NOT_FOUND: "infra",
  USAGE: "infra",
  UNCLASSIFIED: "infra",
  HEAD_MOVED: "moved",
  GATE_FAIL: "content",
} as const satisfies Record<string, ErrorClass>;

export type Code = keyof typeof CODES;

// First match wins; the order matters (a VOID message that also says "exit 125" is K3S_VOID, not K3S_UNAVAILABLE).
const RULES: [(message: string, exit?: number) => boolean, Code][] = [
  [(m, e) => e === 123 || /HEAD_MOVED/.test(m), "HEAD_MOVED"],
  // Above the text rules: a killed run's message is its last log line, which can say anything.
  [(_, e) => e === 124, "K3S_TIMEOUT"],
  [(m) => /cannot change to .*(\.worktrees|-pr-\d)|không có worktree|no worktree at|worktree \/.+? chưa có/.test(m), "WORKTREE_MISSING"],
  [(m) => /TLS handshake timeout|GET failed|connection reset|i\/o timeout/i.test(m), "GH_NETWORK"],
  [(m, e) => e === 126 || /run_pr_tests exit 126\)/.test(m), "TOOL_NOT_EXECUTABLE"], // above VOID, which would hide it
  [(m) => /pytest_rc=VOID|NO TEST RESULT|UNCONFIRMED RESULT|: có VOID$/.test(m), "K3S_VOID"],
  [(m) => /(?:chạy|môi trường) quá \d+s/.test(m), "K3S_TIMEOUT"],
  [(m) => /No module named|ModuleNotFoundError/.test(m), "POD_STALE_DEPS"],
  [(m) => /Permission denied/.test(m), "TOOL_NOT_EXECUTABLE"],
  [(m) => /tools\/.*No such file or directory|No such file or directory.*tools\//.test(m), "TOOL_NOT_FOUND"],
  [(m) => /unbound variable/.test(m), "USAGE"],
  [(m) => /gate của bước này không chạy|gate 07 không chạy/.test(m), "GATE_SKIPPED"],
  [(m, e) => e === 125 || /K3S_SSH trống/.test(m), "K3S_UNAVAILABLE"],
  [(m) => /ABORT/.test(m), "GATE_ABORT"],
];

export function classify(message: string, exit?: number): Code {
  return RULES.find(([matches]) => matches(message, exit))?.[1] ?? "UNCLASSIFIED";
}
