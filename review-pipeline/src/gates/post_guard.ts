// The last checks before a review is posted. Any doubt, a crash included, is an ABORT: exit 1, and nothing is posted.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { head, readText } from "./python.ts";
import { byBytes, lines, need, pinReviewer, run } from "./shell.ts";
import { isMain } from "../is_main.ts";

const sha16 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex").slice(0, 16);
const OPTIONS = ["repo", "reviewer", "pr", "draft", "dev10", "event", "files-sha", "desc"] as const;
type Options = Record<(typeof OPTIONS)[number], string>;

function fail(message: string): never {
  throw new Error(message);
}

function parse(argv: string[]): Options {
  const { values } = parseArgs({ args: argv, options: Object.fromEntries(OPTIONS.map((name) => [name, { type: "string" as const }])) });
  for (const name of OPTIONS) if (values[name] === undefined) fail(`post_guard needs --${name}`);
  return values as Options;
}

function gh(args: string[], problem: string): string {
  const done = run("gh", args);
  return done.code === 0 ? done.out : fail(problem);
}

function payload(path: string): { commit_id: string; event: string } {
  try {
    const review = JSON.parse(readText(path));
    if (typeof review.commit_id === "string" && typeof review.event === "string") return review;
  } catch {
    // unreadable and misshapen are the same refusal
  }
  return fail("could not read the payload");
}

function guard({ repo, reviewer, pr, draft, dev10, event, "files-sha": filesSha, desc }: Options, rv: string, tools: string): string {
  const postDir = resolve(process.env.POST_DIR || "/tmp/rv/post");
  process.chdir(postDir);
  const out = resolve(process.env.OUT || postDir);
  const branch = process.env.BASE_BRANCH || "develop";
  const draftPath = join(rv, "reports/reviews", `${draft}.md`);

  // Without the reviewer's own token gh would answer as whatever account is active.
  if (!pinReviewer("inherit", reviewer)) fail(`no token for ${reviewer}`);
  const review = payload(`${draft}.review.json`);
  if (gh(["api", "user", "--jq", ".login"], "could not read the user") !== reviewer) fail(`token is not ${reviewer}'s`);
  if (review.event !== event) fail(`event is ${review.event}, expected ${event}`);

  const state = gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", '"\\(.state) \\(.merged) \\(.head.sha) \\(.base.ref)"'], "could not read the PR");
  const [prState, merged, prHead, prBase = ""] = state.split(" ");
  if (`${prState} ${merged} ${prHead}` !== `open false ${review.commit_id}`) fail(`PR state changed: ${state}`);
  // Past this point every check runs, so one press names all that is wrong. Each problem is one line, and any one of them refuses the post.
  const problems: string[] = [];
  const check = (body: () => void) => {
    try {
      body();
    } catch (error) {
      problems.push((error instanceof Error ? error.message : String(error)).replaceAll("\n", " "));
    }
  };

  check(() => {
    if (run(join(tools, "rv"), ["check_base", repo, pr, prBase]).code !== 0) {
      fail(`PR base is ${prBase}: not ${branch}, and not the open branch of a parent PR named under PR Dependencies`);
    }
  });
  check(() => {
    const changed = gh(["api", "--paginate", `repos/${repo}/pulls/${pr}/files?per_page=100`, "--jq", ".[].filename"], "could not list the PR's files");
    if (sha16(lines(changed).sort(byBytes).map((name) => `${name}\n`).join("")) !== filesSha) fail(`the PR's file list changed: ${changed.replaceAll("\n", " ")}`);
  });

  let dev = "";
  check(() => {
    dev = gh(["api", `repos/${repo}/branches/${branch}`, "--jq", ".commit.sha"], `could not read ${branch}`);
    if (!/^[0-9a-f]{40}$/.test(dev)) fail(`unexpected ${branch} sha: ${dev}`);
    if (dev.slice(0, 10) !== dev10) checkMove(repo, branch, dev10, dev);
  });

  check(() => {
    // Raw bytes, so the hash matches `shasum` on a description with CRLF line ends.
    const body = spawnSync("gh", ["api", `repos/${repo}/pulls/${pr}`, "--jq", ".body"], { stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 });
    if (body.status !== 0) fail("could not read the description");
    writeFileSync(join(out, `${draft}-desc.txt`), body.stdout);
    if (sha16(body.stdout) !== desc) fail("description changed, point 6 relies on it");
  });

  check(() => {
    // #19233: a .seen dumped from the live list made this check pass for comments nobody had read.
    if (!statSync(`${draft}.seen`, { throwIfNoEntry: false })?.isFile()) fail(`no ${draft}.seen`);
    const table = run(join(tools, "rv"), ["seen_from_table", draftPath]);
    const seen = readFileSync(`${draft}.seen`, "utf8").replace(/\n$/, "").split("\n").sort(byBytes).join("\n").replace(/\n+$/, "");
    if (table.code !== 0 || table.out !== seen) fail(`${draft}.seen is not the draft's Comment table`);
  });

  check(() => {
    const statusFile = join(out, `${draft}-status.txt`);
    const log = openSync(statusFile, "w");
    const status = spawnSync(join(tools, "rv"), ["pipeline_status", pr], {
      env: { ...process.env, DRAFT: draftPath, WORK: join(out, `${draft}-status`) }, stdio: ["ignore", log, log],
    });
    closeSync(log);
    if (status.status !== 0) {
      const red = readFileSync(statusFile, "utf8").split("\n").filter((line) => / (FAIL|ABORT) /.test(line));
      fail(`pipeline_status is red: ${red.map((line) => `${head(line, 20)} `).join("")}`);
    }
  });

  check(() => {
    // Every review and comment on the PR, bots included, must be in the list written after reading and classifying them.
    const unseen = run(join(rv, "reports/reviews/tools/rv"), ["comments_seen", pr, "--unseen", join(postDir, `${draft}.seen`)]);
    if (unseen.code !== 0) fail(`comments not in the draft (rc=${unseen.code}): ${unseen.out.split("\n").map((line) => head(line, 200)).join("|")}`);
  });
  check(() => {
    const pin = spawnSync("shasum", ["-a", "256", "-c", `${draft}.approved.sha256`], { stdio: ["ignore", "ignore", "inherit"] });
    if (pin.status !== 0) fail("payload differs from the approved text");
  });

  check(() => {
    // The POST sends these files, not the draft step 05 read: a rebuilt-late or edited one can still carry a local path.
    const replies = readdirSync(".").filter((name) => name.startsWith(`${draft}.reply-`) && name.endsWith(".json")).sort();
    const local = run(join(tools, "rv"), ["check_local_paths", "--payload", `${draft}.review.json`, ...replies], "pipe");
    if (local.code !== 0) {
      fail(`the payload cites paths only this machine has: ${head([local.out, local.err].filter(Boolean).join("\n"), 300).replaceAll("\n", " ")}`);
    }
  });

  if (problems.length) fail(problems.join("\nABORT: "));
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date());
  const pinned = lines(readFileSync(`${draft}.approved.sha256`, "utf8")).map((line) => line.slice(0, 16)).join("\n");
  return `guards passed at ${time} ICT (head ${review.commit_id.slice(0, 10)}, ${branch} ${dev.slice(0, 10)}, pin ${pinned})`;
}

// The base branch moved since the draft was verified: it is stale only if the move touched the project's watchlist.
function checkMove(repo: string, branch: string, dev10: string, dev: string) {
  const moved = gh(["api", `repos/${repo}/compare/${dev10}...${dev}`, "--jq", ".files[].filename"], `could not compare ${branch} ${dev.slice(0, 10)} with ${dev10}`);
  const count = lines(moved).length;
  if (count === 0 || count >= 300) fail(`${branch} moved by ${count} files, outside what the compare API lists in full`);
  // A stale .pipeline-env (written before watchPaths existed) must not pass as "no watchlist".
  const watch = process.env.WATCH_PATHS;
  if (!watch) fail(`${branch} moved to ${dev.slice(0, 10)} and no watchPaths is set: declare it in pipeline.json or run /review-pr again`);
  // grep, so the watchlist keeps the ERE dialect it was written in. Exit 1 is "no match"; above that nothing was checked.
  const found = spawnSync("grep", ["-E", "--", watch], { input: `${moved}\n`, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (found.status !== 0 && found.status !== 1) fail("the watchPaths regex is not valid for grep -E");
  const hits = lines(found.stdout);
  if (hits.length) fail(`${branch} moved to ${dev.slice(0, 10)} and touched the watchlist: ${hits.map((hit) => `${hit} `).join("")}`);
  console.log(`${branch} moved to ${dev.slice(0, 10)} (${count} files), none on the watchlist`);
}

export function cli(argv: string[]): number {
  const rv = need("RV");
  const tools = process.env.TOOLS_DIR || join(rv, "reports/reviews/tools");
  const ledger = process.env.RV_BIN || join(tools, "rv");
  let pr = "";
  try {
    const options = parse(argv);
    pr = options.pr;
    console.log(guard(options, rv, tools));
    return 0;
  } catch (error) {
    const message = `ABORT: ${error instanceof Error ? error.message : String(error)}`;
    spawnSync(ledger, ["record", "--component", "post_guard", "--step", "06", "--pr", pr, "--message", message], { env: { ...process.env, RV: rv }, stdio: "ignore" });
    console.log(message);
    return 1;
  }
}

if (isMain(import.meta)) process.exitCode = cli(process.argv.slice(2));
