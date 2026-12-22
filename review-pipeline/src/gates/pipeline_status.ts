// pipeline_status <tools dir> <PR>: runs every gate and prints one row per gate.
// #19233 went out with build_payload.py's WARNING path unread and no table to look at; every gate here exits non-zero
// so a skipped step shows as FAIL instead of depending on the agent remembering it.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { byBytes, lines, main, need, needReview, pinReviewer, run, Stop } from "./shell.ts";

const readLines = (path: string) => (existsSync(path) ? lines(readFileSync(path, "utf8")) : []);

function spawn(out: number | "ignore", command: string, args: string[], options: { cwd?: string; stderr?: number | "inherit" | "ignore"; env?: NodeJS.ProcessEnv } = {}): number {
  const done = spawnSync(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", out, options.stderr ?? (out === "ignore" ? "ignore" : out)] });
  if (done.error) writeSync(typeof out === "number" ? out : 2, `${done.error.message}\n`);
  return done.status ?? 127;
}

function toFile(path: string, command: string, args: string[]) {
  const out = openSync(path, "w");
  try {
    return spawn(out, command, args, { stderr: "inherit" });
  } finally {
    closeSync(out);
  }
}

main(([toolsDir, pr]) => {
  const tools = resolve(toolsDir!);
  const { rv, repo } = needReview();
  const env = process.env;
  const draft = env.DRAFT || `${rv}/reports/reviews/${pr}.md`;
  const evid = env.EVID || `${rv}/reports/reviews/evidence/${pr}`;
  const wt = env.WT || `${rv}/.worktrees/${need("WT_PREFIX")}${pr}`;
  const postDir = env.POST_DIR || "/tmp/rv/post";
  const work = env.WORK || `${evid}/gates`;
  const asOf = env.AS_OF || "";
  // The error ledger (rv errors); never changes the verdict.
  const ledger = (args: string[]) => void spawn("ignore", env.RV_BIN || `${tools}/rv`, ["record", "--component", "gate", "--pr", pr!, "--repo", repo, ...args], { env: { ...env, RV: rv } });
  try {
    mkdirSync(work, { recursive: true });
  } catch (error) {
    throw new Stop((error as Error).message, 2);
  }

  if (!statSync(wt, { throwIfNoEntry: false })?.isDirectory()) {
    // A gate never changes the environment: it names the commands and stops.
    const message = `ABORT: worktree ${wt} chưa có. Tạo bằng: git -C ${rv} fetch origin +pull/${pr}/head:refs/remotes/pr/${pr} && git -C ${rv} worktree add ${wt} refs/remotes/pr/${pr}`;
    console.error(message);
    if (!env.CALLER_RECORDS) ledger(["--step", "00", "--exit", "2", "--message", message]); // pipeline_step.py records the ABORT itself
    return 2;
  }
  const must = (command: string, args: string[]) => {
    const done = run(command, args);
    if (done.code !== 0) throw new Stop(`ABORT: ${command} ${args.slice(0, 4).join(" ")} failed`, 2);
    return done.out;
  };
  const head = must("git", ["-C", wt, "rev-parse", "HEAD"]);
  const base = must("git", ["-C", rv, "merge-base", `origin/${env.BASE_BRANCH || "develop"}`, head]);
  if (!pinReviewer()) throw new Stop(`ABORT: no token for ${env.REVIEWER}`, 2);
  const labels = must("gh", ["api", `repos/${repo}/issues/${pr}`, "--jq", '[.labels[].name]|join(",")']);

  const rows: string[] = [];
  const selected = (step: string) => (!env.ONLY || ` ${env.ONLY} `.includes(` ${step} `)) && (!env.GATES || ` ${env.GATES} `.includes(` ${step} `));
  const gate = (step: string, name: string, body: (log: number) => number) => {
    if (!selected(step)) return;
    const file = `${work}/${step}-${name}.log`;
    const log = openSync(file, "w");
    let rc: number;
    try {
      rc = body(log);
    } finally {
      closeSync(log);
    }
    const found = readFileSync(file, "utf8").split("\n");
    const count = (word: string) => found.filter((line) => line.includes(word)).length;
    const status = rc === 0 ? "PASS" : rc === 2 ? "ABORT" : "FAIL";
    rows.push(`${step.padEnd(3)} ${name.padEnd(11)} ${status.padEnd(5)} rc=${rc} FAIL=${String(count("FAIL")).padEnd(2)} MANUAL=${count("MANUAL")}`);
    if (status !== "PASS") console.log([`---- ${step} ${name}`, ...found.filter((line) => /FAIL|ABORT|WARN|^  /.test(line)).slice(0, 14)].join("\n"));
  };
  const script = (name: string, ...args: string[]) => (log: number) => spawn(log, `${tools}/${name}`, args);
  const python = (log: number, name: string, args: string[]) => spawn(log, "python3.12", [`${tools}/${name}`, ...args]);

  gate("00", "intake", script("gate_intake.sh", pr!, wt));
  gate("01", "comments", script("gate_comments.sh", pr!, draft, asOf));
  if (toFile(`${work}/description.txt`, "gh", ["api", `repos/${repo}/pulls/${pr}`, "--jq", ".body"]) !== 0) return 2;

  const triggers = `${work}/triggers.tsv`;
  const expected = `${work}/expected.tsv`;
  const changed = `${work}/changed.txt`;
  if (!env.DRAFT_CHECK && ["02", "04", "05"].some((step) => !env.GATES || ` ${env.GATES} `.includes(` ${step} `))) {
    // A tools folder built before the scanners moved has no src/scan: fall back to the engine's.
    const scanDir = existsSync(`${tools}/src/scan`) ? `${tools}/src/scan` : join(import.meta.dirname, "..", "scan");
    const scan = (name: string, out: string, args: string[]) => {
      const own = `${tools}/${name}.py`; // a project's own scanner wins
      const [command, first] = existsSync(own) ? ["python3.12", [own]] as const : [process.execPath, [...process.execArgv, `${scanDir}/${name}.ts`]] as const;
      // A scanner always prints rows or NONE, so an empty file means it did not run.
      if (toFile(out, command, [...first, ...args]) !== 0 || !statSync(out).size) throw new Stop(`ABORT: ${name} failed`, 2);
    };
    scan("scan_triggers", triggers, [wt, base, head, `${work}/description.txt`]);
    scan("scan_expected", expected, [wt, base, head]);
  } else {
    writeFileSync(triggers, "");
    writeFileSync(expected, "");
  }
  // quotepath=false: git otherwise writes "t\303\255nh.py" for a non-ASCII name, which matches no cited path and hides the extension from check_runs.py
  if (toFile(changed, "git", ["-C", wt, "-c", "core.quotepath=false", "diff", "--name-only", base, head]) !== 0) return 2;

  gate("02", "impact-map", (log) => {
    const map = python(log, "check_impact.py", [`${evid}/impact-map.txt`, "--head", head, "--base", base, "--sections", env.IMPACT_SECTIONS || "8"]);
    if (map !== 0) return map;
    // A tools folder built before this script was installed has no consumer_impact.py link: fall back to the engine's, never skip the check.
    const own = `${tools}/consumer_impact.py`;
    const required = readLines(triggers).some((line) => line.split("\t")[0] === "CONSUMER_CONTRACT");
    const check = existsSync(own) ? own : join(import.meta.dirname, "..", "..", "consumer_impact.py");
    return spawn(log, "python3.12", [check, `${evid}/consumer-impact.json`, "--head", head, "--wt", wt, "--changed", changed, ...(required ? ["--required"] : [])]);
  });
  gate("03", "runs", (log) => {
    const found = existsSync(evid) ? readdirSync(evid).filter((file) => /^runs.*\.txt$/.test(file)).sort(new Intl.Collator("en").compare) : []; // locale order, as the shell glob gave: check_runs reads the last trial
    const logs = found.length ? found.map((file) => `${evid}/${file}`) : [`${evid}/runs*.txt`];
    return python(log, "check_runs.py", ["--head", head, "--changed", changed, ...logs]);
  });
  const draftArgs = [draft, "--triggers", triggers, "--expected", expected, "--wt", wt, "--labels", labels, "--rv", rv, "--evid-root", dirname(dirname(evid)), "--pr", pr!, "--changed", changed];
  if (!env.DRAFT_CHECK) gate("04", "outside", (log) => python(log, "check_draft.py", [...draftArgs, "--step", "04"]));
  gate("05", "draft", (log) => (env.DRAFT_CHECK ? python(log, env.DRAFT_CHECK, [draft, "--wt", wt, "--head", head]) : python(log, "check_draft.py", draftArgs)));
  gate("06", "pin", (log) => {
    const pin = `${basename(draft, ".md")}.approved.sha256`;
    const say = (text: string) => writeSync(log, `${text}\n`);
    if (!statSync(`${postDir}/${pin}`, { throwIfNoEntry: false })?.isFile()) {
      say(`PIN: FAIL chưa có ${postDir}/${pin} (người review chưa OK)`);
      return 1;
    }
    if (spawn("ignore", "shasum", ["-a", "256", "-c", pin], { cwd: postDir, stderr: log }) !== 0) {
      say("PIN: FAIL payload khác pin");
      return 1;
    }
    say("PIN: PASS payload trùng pin");
    say("PIN: MANUAL người review đã nói OK post");
    return 0;
  });
  if (readLines(draft).some((line) => line.startsWith("- Trạng thái: **đã post"))) {
    if (!asOf) gate("07", "after", script("after_post.sh", pr!, draft));
  } else if (env.ONLY) {
    // Step 07 was asked for; a full run before posting stays quiet.
    gate("07", "after", (log) => {
      const why = 'gate 07 không chạy vì draft chưa có dòng "- Trạng thái: **đã post": thêm dòng đó sau khi post rồi chạy lại bước 07';
      writeSync(log, `AFTER: FAIL ${why}\n`);
      ledger(["--step", "07", "--message", why, "--head", head]);
      return 1;
    });
  }

  const counts = new Map<string, number>();
  for (const line of readLines(triggers)) {
    const trigger = line.split("\t")[0]!;
    counts.set(trigger, (counts.get(trigger) ?? 0) + 1);
  }
  const summary = [...counts.keys()].sort(byBytes).map((key) => ` ${counts.get(key)} ${key} `).join("");
  const unclassified = readLines(expected).filter((line) => !line.includes("NONE")).length;
  console.log(`==== #${pr} head ${head.slice(0, 10)} base ${base.slice(0, 10)} draft ${basename(draft)}${asOf ? ` as-of ${asOf}` : ""} | triggers: ${summary}| tests cần xếp loại: ${unclassified}`);
  console.log(rows.join("\n"));
  return rows.some((row) => / (FAIL|ABORT) /.test(row)) ? 1 : 0;
});
