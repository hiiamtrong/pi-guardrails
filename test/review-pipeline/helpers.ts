import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SWAG_REVIEW_PYTHON = "python3";

export const { parsePrLink, parseBegin, readPipelineEnv, activeFor, STEP_MS, repoOf, splitFlags, findRoot, handbookOf, assembleTools, claimProjectRules, renderTimes, linkDraft, readPolicy, ruleRoots, projectRulesDir, readWidget, kickoff, withIdleWarning, IDLE_MS, STALE_TOOLS_MS, POLL_MS, default: reviewPipeline } =
  await import(`../../extensions/review-pipeline/review-pipeline.ts?test=${Date.now()}`);

export const RV_LAUNCHER = fileURLToPath(new URL("../../review-pipeline/rv", import.meta.url));

export const STUB = `import json, os, pathlib, sys, time
cmd, pr = sys.argv[1], sys.argv[2]
engine = pathlib.Path(__file__).resolve().parent
work = engine.with_name(engine.name + "-work")
work.mkdir(exist_ok=True)
log = work / "calls.txt"
with open(log, "a") as f:
    f.write(" ".join(sys.argv[1:]) + "\\n")
(work / "policy.txt").write_text(" ".join(os.environ.get(k, "-") for k in ("WT_PREFIX", "GATES", "IMPACT_SECTIONS", "DRAFT_CHECK", "AUTHOR_PATTERN", "BASE_BRANCH", "K3S_SSH", "TRIGGERS", "WATCH_PATHS")) + "\\n")
(work / "env.txt").write_text(" ".join(os.environ.get(k, "-") for k in ("REPO", "RV", "HANDBOOK", "REVIEWER", "RULES")) + "\\n")
if os.environ.get("STUB_HANG_MS"):
    time.sleep(int(os.environ["STUB_HANG_MS"]) / 1000)
if cmd == "begin":
    if "STUB_REFUSE" in os.environ:
        print(os.environ["STUB_REFUSE"], file=sys.stderr)
        sys.exit(3)
    wfile = work / (f"widget-{pr}.txt" if "STUB_PER_PR" in os.environ else "widget.txt")
    wfile.write_text(f"Review #{pr}: Đang ở bước 00 intake\\n▶ 00 intake\\n")
    print(os.environ["STUB_BEGIN"] if "STUB_BEGIN" in os.environ else json.dumps({"url": "http://127.0.0.1:9", "widget": str(wfile)}))
    if "STUB_STDERR" in os.environ:
        print(os.environ["STUB_STDERR"], file=sys.stderr)
elif cmd == "done":
    if len(sys.argv) > 3 and sys.argv[3] == "05":
        print("VERDICT bước 05 draft: " + os.environ.get("STUB_05", "pass"))
    elif len(sys.argv) > 3 and sys.argv[3] == "03":
        print("VERDICT bước 03 verify: " + os.environ.get("STUB_03", "pass"))
    else:
        print("VERDICT bước 01 comments: fail")
        sys.exit(10)
elif cmd == "prepare":
    print("==== prepare " + " ".join(sys.argv[2:]))
    code = int(os.environ.get("STUB_PREPARE", "0"))
    if code == 5:
        print("HEAD_MOVED: #" + pr, file=sys.stderr)
    sys.exit(code)
elif "traceback" in sys.argv:
    print("Traceback (most recent call last): boom", file=sys.stderr)
    sys.exit(1)
elif "crash" in sys.argv:
    print("broken", file=sys.stderr)
    sys.exit(3)
else:
    print(f"ok {cmd}")
`;

export type Fixture = { root: string; work: string; engine: string; globalRules: string };

export function repo(
  remote: string | null = "https://github.com/swaglive/swag-server.git",
  options: { reviewer?: string | null; handbook?: string | null; projectRules?: boolean } = {},
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "review-pipeline-"));
  execFileSync("git", ["-C", root, "init", "-q"]);
  if (remote) execFileSync("git", ["-C", root, "remote", "add", "origin", remote]);
  const { reviewer = "Sotatek-TheoNguyen2", handbook = "AGENTS.local.md", projectRules = true } = options;
  if (reviewer) execFileSync("git", ["-C", root, "config", "--local", "identity.guard.user", reviewer]);
  if (handbook) writeFileSync(join(root, handbook), "# handbook\n");
  process.env.REVIEW_PIPELINE_HOME = mkdtempSync(join(tmpdir(), "review-home-"));
  const globalRules = join(process.env.REVIEW_PIPELINE_HOME, "global");
  if (projectRules) mkdirSync(join(projectRulesDir(root), "steps"), { recursive: true });
  const engine = mkdtempSync(join(tmpdir(), "review-engine-"));
  writeFileSync(join(engine, "pipeline_step.py"), STUB);
  symlinkSync(RV_LAUNCHER, join(engine, "rv"));
  process.env.REVIEW_PIPELINE_ENGINE = engine;
  return { root, work: `${engine}-work`, engine, globalRules };
}

export function setup(entries: { type: string; customType: string; data: unknown }[] = []) {
  const sent: string[] = [];
  const commands: Record<string, (args: string, ctx: unknown) => Promise<void>> = {};
  type ToolFn = (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
  const tools: Record<string, ToolFn | undefined> = {};
  const handlers: Record<string, (event?: { reason: string }, context?: unknown) => void> = {};
  reviewPipeline({
    registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands[name] = command.handler;
    },
    registerTool: (tool: { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[] }> }) => {
      tools[tool.name] = tool.execute;
    },
    on: (event: string, handler: (event: { reason: string }, context: never) => void) => {
      handlers[event] = (value = { reason: "quit" }, context) => handler(value, context as never);
    },
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    sendUserMessage: (text: string) => sent.push(text),
  });
  const notes: string[] = [];
  const widgets: (string[] | undefined)[] = [];
  const statuses: (string | undefined)[] = [];
  const ctx = (cwd: string, idle = true) => ({
    cwd,
    isIdle: () => idle,
    ui: {
      notify: (message: string) => notes.push(message),
      setWidget: (_key: string, lines: string[] | undefined) => widgets.push(lines),
      setStatus: (_key: string, text: string | undefined) => statuses.push(text),
    },
  });
  return { sent, commands, tools, handlers, notes, widgets, statuses, ctx, entries };
}

export const ledgerRows = (home: string) => readFileSync(join(home, "errors.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

// The stub writes one widget file per PR only when asked, so the single-review tests keep their shared widget.txt.
export async function perPr(body: () => Promise<void>): Promise<void> {
  process.env.STUB_PER_PR = "1";
  try {
    await body();
  } finally {
    delete process.env.STUB_PER_PR;
  }
}
