import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ack, age, classify, type Gh, GhError, load, main, type Note, readAcks, readEnvFile, render, type Review } from "../review-pipeline/src/board.ts";

const ENGINE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "review-pipeline");
const ME = "reviewer";
const OLD = "a".repeat(40);
const HEAD = "b".repeat(40);
const day = (n: number) => `2026-01-0${n}T00:00:00Z`;

const user = (login: string, type = "User") => ({ login, type });
const review = (state: string, commit: string, at: string, who = ME, body = "x"): Review =>
  ({ user: user(who), state, commit_id: commit, submitted_at: at, body });
const comment = (who: string, at: string, type = "User"): Note => ({ user: user(who, type), created_at: at, body: "reply" });
const pull = (number = 1, author = "author") => ({ number, user: user(author), title: "t", draft: false, head: { sha: HEAD } });

type Given = { reviews?: Review[]; inline?: Note[]; conversation?: Note[]; commits?: string[]; acked?: string };
const board = ({ reviews = [], inline = [], conversation = [], commits = [OLD, HEAD], acked }: Given = {}) =>
  classify(pull(), reviews, inline, conversation, commits.map((sha) => ({ sha })), ME, acked);

const APPROVE = review("APPROVED", HEAD, day(1));

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rv-board-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The console and the environment a run reads and writes, put back afterwards.
function capture(t: TestContext, env: Record<string, string> = {}) {
  const output = { out: "", err: "" };
  t.mock.method(console, "log", (text: string) => void (output.out += `${text}\n`));
  t.mock.method(console, "error", (text: string) => void (output.err += `${text}\n`));
  const before = { ...process.env };
  for (const key of ["REPO", "REVIEWER", "AUTHOR_PATTERN", "GH_TOKEN"]) delete process.env[key];
  Object.assign(process.env, env);
  t.after(() => void (process.env = before));
  return output;
}

type Repo = { pulls?: object[]; reviews?: Record<number, Review[]>; inline?: Record<number, Note[]>; broken?: RegExp };
// Answers the gh calls the board makes, one JSON object per line the way `gh api --jq '.[]'` prints a list.
function fakeGh({ pulls = [], reviews = {}, inline = {}, broken }: Repo = {}) {
  const calls: string[] = [];
  const list = (items: object[]) => items.map((item) => `${JSON.stringify(item)}\n`).join("");
  const gh: Gh = async (...args) => {
    const call = args.join(" ");
    calls.push(call);
    if (broken?.test(call)) throw new GhError("gh api: HTTP 404");
    if (args[0] === "auth") return "token\n";
    if (call.includes("/pulls?")) return list(pulls);
    const number = Number(/(?:pulls|issues)\/(\d+)/.exec(call)![1]);
    if (call.includes("/reviews")) return list(reviews[number] ?? []);
    if (call.includes(`/pulls/${number}/comments`)) return list(inline[number] ?? []);
    if (call.includes("/commits")) return list([{ sha: HEAD }]);
    if (call.includes("/comments")) return "";
    return JSON.stringify(pull(number));
  };
  return { gh, calls };
}

const asked = (number: number, author: string) => ({ ...pull(number, author), requested_reviewers: [{ login: ME }] });

test("what decides the bucket of a PR", () => {
  const cases: [string, Given, string][] = [
    ["no review of mine", {}, "unreviewed"],
    ["a pending review", { reviews: [review("PENDING", HEAD, day(1))] }, "unreviewed"],
    ["approve on the head", { reviews: [APPROVE] }, "done"],
    ["changes requested on the head", { reviews: [review("CHANGES_REQUESTED", HEAD, day(1))] }, "waiting"],
    ["a comment of mine on the head", { reviews: [review("COMMENTED", HEAD, day(1))], inline: [comment(ME, day(2))] }, "waiting"],
    ["dismissed, even on the head", { reviews: [review("DISMISSED", HEAD, day(1))] }, "stale"],
    ["dismissed with nothing standing on the head", { reviews: [review("APPROVED", OLD, day(1)), review("DISMISSED", HEAD, day(2))] }, "stale"],
    ["the latest review", { reviews: [review("CHANGES_REQUESTED", OLD, day(1)), review("APPROVED", HEAD, day(2))] }, "done"],
    ["a reply before my review", { reviews: [review("APPROVED", HEAD, day(2))], inline: [comment("author", day(1))] }, "done"],
    ["an empty review wrapper is not a reply", { reviews: [APPROVE, review("COMMENTED", HEAD, day(2), "author", "")] }, "done"],
    ["an ack never hides a new commit", { reviews: [review("APPROVED", OLD, day(1))], acked: day(9) }, "stale"],
  ];
  for (const [name, given, bucket] of cases) assert.equal(board(given).bucket, bucket, name);
});

test("commits after my review are counted, and a force-pushed one has no distance", () => {
  const behind = board({ reviews: [review("APPROVED", OLD, day(1))] });
  assert.deepEqual([behind.bucket, behind.behind], ["stale", 1]);
  const gone = board({ reviews: [review("APPROVED", "c".repeat(40), day(1))] });
  assert.deepEqual([gone.bucket, gone.behind], ["stale", null]);
});

test("a dismissed duplicate and a reply wrapper of mine leave my verdict in force", () => {
  const duplicate = board({ reviews: [APPROVE, review("DISMISSED", HEAD, day(2))] });
  assert.deepEqual([duplicate.bucket, duplicate.state], ["done", "APPROVED"]);
  const replied = board({ reviews: [review("APPROVED", OLD, day(1)), review("COMMENTED", HEAD, day(3), ME, "")] });
  assert.deepEqual([replied.bucket, replied.state], ["stale", "APPROVED"]);
});

test("human replies reopen a review, bot comments are only counted, and an ack covers what was read", () => {
  const human = board({ reviews: [APPROVE], inline: [comment("author", day(2)), comment("author", day(4))], conversation: [comment("author", day(3))] });
  assert.deepEqual([human.bucket, human.human, human.reply_at], ["reply", 3, day(4)]);
  const bot = board({ reviews: [APPROVE], conversation: [comment("bot", day(2), "Bot")] });
  assert.deepEqual([bot.bucket, bot.human, bot.bots, bot.reply_at], ["done", 0, 1, null]);
  const read = board({ reviews: [APPROVE], inline: [comment("author", day(2)), comment("author", day(3))], acked: day(3) });
  assert.deepEqual([read.bucket, read.human], ["done", 0]);
  const later = board({ reviews: [APPROVE], inline: [comment("author", day(2)), comment("author", day(4))], acked: day(2) });
  assert.deepEqual([later.bucket, later.human], ["reply", 1]);
  const oldAck = board({ reviews: [review("APPROVED", HEAD, day(5))], inline: [comment("author", day(6))], acked: "2025-12-01T00:00:00Z" });
  assert.equal(oldAck.bucket, "reply");
});

test("a deleted account is a ghost, not a crash", () => {
  const ghost = board({ reviews: [APPROVE], inline: [{ user: null, created_at: day(2), body: "left before the account was deleted" }] });
  assert.deepEqual([ghost.bucket, ghost.human, ghost.bots], ["reply", 1, 0]);
  assert.equal(classify({ ...pull(), user: null }, [], [], [], [], ME).author, "ghost");
});

test("ages use the largest unit", () => {
  const now = new Date("2026-01-03T00:00:00Z");
  const times = ["2026-01-02T23:30:00Z", "2026-01-02T20:00:00Z", "2025-12-30T00:00:00Z", null];
  assert.deepEqual(times.map((time) => age(time, now)), ["30m", "4h", "4d", ""]);
});

test("the screen summarizes, skips empty groups and keeps its columns apart", () => {
  const now = new Date("2026-01-03T00:00:00Z");
  assert.match(render([board()], now, false, 100, "head"), /#1\s+author\s+-\s+-\s/);
  const long = { ...board({ reviews: [review("COMMENTED", HEAD, day(1))] }), author: "liamnguyen4-source" };
  assert.match(render([long], now, false, 120, "h"), /liamnguyen4-s COMMENTED/);
  const stale = { ...board({ reviews: [review("APPROVED", OLD, day(1))] }), draft: true };
  const text = render([stale], now, false, 100, "head");
  assert.equal(text.split("\n")[1], "Review lại 1");
  assert.match(text, /\+1 .*DRAFT t/);
  assert.doesNotMatch(text, /Chưa review \(/);
  assert.equal(render([], now, false, 100, "head").split("\n")[1], "không có PR nào");
});

test("the env file is read the way the extension quotes it", (t) => {
  const path = join(tempDir(t), ".pipeline-env");
  writeFileSync(path, "export EMPTY=''\nexport PATTERN='^(Sotatek-.*|it'\\''s)$'\nexport BARE=a/b other\nexport D=\"x \\\" y\"\n");
  assert.deepEqual(readEnvFile(path), { EMPTY: "", PATTERN: "^(Sotatek-.*|it's)$", BARE: "a/b", D: 'x " y' });
  writeFileSync(path, "export BAD='open\n");
  assert.throws(() => readEnvFile(path), /unbalanced quote/);
});

test("ack stores the newest reply of others, not my own or empty ones, and keeps the other marks", async (t) => {
  const output = capture(t);
  const path = join(tempDir(t), "sub", "ack.json");
  mkdirSync(dirname(path));
  writeFileSync(path, '{"o/r#1": "2026-01-01T00:00:00Z"}');
  const { gh } = fakeGh({
    reviews: { 7: [APPROVE, review("COMMENTED", HEAD, day(9), "author", "")], 8: [APPROVE] },
    inline: { 7: [comment("author", day(2)), comment(ME, day(8)), comment("bot", day(5), "Bot")] },
  });
  assert.equal(await ack(gh, "o/r", [7, 8], ME, path), true);
  assert.equal(readFileSync(path, "utf8"), '{\n "o/r#1": "2026-01-01T00:00:00Z",\n "o/r#7": "2026-01-05T00:00:00Z"\n}\n');
  assert.match(output.out, /#8: chưa có phản hồi nào/);
  assert.deepEqual(readdirSync(dirname(path)), ["ack.json"]);
});

test("one unreadable PR does not drop the acks of the others", async (t) => {
  const output = capture(t);
  const path = join(tempDir(t), "ack.json");
  const inline = [comment("author", day(2))];
  const { gh } = fakeGh({ inline: { 1: inline, 2: inline }, broken: /\/99\// });
  assert.equal(await ack(gh, "o/r", [1, 99, 2], ME, path), false);
  assert.deepEqual(readAcks(path), { "o/r#1": day(2), "o/r#2": day(2) });
  assert.match(output.err, /#99: không đọc được \(gh api: HTTP 404\)/);
});

test("a write that fails leaves the old ack file readable", async (t) => {
  capture(t);
  const path = join(tempDir(t), "ack.json");
  writeFileSync(path, '{"o/r#1": "2026-01-01T00:00:00Z"}');
  mkdirSync(`${path}.tmp`);
  await assert.rejects(ack(fakeGh({ inline: { 2: [comment("author", day(2))] } }).gh, "o/r", [2], ME, path));
  assert.deepEqual(readAcks(path), { "o/r#1": day(1) });
  assert.deepEqual(readAcks("/nonexistent/ack.json"), {});
});

test("a PR applies only its own ack, and becomes an error row when it cannot be read", async () => {
  const { gh } = fakeGh({ reviews: { 7: [APPROVE] }, inline: { 7: [comment("author", day(2))] } });
  const bucket = async (acks: Record<string, string>) => ((await load(gh, "o/r", 7, ME, acks)) as { bucket: string }).bucket;
  assert.equal(await bucket({ "o/r#7": day(3) }), "done");
  assert.equal(await bucket({ "o/r#8": day(3) }), "reply");
  assert.deepEqual(await load(fakeGh({ broken: /reviews/ }).gh, "o/r", 7, ME), { number: 7, error: "gh api: HTTP 404" });
  const html: Gh = async () => "<html>";
  assert.match(((await load(html, "o/r", 7, ME)) as { error: string }).error, /JSON lỗi/);
});

test("--json lists the requested and reviewed PRs of matching authors, from the open pulls and never from search", async (t) => {
  const output = capture(t);
  const pulls = [asked(1, "Sotatek-A"), { ...pull(2, "Sotatek-B"), requested_reviewers: [] }, asked(3, "human"), { ...pull(4, "Sotatek-C"), requested_reviewers: [] }];
  const { gh, calls } = fakeGh({ pulls, reviews: { 2: [APPROVE] } });
  assert.equal(await main(["--repo", "o/r", "--reviewer", ME, "--author-pattern", "^Sotatek-", "--json"], gh), 0);
  assert.deepEqual(JSON.parse(output.out).map((row: { number: number; bucket: string }) => [row.number, row.bucket]), [[1, "unreviewed"], [2, "done"]]);
  assert.ok(!calls.some((call) => call.includes("search") || call.includes("/3/")));
  assert.equal(calls.filter((call) => call.includes("pulls/2/reviews")).length, 1);
  assert.equal(JSON.parse(output.out)[1].head, HEAD, "a row says which head it was judged on");
});

test("a PR that cannot be read is reported, and --json exits 1 so an empty list is never taken for nothing to do", async (t) => {
  const output = capture(t);
  const { gh } = fakeGh({ pulls: [asked(5, "a"), { ...pull(6), requested_reviewers: [] }], broken: /\/[56]\// });
  assert.equal(await main(["--repo", "o/r", "--reviewer", ME, "--json"], gh), 1);
  assert.equal(output.out, "[]\n");
  assert.match(output.err, /#5: không đọc được[\s\S]*#6: không đọc được/);
  assert.equal(await main(["--repo", "o/r", "--reviewer", ME], gh), 0);
});

test("a token in the environment is used as is, otherwise gh is asked for the reviewer's", async (t) => {
  capture(t, { GH_TOKEN: "from-env", REPO: "o/r", REVIEWER: ME });
  const given = fakeGh();
  await main(["--json"], given.gh);
  assert.ok(!given.calls.some((call) => call.startsWith("auth")));
  delete process.env.GH_TOKEN;
  const asking = fakeGh();
  await main(["--json"], asking.gh);
  assert.equal(asking.calls[0], `auth token -h github.com -u ${ME}`);
  assert.equal(process.env.GH_TOKEN, "token");
});

test("--ack reads only the replies of the PRs named", async (t) => {
  capture(t);
  const cwd = process.cwd();
  process.chdir(tempDir(t));
  t.after(() => process.chdir(cwd));
  const { gh, calls } = fakeGh({ inline: { 5: [comment("author", day(2))] } });
  assert.equal(await main(["--repo", "o/r", "--reviewer", ME, "--ack", "5", "6"], gh), 0);
  assert.ok(!calls.some((call) => call.includes("pulls?") || call.includes("/commits")));
  assert.deepEqual(readAcks(), { "o/r#5": day(2) });
});

test("missing settings and wrong arguments stop before GitHub is asked", async (t) => {
  const output = capture(t);
  const { gh, calls } = fakeGh();
  const cwd = process.cwd();
  process.chdir(tempDir(t));
  t.after(() => process.chdir(cwd));
  assert.equal(await main([], gh), 1);
  assert.match(output.err, /thiếu REPO và REVIEWER/);
  for (const argv of [["--ack"], ["--ack", "x"], ["7"], ["--nope"]]) assert.equal(await main(argv, gh), 2, argv.join(" "));
  assert.deepEqual(calls, []);
});

test("the review_board.py launcher reaches the board", (t) => {
  const done = spawnSync("python3.12", [join(ENGINE, "review_board.py")], { cwd: tempDir(t), encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(done.status, 1, done.stdout + done.stderr);
  assert.match(done.stderr, /thiếu REPO và REVIEWER/);
});
