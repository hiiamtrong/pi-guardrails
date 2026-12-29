// check_runs [--head SHA] [--changed FILE] <log>...: each "== ... ==" block of an evidence log must prove the run happened before anyone reads it.
// rv run_pr_tests drops pytest's exit code (replay/rc-loss.txt), so a block without pytest_rc= cannot tell "nothing failed" from "nothing ran".
import { basename, join } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { readText, repr } from "./python.ts";
import { CRASH } from "./shell.ts";

const SUMMARY = /\b(\d+) (passed|failed|errors?)\b/;
// Names only: a PR that just edits tests/conftest.py adds no test, so it has no "new test fails on develop" to show.
const TEST_FILE = /(^|\/)test_[^/]*\.py$|_test\.py$|\.(test|spec)\.[jt]sx?$/;

const INTEGRATION_FILE = /^tests\/integration\/.*\.py$/;
// Only the two exact, unfiltered commands are suite evidence. The receipts are written
// by run_tests_rc, not inferred from a title or copied pytest_args in a runs log.
const SUITES = {
  normal: ["tests/integration", "--integration-not-own-services", "-n", "logical", "--dist", "loadfile", "--max-worker-restart=0"],
  own: ["tests/integration", "--integration-own-services", "-n", "0"],
} as const;
function suiteReceipts(dir: string | undefined, head: string): Set<string> {
  const found = new Set<string>();
  if (!dir) return found;
  try {
    for (const name of readdirSync(dir)) {
      if (!/^[a-f0-9-]+\.json$/.test(name)) continue;
      try {
        const receipt = JSON.parse(readFileSync(join(dir, name), "utf8"));
        if (typeof receipt.head !== "string" || !receipt.head.startsWith(head) || !["0", "1"].includes(receipt.rc)) continue;
        for (const [group, expected] of Object.entries(SUITES)) {
          if (JSON.stringify(receipt.args) === JSON.stringify(expected)) found.add(group);
        }
      } catch { /* A partial or invalid receipt cannot prove a run. */ }
    }
  } catch { /* Missing evidence is a failed gate, not a skipped one. */ }
  return found;
}

let fails = 0;
function say(status: "PASS" | "FAIL", where: string, message: string) {
  if (status === "FAIL") fails++;
  console.log(`RUNS: ${status.padEnd(6)} ${where.padEnd(28)} ${message}`);
}

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
}

function main(args: string[]): number {
  const fullHead = option(args, "--head");
  const head = fullHead?.slice(0, 10);
  const changedFile = option(args, "--changed");
  const integrationEvidence = option(args, "--integration-evidence");
  let changed: string[] | undefined;
  if (changedFile !== undefined) {
    try {
      changed = readText(changedFile).split(/\s+/).filter(Boolean);
    } catch (error) {
      console.error(`check_runs: không đọc được danh sách file đã đổi (${(error as Error).message})`);
      return 1;
    }
  }
  // A diff of documents only has no test to run; any other file in it keeps every check below.
  if (changed?.length && changed.every((file) => /\.(md|rst|txt)$/.test(file))) {
    say("PASS", "docs-only", `${changed.length} file(s), all .md/.rst/.txt: no test applies`);
    return 0;
  }

  const blocks: { where: string; title: string; body: string }[] = [];
  let text = "";
  for (const path of args) {
    let log: string;
    try {
      log = readText(path);
    } catch (error) {
      say("FAIL", basename(path), `không đọc được file log (${(error as Error).message})`);
      continue;
    }
    text += log;
    for (const match of log.matchAll(/^== (.*?) ==\n(.*?)(?=^== |(?![\s\S]))/gms)) {
      blocks.push({ where: `${basename(path)}:${log.slice(0, match.index).split("\n").length}`, title: match[1]!, body: match[2]! });
    }
  }

  if (!blocks.length) say("FAIL", "-", 'không có khối "== ... ==" nào: chưa có lần chạy nào được ghi');
  for (const { where, title, body } of blocks) {
    const name = repr([...title].slice(0, 40).join(""));
    if (body.includes("VOID")) say("FAIL", where, `${name}: có VOID`);
    else if (CRASH.test(body)) say("FAIL", where, `${name}: tiến trình test bị crash (${CRASH.exec(body)![0]}), tìm nguyên nhân rồi chạy lại`);
    else if (!SUMMARY.test(body) && !body.includes("RV::")) say("FAIL", where, `${name}: không có dòng tổng kết pytest hay dòng RV:: của probe`);
    const rc = [...body.matchAll(/pytest_rc=([\p{L}\p{N}_]+)/gu)].map((match) => match[1]!);
    if (!rc.length) say("FAIL", where, `${name}: không ghi pytest_rc (chạy bằng rv run_tests_rc)`);
    else if (rc.some((code) => code !== "0" && code !== "1")) say("FAIL", where, `${name}: pytest_rc=[${rc.map(repr).join(", ")}] (2 ngắt, 3 lỗi nội bộ, 4 sai tham số, 5 không có test)`);
    else say("PASS", where, `${name}: rc=[${rc.map(repr).join(", ")}]`);
  }

  let scope = text;
  let mine = blocks;
  if (head) {
    const start = [...text.matchAll(/^== [^\n]*==$/gm)].filter((line) => line[0].slice(3).includes(head) && /[Tt]rial/.test(line[0].slice(3))).at(-1)?.index;
    scope = start === undefined ? "" : text.slice(start);
    mine = blocks.filter((block) => block.title.includes(head));
  }
  if (head && changed?.some((file) => INTEGRATION_FILE.test(file))) {
    const suites = suiteReceipts(integrationEvidence, fullHead!);
    if (suites.has("normal") && suites.has("own")) say("PASS", "integration-suite", "có cả hai lượt trên head (rc 0 hoặc 1)");
    else say("FAIL", "integration-suite", `PR đổi tests/integration: thiếu ${[...(!suites.has("normal") ? ["nhóm thường"] : []), ...(!suites.has("own") ? ["own_services"] : [])].join(" và ")} trên head ${head}. Chạy: rv run_tests_rc <PR> tests/integration --integration-not-own-services -n logical --dist loadfile --max-worker-restart=0; rv run_tests_rc <PR> tests/integration --integration-own-services -n 0`);
  }
  const trial = /only on trial: (\d+)/.exec(scope);
  if (trial) say("PASS", "trial-vs-develop", `only on trial = ${trial[1]}`);
  else say("FAIL", "trial-vs-develop", head ? `không có khối trial trên head ${head} kèm dòng "only on trial: N"` : 'không có dòng "only on trial: N" (trial với develop)');

  // The review agent titles this block in English ("new tests on develop code") or Vietnamese
  // ("test mới chạy trên develop"); match both so a Vietnamese title is not a false FAIL.
  const dev = mine.find((block) => /on develop|develop code|trên develop/iu.test(block.title) && /\b[1-9]\d* failed/.test(block.body));
  // A PR that adds no test has no new test to fail on develop; asking for that block would fail every such PR.
  if (changed && !changed.some((file) => TEST_FILE.test(file))) say("PASS", "new-tests-on-develop", "PR không thêm hay đổi file test nào: không có test mới để chạy trên develop");
  else if (dev) say("PASS", "new-tests-on-develop", dev.where);
  else say("FAIL", "new-tests-on-develop", `không có khối "test mới chạy trên develop" có failed > 0${head ? ` trên head ${head}` : ""}`);
  return fails ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
