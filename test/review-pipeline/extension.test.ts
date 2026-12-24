import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parsePrLink, parseBegin, readPipelineEnv, activeFor, STEP_MS, repoOf, splitFlags, findRoot, handbookOf, assembleTools, claimProjectRules, renderTimes, linkDraft, readPolicy, ruleRoots, projectRulesDir, readWidget, kickoff, withIdleWarning, IDLE_MS, STALE_TOOLS_MS, POLL_MS, RV_LAUNCHER, repo, setup, ledgerRows, perPr } from "./helpers.ts";

const RULES = ["/rules/project", "/rules/global"];

test("parsePrLink reads a GitHub PR link, with or without scheme and trailing path, and nothing else", () => {
  const link = "https://github.com/swaglive/swag-server/pull/19233";
  assert.deepEqual(parsePrLink(link), { repo: "swaglive/swag-server", pr: "19233" });
  assert.deepEqual(parsePrLink(`${link}/files`), { repo: "swaglive/swag-server", pr: "19233" });
  assert.deepEqual(parsePrLink(`${link}#discussion_r1`), { repo: "swaglive/swag-server", pr: "19233" });
  assert.deepEqual(parsePrLink(`  github.com/swaglive/swag-server/pull/19233  `), { repo: "swaglive/swag-server", pr: "19233" });
  assert.deepEqual(parsePrLink("https://github.com/swaglive/swag-openim/pull/73"), { repo: "swaglive/swag-openim", pr: "73" });
  assert.equal(parsePrLink("19233"), undefined);
  assert.equal(parsePrLink("#19233"), undefined);
  assert.equal(parsePrLink(""), undefined);
  assert.equal(parsePrLink(`${link} and more words`), undefined);
  assert.equal(parsePrLink("https://github.com/swaglive/swag-server/issues/19233"), undefined);
});

test("findRoot walks up from a subdirectory to the git checkout, and stops at the filesystem root", () => {
  const { root } = repo();
  const sub = join(root, "swag", "features");
  mkdirSync(sub, { recursive: true });
  assert.equal(findRoot(sub), root);
  assert.equal(findRoot(mkdtempSync(join(tmpdir(), "no-repo-"))), undefined);
});

test("handbookOf prefers AGENTS.local.md, falls back to AGENTS.md, and is undefined without either", () => {
  const both = repo().root;
  writeFileSync(join(both, "AGENTS.md"), "x");
  assert.equal(handbookOf(both), join(both, "AGENTS.local.md"));
  const only = repo(undefined, { handbook: "AGENTS.md" }).root;
  assert.equal(handbookOf(only), join(only, "AGENTS.md"));
  assert.equal(handbookOf(repo(undefined, { handbook: null }).root), undefined);
});

test("ruleRoots lists the project rules before the global ones and skips a folder without steps", () => {
  const f = repo();
  assert.deepEqual(ruleRoots(f.root), [projectRulesDir(f.root)]);
  mkdirSync(join(f.globalRules, "steps"), { recursive: true });
  assert.deepEqual(ruleRoots(f.root), [projectRulesDir(f.root), f.globalRules]);
  const globalOnly = repo(undefined, { projectRules: false });
  assert.deepEqual(ruleRoots(globalOnly.root), []);
  mkdirSync(join(globalOnly.globalRules, "steps"), { recursive: true });
  assert.deepEqual(ruleRoots(globalOnly.root), [globalOnly.globalRules]);
});

test("projectRulesDir encodes the repo path like memory does, maps a linked worktree to its main repo, and avoids another repo's folder", () => {
  const { root } = repo();
  const home = process.env.REVIEW_PIPELINE_HOME!;
  const real = realpathSync.native(root);
  assert.equal(projectRulesDir(root), join(home, "projects", real.replaceAll("/", "-")));

  const linked = mkdtempSync(join(tmpdir(), "linked-"));
  const gitDir = join(root, ".git", "worktrees", "wt");
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(gitDir, "commondir"), "../..\n");
  writeFileSync(join(linked, ".git"), `gitdir: ${gitDir}\n`);
  assert.equal(projectRulesDir(linked), projectRulesDir(root));

  const claimed = projectRulesDir(root);
  mkdirSync(claimed, { recursive: true });
  writeFileSync(join(claimed, ".project.json"), JSON.stringify({ root: "/some/other/place" }));
  assert.match(projectRulesDir(root), new RegExp(`^${claimed}-[0-9a-f]{10}$`));
});

test("assembleTools links the engine, lets global then project files override it, and rebuilds on every run", () => {
  const f = repo();
  writeFileSync(join(f.engine, "impact_map.py"), "engine");
  mkdirSync(join(f.globalRules, "steps"), { recursive: true });
  mkdirSync(join(f.globalRules, "tools"), { recursive: true });
  writeFileSync(join(f.globalRules, "tools", "impact_map.py"), "global");
  writeFileSync(join(f.globalRules, "tools", "only_global.sh"), "g");
  mkdirSync(join(projectRulesDir(f.root), "tools"), { recursive: true });
  writeFileSync(join(projectRulesDir(f.root), "tools", "impact_map.py"), "project");
  writeFileSync(join(projectRulesDir(f.root), "tools", "check_draft_x.py"), "x");
  const tools = join(f.root, "reports", "reviews", "tools");
  const rules = ruleRoots(f.root);
  assert.equal(assembleTools(f.root, rules), undefined);
  assert.equal(readFileSync(join(tools, "impact_map.py"), "utf8"), "project");
  assert.equal(readFileSync(join(tools, "only_global.sh"), "utf8"), "g");
  assert.equal(readFileSync(join(tools, "check_draft_x.py"), "utf8"), "x");
  assert.ok(readFileSync(join(tools, "pipeline_step.py"), "utf8").length > 0);
  rmSync(join(projectRulesDir(f.root), "tools", "impact_map.py"), { force: true });
  assert.equal(assembleTools(f.root, ruleRoots(f.root)), undefined);
  assert.equal(readFileSync(join(tools, "impact_map.py"), "utf8"), "global");
});

test("a project override lands flat in the assembled tools, and one left in the old tools/v2 folder is refused, not skipped", () => {
  const f = repo();
  const overrides = join(projectRulesDir(f.root), "tools");
  mkdirSync(overrides, { recursive: true });
  writeFileSync(join(overrides, "check_draft_x.py"), "flat");
  assert.equal(assembleTools(f.root, ruleRoots(f.root)), undefined);
  const tools = join(f.root, "reports", "reviews", "tools");
  assert.equal(readFileSync(join(tools, "check_draft_x.py"), "utf8"), "flat");
  assert.equal(existsSync(join(tools, "v2")), false);

  mkdirSync(join(overrides, "v2"));
  writeFileSync(join(overrides, "v2", "check_draft_y.py"), "legacy");
  const before = readlinkSync(tools);
  assert.match(assembleTools(f.root, ruleRoots(f.root)) ?? "", /tools\/v2 không còn được dùng/);
  assert.equal(readlinkSync(tools), before);
});

test("assembleTools replaces a link left by an older version and refuses a real folder it does not manage", () => {
  const f = repo();
  const tools = join(f.root, "reports", "reviews", "tools");
  mkdirSync(dirname(tools), { recursive: true });
  symlinkSync(f.engine, tools);
  assert.equal(assembleTools(f.root, ruleRoots(f.root)), undefined);
  assert.notEqual(readlinkSync(tools), f.engine);
  assert.equal(existsSync(f.engine), true);
  const real = repo();
  const realTools = join(real.root, "reports", "reviews", "tools");
  mkdirSync(realTools, { recursive: true });
  writeFileSync(join(realTools, "impact_map.py"), "mine");
  assert.match(assembleTools(real.root, ruleRoots(real.root)) ?? "", /chưa do review-pipeline quản lý/);
  assert.equal(readFileSync(join(realTools, "impact_map.py"), "utf8"), "mine");
});

test("assembleTools keeps the folder when a rebuild would be the same, and swaps it in one step when it differs", () => {
  const f = repo();
  const reviews = join(f.root, "reports", "reviews");
  const tools = join(reviews, "tools");
  assert.equal(assembleTools(f.root, ruleRoots(f.root), { REPO: "o/r" }), undefined);
  const first = readlinkSync(tools);
  mkdirSync(join(f.engine, "__pycache__"));
  assert.equal(assembleTools(f.root, ruleRoots(f.root), { REPO: "o/r" }), undefined);
  assert.equal(readlinkSync(tools), first);
  assert.equal(assembleTools(f.root, ruleRoots(f.root), { REPO: "o/other" }), undefined);
  const second = readlinkSync(tools);
  assert.notEqual(first, second);
  assert.equal(existsSync(first), false);
  assert.deepEqual(readdirSync(reviews).filter((name) => name.startsWith(".tools-") || name.includes(".swap-")), [second.split("/").pop()]);
  assert.equal(existsSync(join(f.engine, "pipeline_step.py")), true);
});

test("assembleTools does not replace a folder another open review is using", () => {
  const f = repo();
  const tools = join(f.root, "reports", "reviews", "tools");
  const env = { REPO: "o/r" };
  const build = (pr: string, repoName = env.REPO) => assembleTools(f.root, [], { REPO: repoName }, pr);
  assert.equal(build("1"), undefined);
  const first = readlinkSync(tools);
  assert.equal(build("2"), undefined, "the same build is shared");
  assert.equal(readlinkSync(tools), first);

  assert.match(build("2", "o/changed") ?? "", /đang được review #1 dùng/);
  assert.equal(readlinkSync(tools), first);
  assert.match(readFileSync(join(tools, ".pipeline-env"), "utf8"), /o\/r/);

  const events = writeEvents(f.root, "1", ["begin", "end"]);
  utimesSync(events, new Date(), new Date(Date.now() + 1000));
  assert.equal(build("2", "o/changed"), undefined, "an ended review releases the folder");
  assert.notEqual(readlinkSync(tools), first);
});

test("assembleTools ignores the claim of a dead process, and waits for no one else's build", () => {
  const f = repo();
  const reviews = join(f.root, "reports", "reviews");
  assert.equal(assembleTools(f.root, [], { REPO: "o/r" }, "1"), undefined);
  writeFileSync(join(reviews, "evidence", "1", "gates", "claim"), String(spawnSync("true").pid));
  assert.equal(assembleTools(f.root, [], { REPO: "o/changed" }, "2"), undefined);

  writeFileSync(join(reviews, ".tools.lock"), "1");
  assert.match(assembleTools(f.root, [], { REPO: "o/r" }, "2") ?? "", /đang dựng reports\/reviews\/tools/);
});

test("assembleTools ignores the claim of a process whose pid was recycled", () => {
  const f = repo();
  const reviews = join(f.root, "reports", "reviews");
  assert.equal(assembleTools(f.root, [], { REPO: "o/r" }, "1"), undefined);
  // The claim's pid is alive, but the file's mtime (2020) is older than the process's start time, so the pid was
  // reused by a process that began after the file was written. A recycled pid must not hold the tools folder.
  const claim = join(reviews, "evidence", "1", "gates", "claim");
  utimesSync(claim, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
  assert.equal(assembleTools(f.root, [], { REPO: "o/changed" }, "2"), undefined, "a recycled pid does not hold the folder");
});

test("assembleTools writes the environment next to the tools, quoted for sh, and a script run by hand loads it", () => {
  const f = repo();
  const real = join(dirname(new URL(import.meta.url).pathname), "..", "..", "review-pipeline");
  process.env.REVIEW_PIPELINE_ENGINE = real;
  const env = { REPO: "o/r", RV: f.root, HANDBOOK: join(f.root, "AGENTS.local.md"), REVIEWER: "it's-me", GATES: "00 02", WT_PREFIX: "wt-" };
  assert.equal(assembleTools(f.root, [], env), undefined);
  const file = join(f.root, "reports", "reviews", "tools", ".pipeline-env");
  const loaded = execFileSync("sh", ["-c", `. "${file}"; printf '%s|%s' "$REVIEWER" "$GATES"`], { encoding: "utf8" });
  assert.equal(loaded, "it's-me|00 02");
  const run = (script: string, ...args: string[]) =>
    spawnSync("sh", [join(f.root, "reports", "reviews", "tools", "rv"), script, ...args], { cwd: f.root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, REVIEW_PIPELINE_HOME: process.env.REVIEW_PIPELINE_HOME } }); // the gates write the error ledger
  // The fake reviewer has no token, so each script stops at its first gh call; what matters is that it got that far.
  for (const script of ["gate_intake", "pipeline_status", "after_post", "comments_seen"]) {
    const out = run(script, "1", "draft.md");
    assert.doesNotMatch(out.stdout + out.stderr, /set RV|set REPO|set REVIEWER|set HANDBOOK|unbound variable/, script);
  }
  assert.match(run("gate_intake", "1").stdout, /INTAKE: ABORT/);
  const named = spawnSync("sh", [join(real, "rv"), "gate_intake", "1"], { cwd: f.root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.match(named.stderr, /set RV/);
});

test("findRoot maps a PR worktree to the review clone instead of the worktree itself", () => {
  const f = repo();
  const gitDir = join(f.root, ".git", "worktrees", "wt");
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(gitDir, "commondir"), "../..\n");
  const worktree = mkdtempSync(join(tmpdir(), "swag-pr-"));
  writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  mkdirSync(join(worktree, "swag"));
  assert.equal(findRoot(join(worktree, "swag")), realpathSync.native(f.root));
  assert.equal(findRoot(join(f.root, "swag")), f.root);
});

test("claimProjectRules records the owner once, and only for a folder that has rules", () => {
  const f = repo();
  const file = join(projectRulesDir(f.root), ".project.json");
  claimProjectRules(f.root);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { root: realpathSync.native(f.root) });
  writeFileSync(file, JSON.stringify({ root: realpathSync.native(f.root), kept: true }));
  claimProjectRules(f.root);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).kept, true);
  const bare = repo(undefined, { projectRules: false });
  claimProjectRules(bare.root);
  assert.equal(existsSync(join(projectRulesDir(bare.root), ".project.json")), false);
});

test("/review-pr does not touch the checkout when the agent is busy", async () => {
  const f = repo();
  const { commands, ctx, notes } = setup();
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(f.root, false));
  assert.match(notes[0], /bận/);
  assert.equal(existsSync(join(f.root, "reports")), false);
  assert.equal(existsSync(join(projectRulesDir(f.root), ".project.json")), false);
});

test("readPolicy merges pipeline.json with the project over global, and rejects a typo or a wrong type", () => {
  const f = repo();
  mkdirSync(join(f.globalRules, "steps"), { recursive: true });
  writeFileSync(join(f.globalRules, "pipeline.json"), JSON.stringify({ worktreePrefix: "g-", impactSections: 8, gates: ["00", "06"] }));
  writeFileSync(join(projectRulesDir(f.root), "pipeline.json"), JSON.stringify({ worktreePrefix: "p-", draftCheck: "check.py", authorPattern: "^(a|b)-", baseBranch: "release/1.x" }));
  assert.deepEqual(readPolicy(ruleRoots(f.root)), { worktreePrefix: "p-", impactSections: 8, gates: ["00", "06"], draftCheck: "check.py", authorPattern: "^(a|b)-", baseBranch: "release/1.x" });
  for (const bad of [{ checks: [["run.sh"]] }, { gate: ["00"] }, { gates: ["99"] }, { impactSections: 0 }, { draftCheck: "../x.py" }, { worktreePrefix: 3 }, { authorPattern: "" }, { authorPattern: "(" }, { authorPattern: "^x-[[:alnum:]]+$" }, { authorPattern: 5 }, { k3sHost: "k3s" }, { k3sHost: "root@k3s; rm -rf /" }, { k3sHost: 3 }, { k3sHost: "locals" }, { k3sHost: "Local" }, { baseBranch: "" }, { baseBranch: "a b" }, { baseBranch: "-x" }, { baseBranch: 3 }]) {
    writeFileSync(join(projectRulesDir(f.root), "pipeline.json"), JSON.stringify(bad));
    assert.throws(() => readPolicy(ruleRoots(f.root)), /lạ hoặc giá trị sai kiểu/);
  }
  // "local" is not a node address: rv_k3s.sh takes it to mean "this caller already runs in the cluster" (the review agent's pod).
  writeFileSync(join(projectRulesDir(f.root), "pipeline.json"), JSON.stringify({ k3sHost: "local" }));
  assert.deepEqual(readPolicy(ruleRoots(f.root)), { worktreePrefix: "g-", impactSections: 8, gates: ["00", "06"], k3sHost: "local" });
  writeFileSync(join(projectRulesDir(f.root), "pipeline.json"), "{nope");
  assert.throws(() => readPolicy(ruleRoots(f.root)), /không đọc được/);
});

test("readPolicy merges the triggers vocabulary key by key and takes only an object", () => {
  const f = repo();
  mkdirSync(join(f.globalRules, "steps"), { recursive: true });
  writeFileSync(join(f.globalRules, "pipeline.json"), JSON.stringify({ triggers: { cross: "g", flag: "gf" } }));
  writeFileSync(join(projectRulesDir(f.root), "pipeline.json"), JSON.stringify({ triggers: { cross: "p", crossByExt: { ".go": "x" } } }));
  assert.deepEqual(readPolicy(ruleRoots(f.root)).triggers, { cross: "p", flag: "gf", crossByExt: { ".go": "x" } });
  for (const bad of ["x", ["cross"], null, 3]) {
    writeFileSync(join(projectRulesDir(f.root), "pipeline.json"), JSON.stringify({ triggers: bad }));
    assert.throws(() => readPolicy(ruleRoots(f.root)), /lạ hoặc giá trị sai kiểu/);
  }
});

test("/review-pr exports the policy to the pipeline, always keeps intake, and defaults the worktree prefix to the repo name", async () => {
  const f = repo("https://github.com/swaglive/example-service.git");
  const { commands, ctx, handlers } = setup();
  await commands["review-pr"]("https://github.com/swaglive/example-service/pull/1076", ctx(f.root));
  assert.equal(readFileSync(join(f.work, "policy.txt"), "utf8"), "example-service-pr- - - - - - - - -\n");
  handlers.session_shutdown();
  writeFileSync(join(projectRulesDir(f.root), "pipeline.json"), JSON.stringify({ worktreePrefix: "swag-op-pr-", gates: ["02", "06"], impactSections: 9, draftCheck: "check_draft_opc.py", authorPattern: "^acme-", baseBranch: "main", k3sHost: "root@k3s.example.ts.net", triggers: { cross: "(a|b)", flag: "x" }, watchPaths: "^(db/|deploy/)" }));
  await commands["review-pr"]("https://github.com/swaglive/example-service/pull/1076", ctx(f.root));
  assert.equal(readFileSync(join(f.work, "policy.txt"), "utf8"), "swag-op-pr- 00 02 06 9 check_draft_opc.py ^acme- main root@k3s.example.ts.net {\"cross\":\"(a|b)\",\"flag\":\"x\"} ^(db/|deploy/)\n");
  handlers.session_shutdown();
});

test("/review-pr stops with a clear message when pipeline.json is wrong, before it touches the checkout", async () => {
  const f = repo();
  writeFileSync(join(projectRulesDir(f.root), "pipeline.json"), JSON.stringify({ gate: [] }));
  const { commands, notes, sent, ctx } = setup();
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(f.root));
  assert.equal(sent.length, 0);
  assert.match(notes[0], /pipeline\.json: khóa "gate" lạ/);
  assert.equal(existsSync(join(f.root, "reports")), false);
});

test("linkDraft makes the draft step clickable once it has started and the draft exists", () => {
  const draft = new URL(import.meta.url).pathname;
  const lines = ["\u261d 05 draft (8m33s)", "\u25b6 05 draft (3s)", "\u00b7 05 draft", "\u00b7 06 post"];
  const out = linkDraft(lines, draft);
  assert.equal(out[0], `\u261d \x1b]8;;file://${draft}\x1b\\05 draft\x1b]8;;\x1b\\ (8m33s)`);
  assert.ok(out[1]!.includes("]8;;file://"));
  assert.deepEqual(out.slice(2), lines.slice(2));
  assert.deepEqual(linkDraft(lines, `${draft}.missing`), lines);
});

test("renderTimes turns the engine's since marks into the time that has passed, and leaves other text alone", () => {
  const now = 1_000_000 * 1000;
  assert.deepEqual(
    renderTimes(["Review #7: Đang ở bước 01 comments ({{since:999955}}): đọc", "▶ 01 comments ({{since:999955}})", "✔ 00 intake (12s)", "· 02 map"], now),
    ["Review #7: Đang ở bước 01 comments (45s): đọc", "▶ 01 comments (45s)", "✔ 00 intake (12s)", "· 02 map"],
  );
  assert.equal(renderTimes(["({{since:999875}})"], now)[0], "(2m05s)");
  assert.equal(renderTimes(["({{since:1000000}}) ({{since:1000500}})"], now)[0], "(0s) (0s)");
});

test("/review-pr widget keeps counting while the engine's file does not change", async () => {
  const { root, work } = repo();
  const { commands, widgets, ctx, handlers } = setup();
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
  const start = Math.floor(Date.now() / 1000) - 120;
  writeFileSync(join(work, "widget.txt"), `Review #19233: Đang ở bước 01 comments ({{since:${start}}}): đọc\n▶ 01 comments ({{since:${start}}})\n`);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS + 400));
  const first = widgets.at(-1)![0];
  assert.match(first, /\(2m0[0-9]s\)/);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS * 2 + 400));
  assert.notEqual(widgets.at(-1)![0], first);
  handlers.session_shutdown();
});

test("readWidget returns the lines of the file, or undefined while it is missing or empty", () => {
  const { root } = repo();
  assert.equal(readWidget(join(root, "missing.txt")), undefined);
  const file = join(root, "w.txt");
  writeFileSync(file, "");
  assert.equal(readWidget(file), undefined);
  writeFileSync(file, "a\n\nb\n");
  assert.deepEqual(readWidget(file), ["a", "b"]);
});

test("kickoff names the PR and the URL, and keeps the step 06 stop", () => {
  const text = kickoff("swaglive/swag-server", "Sotatek-TheoNguyen2", RULES, "19233", "http://127.0.0.1:8765");
  assert.match(text, /swaglive\/swag-server #19233/);
  assert.match(text, /__REVIEWER__ = Sotatek-TheoNguyen2/);
  assert.match(text, /\/rules\/project, \/rules\/global/);
  assert.match(text, /http:\/\/127\.0\.0\.1:8765/);
  assert.match(text, /Dừng sau bước 05/);
});

test("/review-pr opens the UI, shows the widget, then hands the agent its kickoff once", async () => {
  const { root, work } = repo();
  const { commands, notes, sent, widgets, statuses, ctx, handlers } = setup();
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /#19233/);
  assert.match(sent[0], /127\.0\.0\.1:9/);
  assert.match(notes.join("\n"), /UI ở http:\/\/127\.0\.0\.1:9/);
  assert.deepEqual(widgets[0], ["Review #19233: Đang ở bước 00 intake", "▶ 00 intake"]);
  assert.equal(statuses[0], "Review #19233: Đang ở bước 00 intake");

  writeFileSync(join(work, "widget.txt"), "Review #19233: Xong: đã post\n✔ 00 intake\n");
  await new Promise((resolve) => setTimeout(resolve, POLL_MS + 400));
  assert.equal(widgets.at(-1)?.[0], "Review #19233: Xong: đã post");
  handlers.session_shutdown();
});

test("/review-pr refuses outside a checkout, with a busy agent, without a link, and for a repo that is not the checkout's", async () => {
  const { root, work } = repo();
  const { commands, notes, sent, ctx } = setup();
  const review = commands["review-pr"];
  await review("", ctx(root));
  await review("19233", ctx(root));
  await review("https://github.com/swaglive/swag-server/pull/19233", ctx(mkdtempSync(join(tmpdir(), "elsewhere-"))));
  await review("https://github.com/swaglive/swag-openim/pull/1234", ctx(root));
  await review("https://github.com/swaglive/swag-server/pull/19233", ctx(root, false));
  assert.equal(sent.length, 0);
  assert.equal(notes.length, 5);
  assert.match(notes[0], /Usage: \/review-pr/);
  assert.match(notes[1], /Usage: \/review-pr/);
  assert.match(notes[2], /review checkout của repo cần review/);
  assert.match(notes[3], /checkout này là swaglive\/swag-server, không phải swaglive\/swag-openim/);
  assert.match(notes[4], /bận/);
  assert.equal(existsSync(join(work, "calls.txt")), false);
});

test("/review-pr refuses a checkout without a handbook, a reviewer or a free tools path, and starts nothing", async () => {
  const link = "https://github.com/swaglive/swag-server/pull/19233";
  const noHandbook = repo(undefined, { handbook: null });
  const noReviewer = repo(undefined, { reviewer: null });
  const realTools = repo();
  mkdirSync(join(realTools.root, "reports", "reviews", "tools"), { recursive: true });
  const { commands, notes, sent, ctx } = setup();
  await commands["review-pr"](link, ctx(noHandbook.root));
  await commands["review-pr"](link, ctx(noReviewer.root));
  await commands["review-pr"](link, ctx(realTools.root));
  assert.equal(sent.length, 0);
  assert.match(notes[0], /AGENTS\.local\.md hoặc AGENTS\.md/);
  assert.match(notes[1], /identity\.guard\.user/);
  assert.match(notes[2], /là thư mục thật/);
  for (const f of [noHandbook, noReviewer, realTools]) assert.equal(existsSync(join(f.work, "calls.txt")), false);
});

test("repoOf reads owner/name from https, scp-style host aliases and ssh remotes, and nothing else", () => {
  assert.equal(repoOf("https://github.com/swaglive/swag-server.git"), "swaglive/swag-server");
  assert.equal(repoOf("https://github.com/swaglive/swag-server"), "swaglive/swag-server");
  assert.equal(repoOf("git@github-harvey:swaglive/example-service.git\n"), "swaglive/example-service");
  assert.equal(repoOf("ssh://git@github.com/swaglive/swag-openim.git"), "swaglive/swag-openim");
  assert.equal(repoOf(""), undefined);
  assert.equal(repoOf("not-a-remote"), undefined);
});

test("/review-pr works in the review checkout of another repo and hands that repo to the pipeline", async () => {
  const { root, work } = repo("git@github-harvey:swaglive/example-service.git", { reviewer: "Sotatek-HarveyTran", handbook: "AGENTS.md" });
  const { commands, notes, sent, tools, ctx, handlers } = setup();
  await commands["review-pr"]("https://github.com/SwagLive/example-service/pull/1077", ctx(root));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /swaglive\/example-service #1077/);
  assert.match(sent[0], /__REPO__ = swaglive\/example-service và __REVIEWER__ = Sotatek-HarveyTran/);
  assert.equal(readFileSync(join(work, "env.txt"), "utf8"), `swaglive/example-service ${root} ${join(root, "AGENTS.md")} Sotatek-HarveyTran ${projectRulesDir(root)}\n`);
  await tools.review_step!("id", { action: "note", step: "01", message: "x" });
  assert.equal(readFileSync(join(work, "env.txt"), "utf8"), `swaglive/example-service ${root} ${join(root, "AGENTS.md")} Sotatek-HarveyTran ${projectRulesDir(root)}\n`);
  assert.doesNotMatch(notes.join("\n"), /Review checkout này/);
  handlers.session_shutdown();
});

test("/review-pr refuses a checkout without a readable origin remote and starts nothing", async () => {
  const { root, work } = repo(null);
  const { commands, notes, sent, ctx } = setup();
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
  assert.equal(sent.length, 0);
  assert.match(notes[0], /Không đọc được remote origin/);
  assert.equal(existsSync(join(work, "calls.txt")), false);
});

test("review_step exists from load, refuses a call before any review, and rejects bad calls after /review-pr", async () => {
  const { root } = repo();
  const { commands, tools, ctx, handlers } = setup();
  assert.ok(tools.review_step);
  await assert.rejects(tools.review_step!("0", { action: "start", step: "00" }), /Không có review đang chạy/);
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
  const call = (params: Record<string, unknown>) => tools.review_step!("1", params);
  await assert.rejects(call({ action: "start" }), /cần step/);
  await assert.rejects(call({ action: "start", step: "09" }), /cần step/);
  await assert.rejects(call({ action: "note", step: "01" }), /cần message/);
  await assert.rejects(call({ action: "jump", step: "01" }), /action phải là/);
  handlers.session_shutdown();
});

test("readPipelineEnv reads back what assembleTools wrote, quotes included, and nothing without RV", () => {
  const { root } = repo();
  const env = { REPO: "o/r", RV: root, HANDBOOK: join(root, "AGENTS.local.md"), REVIEWER: "me", RULES: "/r'ules:/b" };
  assert.equal(assembleTools(root, [], env), undefined);
  const file = join(root, "reports", "reviews", "tools", ".pipeline-env");
  assert.deepEqual(readPipelineEnv(file), env);
  assert.equal(readPipelineEnv(join(root, "missing")), undefined);
  writeFileSync(join(root, "no-rv"), "export REPO='o/r'\n");
  assert.equal(readPipelineEnv(join(root, "no-rv")), undefined);
});

test("review_step works in a process that never ran /review-pr, from the environment the checkout's tools folder holds", async () => {
  const { root, work } = repo();
  assert.equal(assembleTools(root, [], { REPO: "o/r", RV: root, HANDBOOK: join(root, "AGENTS.local.md"), REVIEWER: "me", RULES: "/r'ules" }), undefined);
  const { tools } = setup();
  const before = process.cwd();
  process.chdir(root);
  try {
    assert.equal((await tools.review_step!("1", { action: "start", step: "00", pr: "77" })).content[0].text, "ok start");
    assert.match(readFileSync(join(work, "env.txt"), "utf8"), /^o\/r .* me \/r'ules\n$/);
    assert.deepEqual(readWidget(join(work, "calls.txt")), ["start 77 00"]);
    await assert.rejects(tools.review_step!("2", { action: "start", step: "00" }), /Không có review đang chạy/);
  } finally {
    process.chdir(before);
  }
});

test("review_step says why when neither the session nor the checkout knows the PR", async () => {
  const { root } = repo();
  const { tools } = setup();
  const before = process.cwd();
  process.chdir(root);
  try {
    await assert.rejects(tools.review_step!("1", { action: "start", step: "00", pr: "77" }), /PR #77 chưa chạy \/review-pr.*không có reports\/reviews\/tools\/\.pipeline-env/);
  } finally {
    process.chdir(before);
  }
});

test("kickoff for a background run wraps the task, ends it after step 05 and leaves steps 06 and 07 to this session", () => {
  const text = kickoff("swaglive/swag-server", "me", RULES, "19233", "http://u", undefined, "/co");
  assert.match(text, /agent=review-runner, async=true, cwd=\/co/);
  assert.match(text, /review_step action=start step=<NN> pr=19233/);
  assert.match(text, /KHÔNG làm bước 06 và 07, KHÔNG gọi action=end/);
  assert.match(text, /Chỉ khi họ nói OK mới tự làm tiếp bước 06 và 07 \(review_step pr=19233\)/);
  assert.doesNotMatch(text, /Dừng sau bước 05/);
  const foreground = kickoff("swaglive/swag-server", "me", RULES, "19233", "http://u");
  assert.doesNotMatch(foreground, /review-runner|KHÔNG làm bước 06/);
  assert.match(foreground, /Dừng sau bước 05/);
  assert.match(foreground, /đã mở.*không gọi lại review_start hoặc \/review-pr/i);
  assert.match(text, /đã mở.*không gọi lại review_start hoặc \/review-pr/i);
});

test("/review-pr --bg keeps --bg away from begin and hands the agent a background kickoff", async () => {
  const { root, work } = repo();
  const { commands, sent, ctx, handlers } = setup();
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233 --bg --takeover", ctx(root));
  assert.deepEqual(readWidget(join(work, "calls.txt")), [`begin 19233 --owner ${process.pid} --takeover`]);
  assert.equal(sent.length, 1);
  assert.match(sent[0], new RegExp(`agent=review-runner, async=true, cwd=${root}`));
  handlers.session_shutdown();
});

async function inCheckout<T>(root: string, body: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(root);
  try {
    return await body();
  } finally {
    process.chdir(before);
  }
}

test("review_start and review_board are registered when the extension loads", () => {
  const { tools } = setup();
  assert.ok(tools.review_start);
  assert.ok(tools.review_board);
});

test("review_start opens the review without an idle agent, begins it as /review-pr does, and returns the background kickoff", async () => {
  const { root, work } = repo();
  const { commands, tools, ctx, sent, handlers } = setup();
  // Only the ctx is needed here: the real board would wait on GitHub.
  process.env.REVIEW_BOARD_TIMEOUT_MS = "1";
  await commands["review-board"]("", ctx(root, false)).finally(() => delete process.env.REVIEW_BOARD_TIMEOUT_MS);
  const result = await inCheckout(root, () => tools.review_start!("1", { link: "https://github.com/swaglive/swag-server/pull/19233" }));
  const text = result.content[0].text;
  assert.match(text, /^Review #19233: UI ở http:\/\/127\.0\.0\.1:9/);
  assert.match(text, /agent=review-runner, async=true, cwd=/);
  assert.deepEqual(readWidget(join(work, "calls.txt")), [`begin 19233 --owner ${process.pid}`]);
  assert.equal(sent.length, 0);
  await tools.review_step!("2", { action: "note", step: "00", message: "x", pr: "19233" });
  handlers.session_shutdown();
});

test("review_start with background=false hands back the foreground kickoff", async () => {
  const { root } = repo();
  const { tools } = setup();
  const text = (await inCheckout(root, () => tools.review_start!("1", { link: "https://github.com/swaglive/swag-server/pull/19233", background: false }))).content[0].text;
  assert.doesNotMatch(text, /review-runner/);
  assert.match(text, /Dừng sau bước 05/);
});

test("review_start reuses its own foreground review without starting again, but refuses a background review or a different owner", async () => {
  const { root, work } = repo();
  const { tools, handlers } = setup();
  const link = "https://github.com/swaglive/swag-server/pull/19233";
  const start = (url = link, background = false) => inCheckout(root, () => tools.review_start!("1", { link: url, background }));
  await start();
  const events = writeEvents(root, "19233", ["begin", "start"]);
  const owner = join(dirname(events), "owner");
  writeFileSync(owner, String(process.pid));
  const head = join(dirname(events), "head.sha");
  const snapshot = join(dirname(events), "reuse-head.sha");
  writeFileSync(head, "a".repeat(40) + "\n");
  const resumed = await start();
  assert.match(resumed.content[0].text, /tiếp tục.*review_step/i);
  assert.match(resumed.content[0].text, /reuse-head\.sha.*so sánh.*head.*đổi hoặc không biết.*làm lại.*01.*05/i);
  writeFileSync(head, "b".repeat(40) + "\n");
  await start();
  assert.equal(readFileSync(snapshot, "utf8"), "a".repeat(40) + "\n");
  assert.deepEqual(readWidget(join(work, "calls.txt")), [`begin 19233 --owner ${process.pid}`]);
  await assert.rejects(start("https://github.com/swaglive/other/pull/19233"), /runner|không phải/);
  await assert.rejects(start(link, true), /runner/);
  writeFileSync(owner, "999999999");
  await assert.rejects(start(), /runner/);
  writeFileSync(owner, String(process.pid));
  for (const verdict of ["pass", "manual"]) {
    writeFileSync(snapshot, "a".repeat(40) + "\n");
    process.env.STUB_05 = verdict;
    await tools.review_step!("2", { action: "done", step: "05", pr: "19233" });
    assert.equal(existsSync(snapshot), false, verdict);
  }
  delete process.env.STUB_05;
  writeEvents(root, "19233", ["begin", "start", "end"]);
  await start();
  assert.equal(readWidget(join(work, "calls.txt"))?.length, 4);
  handlers.session_shutdown();

  const other = repo();
  const bg = setup();
  await inCheckout(other.root, () => bg.tools.review_start!("1", { link }));
  const bgEvents = writeEvents(other.root, "19233", ["begin", "start"]);
  writeFileSync(join(dirname(bgEvents), "owner"), String(process.pid));
  await assert.rejects(inCheckout(other.root, () => bg.tools.review_start!("1", { link, background: false })), /runner/);
  bg.handlers.session_shutdown();
});

test("review_step refuses a second call on the same review while one runs, and review_start reuse waits for the running step", async () => {
  const { root } = repo();
  const { tools, handlers } = setup();
  const link = "https://github.com/swaglive/swag-server/pull/19233";
  await inCheckout(root, () => tools.review_start!("1", { link, background: false }));
  const events = writeEvents(root, "19233", ["begin", "start"]);
  writeFileSync(join(dirname(events), "owner"), String(process.pid));
  process.env.STUB_HANG_MS = "400";
  let running: Promise<{ content: { text: string }[] }>;
  try {
    running = inCheckout(root, () => tools.review_step!("2", { action: "start", step: "00", pr: "19233" }));
    await assert.rejects(
      inCheckout(root, () => tools.review_step!("3", { action: "note", step: "00", message: "x", pr: "19233" })),
      /đang có một review_step chạy trong phiên này.*đợi nó xong/,
    );
    await assert.rejects(
      inCheckout(root, () => tools.review_start!("4", { link, background: false })),
      /đang có một bước chạy trong phiên này.*đợi bước đó xong.*không mở runner thứ hai/,
    );
  } finally {
    delete process.env.STUB_HANG_MS;
  }
  assert.equal((await running).content[0].text, "ok start");
  handlers.session_shutdown();
});

test("two reviews on different PRs run their steps at the same time, the in-flight guard refuses per review not per session", async () => {
  const { root } = repo();
  const { tools, handlers } = setup();
  await inCheckout(root, () => tools.review_start!("1", { link: "https://github.com/swaglive/swag-server/pull/19233", background: false }));
  await inCheckout(root, () => tools.review_start!("2", { link: "https://github.com/swaglive/swag-server/pull/19234", background: false }));
  process.env.STUB_HANG_MS = "600";
  const a = inCheckout(root, () => tools.review_step!("3", { action: "start", step: "00", pr: "19233" }));
  process.env.STUB_HANG_MS = "100";
  try {
    const b = await inCheckout(root, () => tools.review_step!("4", { action: "start", step: "00", pr: "19234" }));
    assert.equal(b.content[0].text, "ok start");
    const outcome = await Promise.race([a.then(() => "finished"), new Promise<string>((resolve) => setTimeout(() => resolve("still running"), 50))]);
    assert.equal(outcome, "still running");
  } finally {
    delete process.env.STUB_HANG_MS;
    await a;
  }
  handlers.session_shutdown();
});

test("a concurrent step 05 done cannot steal the reuse snapshot: reuse waits for it, then keeps the old head", async () => {
  const { root } = repo();
  const { tools, handlers } = setup();
  const link = "https://github.com/swaglive/swag-server/pull/19233";
  await inCheckout(root, () => tools.review_start!("1", { link, background: false }));
  const events = writeEvents(root, "19233", ["begin", "start"]);
  const gates = dirname(events);
  writeFileSync(join(gates, "owner"), String(process.pid));
  const old = "a".repeat(40) + "\n";
  writeFileSync(join(gates, "head.sha"), old);
  process.env.STUB_HANG_MS = "400";
  let done: Promise<{ content: { text: string }[] }>;
  try {
    done = inCheckout(root, () => tools.review_step!("2", { action: "done", step: "05", pr: "19233" }));
    await assert.rejects(inCheckout(root, () => tools.review_start!("3", { link, background: false })), /đang có một bước chạy trong phiên này/);
  } finally {
    delete process.env.STUB_HANG_MS;
  }
  await done;
  const reused = await inCheckout(root, () => tools.review_start!("4", { link, background: false }));
  assert.match(reused.content[0].text, /tiếp tục.*review_step/i);
  assert.equal(readFileSync(join(gates, "reuse-head.sha"), "utf8"), old);
  handlers.session_shutdown();
});

test("reload restores foreground ownership but does not turn a background review into a foreground one", async () => {
  for (const background of [false, true]) {
    const { root, work } = repo();
    const before = setup();
    const link = "https://github.com/swaglive/swag-server/pull/19233";
    await inCheckout(root, () => before.tools.review_start!("1", { link, background }));
    const events = writeEvents(root, "19233", ["begin", "start"]);
    writeFileSync(join(dirname(events), "owner"), String(process.pid));
    before.handlers.session_shutdown({ reason: "reload" });
    const saved = before.entries[before.entries.length - 1].data as { reviews: Record<string, unknown>[] };
    saved.reviews[0].script = "/tmp/untrusted-script";
    saved.reviews[0].env = { RV: "/tmp/untrusted-root" };
    const after = setup(before.entries);
    after.handlers.session_start({ reason: "reload" }, { ...after.ctx(root), sessionManager: { getBranch: () => after.entries } });
    const start = () => inCheckout(root, () => after.tools.review_start!("1", { link, background: false }));
    if (background) await assert.rejects(start(), /runner/);
    else assert.match((await start()).content[0].text, /tiếp tục.*review_step/i);
    assert.equal(readWidget(join(work, "calls.txt"))?.length, 1);
    assert.equal((await after.tools.review_step!("2", { action: "start", step: "00", pr: "19233" })).content[0].text, "ok start");
    after.handlers.session_shutdown();
  }
});

test("reload restores nothing from a saved review whose root, pr or mode was altered", async () => {
  const link = "https://github.com/swaglive/swag-server/pull/19233";
  for (const tamper of [{ root: "/tmp/elsewhere" }, { pr: "../x" }, { background: "no" }]) {
    const { root } = repo();
    const before = setup();
    await inCheckout(root, () => before.tools.review_start!("1", { link, background: false }));
    const events = writeEvents(root, "19233", ["begin", "start"]);
    writeFileSync(join(dirname(events), "owner"), String(process.pid));
    before.handlers.session_shutdown({ reason: "reload" });
    Object.assign((before.entries[before.entries.length - 1].data as { reviews: object[] }).reviews[0], tamper);
    const after = setup(before.entries);
    after.handlers.session_start({ reason: "reload" }, { ...after.ctx(root), sessionManager: { getBranch: () => after.entries } });
    await assert.rejects(inCheckout(root, () => after.tools.review_step!("2", { action: "note", step: "00", message: "x" })), /Không có review đang chạy/, JSON.stringify(tamper));
    after.handlers.session_shutdown();
  }
});

test("review_start refuses a bad link, a checkout that is not the PR's repo and an eleventh open review, but not a rerun of an open one", async () => {
  const { root, work } = repo();
  const { tools, commands, ctx, handlers } = setup();
  const start = (n: number | string) => inCheckout(root, () => tools.review_start!("1", { link: `https://github.com/swaglive/swag-server/pull/${n}` }));
  await assert.rejects(inCheckout(root, () => tools.review_start!("1", { link: "19233" })), /Usage: \/review-pr/);
  for (const link of ["https://github.com/swaglive/swag-server/pull/9 --restart", "https://github.com/swaglive/swag-server/pull/9 --takeover --bg", "https://github.com/swaglive/swag-server/pull/9\n--restart"])
    await assert.rejects(inCheckout(root, () => tools.review_start!("1", { link })), /không kèm cờ nào/);
  assert.equal(existsSync(join(work, "calls.txt")), false);
  await assert.rejects(inCheckout(root, () => tools.review_start!("1", { link: "https://github.com/swaglive/other/pull/5" })), /không phải swaglive\/other/);
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) await start(n);
  await assert.rejects(start(11), /Đã có 10 review đang mở \(#1, #2, #3.*#10\).*tối đa 10 mỗi phiên Pi.*\/review-pr thì không bị giới hạn/);
  await start(2);
  await tools.review_step!("2", { action: "end", pr: "2" });
  await start(11);
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/5", ctx(root));
  handlers.session_shutdown();
});

test("review_step action=cancel needs a reason and finishes the review", async () => {
  const { root } = repo();
  const { tools, handlers, sent } = setup();
  await inCheckout(root, () => tools.review_start!("1", { link: "https://github.com/swaglive/swag-server/pull/19233", background: false }));
  await tools.review_step!("2", { action: "start", step: "03", pr: "19233" });
  await assert.rejects(tools.review_step!("3", { action: "cancel", pr: "19233", message: " " }), /cần message là lý do huỷ/);
  assert.equal((await tools.review_step!("4", { action: "cancel", pr: "19233", message: "chờ cập nhật" })).content[0].text, "ok cancel");
  handlers.agent_settled({ aborted: false } as never);
  assert.equal(sent.length, 0, "a cancelled review is not asked to continue");
  handlers.session_shutdown();
});

test("a foreground review that stops before step 05 without a blocker is reminded once per step", async () => {
  const { root } = repo();
  const { tools, handlers, sent } = setup();
  const settle = (aborted = false) => handlers.agent_settled({ aborted } as never);
  const start = (background: boolean) =>
    inCheckout(root, () => tools.review_start!("1", { link: "https://github.com/swaglive/swag-server/pull/19233", background }));
  const step = (action: string, num: string, message?: string) => tools.review_step!("2", { action, step: num, pr: "19233", message });
  try {
    await start(false);
    settle();
    assert.equal(sent.length, 0, "a run that touched no step is not a stopped review");
    await step("done", "01");
    settle();
    assert.equal(sent.length, 0, "a red gate may be a real blocker");
    process.env.STUB_03 = "manual";
    await step("done", "03");
    settle();
    assert.equal(sent.length, 0, "a manual verdict waits for a person");
    delete process.env.STUB_03;
    await step("note", "03", "đang làm");
    settle(true);
    assert.equal(sent.length, 0, "Escape means the user took over");
    await step("done", "03");
    await step("note", "03", "tạm dừng");
    settle();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /không phải OK post.*#19233 dừng ở bước 03/);
    await step("note", "03", "blocker: thiếu skill");
    settle();
    assert.equal(sent.length, 1, "one reminder per step");
    await step("start", "04");
    settle();
    assert.equal(sent.length, 2);
    await step("done", "05");
    settle();
    assert.equal(sent.length, 2, "after step 05 the reviewer reads the draft");
  } finally {
    delete process.env.STUB_03;
    handlers.session_shutdown();
  }
  const other = setup();
  await inCheckout(root, () => other.tools.review_start!("1", { link: "https://github.com/swaglive/swag-server/pull/19233", background: true }));
  await other.tools.review_step!("2", { action: "start", step: "03", pr: "19233" });
  other.handlers.agent_settled({ aborted: false } as never);
  assert.equal(other.sent.length, 0, "a background review belongs to its runner");
  other.handlers.session_shutdown();
});

test("review_step action=prepare takes no step and reports a red result as text", async () => {
  const { root } = repo();
  const { tools, handlers } = setup();
  await inCheckout(root, () => tools.review_start!("1", { link: "https://github.com/swaglive/swag-server/pull/19233", background: false }));
  const prepare = () => tools.review_step!("2", { action: "prepare", pr: "19233" });
  assert.equal((await prepare()).content[0].text, '==== prepare 19233');
  try {
    process.env.STUB_PREPARE = "10";
    assert.match((await prepare()).content[0].text, /^==== prepare 19233/, "a failed operation is a result, not a tool error");
    process.env.STUB_PREPARE = "5";
    await assert.rejects(prepare(), /^Error: HEAD_MOVED: #19233$/, "a moved head is an error");
  } finally {
    delete process.env.STUB_PREPARE;
  }
  handlers.session_shutdown();
});

test("review_board returns the board text for the checkout's repo and reviewer, and says why it cannot", async () => {
  const f = repo();
  writeFileSync(join(f.engine, "review_board.py"), BOARD_STUB);
  const { tools } = setup();
  const text = (await inCheckout(f.root, () => tools.review_board!("1", {}))).content[0].text;
  assert.match(text, /^BOARD --repo swaglive\/swag-server --reviewer Sotatek-TheoNguyen2 --no-color/);
  const bare = repo(null);
  writeFileSync(join(bare.engine, "review_board.py"), BOARD_STUB);
  await assert.rejects(inCheckout(bare.root, () => tools.review_board!("2", {})), /Không đọc được remote origin/);
});

function writeEvents(root: string, pr: string, states: string[], ageMs = 0): string {
  const dir = join(root, "reports", "reviews", "evidence", pr, "gates");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "events.jsonl");
  writeFileSync(file, states.map((state) => JSON.stringify({ ts: 1, step: "01", state, msg: "" })).join("\n") + "\n");
  const when = new Date(Date.now() - ageMs);
  utimesSync(file, when, when);
  return file;
}

test("activeFor reports seconds since the last event only while the review is open and the file was written within five minutes", () => {
  const { root } = repo();
  assert.equal(activeFor(root, "7"), undefined);
  writeEvents(root, "7", ["begin", "start"], 20_000);
  const seconds = activeFor(root, "7");
  assert.ok(seconds !== undefined && seconds >= 20 && seconds <= 25);
  writeEvents(root, "7", ["begin", "note"], IDLE_MS + 1000);
  assert.equal(activeFor(root, "7"), undefined);
  writeEvents(root, "7", ["begin", "done"], IDLE_MS + 1000);
  assert.equal(activeFor(root, "7"), undefined);
  writeEvents(root, "7", ["begin", "start"], IDLE_MS + 290_000);
  assert.ok(activeFor(root, "7") !== undefined, "a step in progress stays alive past five minutes");
  writeEvents(root, "7", ["begin", "start"], STEP_MS + 1000);
  assert.equal(activeFor(root, "7"), undefined);
  writeEvents(root, "7", ["begin", "start", "end"]);
  assert.equal(activeFor(root, "7"), undefined);
  const file = writeEvents(root, "7", ["begin"]);
  writeFileSync(file, '{"state":"star');
  assert.equal(activeFor(root, "7"), undefined);
});

test("/review-pr and review_start refuse a PR that another runner wrote to in the last five minutes, and --takeover or silence lets it through", async () => {
  const { root, work } = repo();
  const { commands, tools, ctx, notes, handlers } = setup();
  const link = "https://github.com/swaglive/swag-server/pull/19323";
  const begins = () => (existsSync(join(work, "calls.txt")) ? (readFileSync(join(work, "calls.txt"), "utf8").match(/^begin /gm) ?? []).length : 0);

  writeEvents(root, "19323", ["begin", "start"], 10_000);
  await commands["review-pr"](link, ctx(root));
  assert.match(notes.at(-1) ?? "", /PR #19323 có sự kiện cuối \d+ giây trước.*có thể một runner đang làm việc.*--takeover/);
  await assert.rejects(inCheckout(root, () => tools.review_start!("1", { link })), /sự kiện cuối.*tiếp tục bằng review_step.*runner khác.*tool không có cờ này/);
  assert.doesNotMatch(notes.at(-1) ?? "", /tool không có cờ này/);
  assert.equal(begins(), 0);

  await commands["review-pr"](`${link} --takeover`, ctx(root));
  assert.equal(begins(), 1);

  writeEvents(root, "19323", ["begin", "start"], 10 * 60_000);
  await commands["review-pr"](link, ctx(root));
  assert.match(notes.at(-1) ?? "", /có thể một runner đang làm việc/);
  assert.equal(begins(), 1);

  writeEvents(root, "19323", ["begin", "done"], IDLE_MS + 1000);
  await commands["review-pr"](link, ctx(root));
  assert.equal(begins(), 2);
  handlers.session_shutdown();
});

test("the review-runner agent lists review_step and the tools a draft needs, and ships with the package", () => {
  const dir = join(dirname(new URL(import.meta.url).pathname), "..", "..");
  const agent = readFileSync(join(dir, "agents", "review-runner.md"), "utf8");
  const tools = /^tools: (.*)$/m.exec(agent)?.[1].split(/,\s*/) ?? [];
  for (const tool of ["review_step", "bash", "edit", "write", "read"]) assert.ok(tools.includes(tool), tool);
  assert.match(agent, /^name: review-runner$/m);
  assert.ok((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { files: string[] }).files.includes("agents"));
});

test("review_step passes the call to the pipeline, returns a red gate as text, and throws when the script itself breaks", async () => {
  const { root, work } = repo();
  const { commands, tools, ctx, handlers } = setup();
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
  const step = tools.review_step!;
  const started = await step("1", { action: "start", step: "00", message: "fetch" });
  assert.equal(started.content[0].text, "ok start");
  const red = await step("2", { action: "done", step: "01" });
  assert.match(red.content[0].text, /VERDICT bước 01 comments: fail/);
  await assert.rejects(step("3", { action: "note", step: "02", message: "crash" }), /broken/);
  await step("4", { action: "end", message: "xong" });
  const calls = readWidget(join(work, "calls.txt")) ?? [];
  assert.deepEqual(calls, [
    `begin 19233 --owner ${process.pid}`,
    "start 19233 00 --msg fetch",
    "done 19233 01",
    "note 19233 02 --msg crash",
    "end 19233 --msg xong",
  ]);
  handlers.session_shutdown();
});

test("two reviews in one session keep their own widget line, and review_step goes to the PR it names", async () => {
  await perPr(async () => {
    const { root, work } = repo();
    const { commands, tools, ctx, widgets, statuses, handlers } = setup();
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/101", ctx(root));
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/202", ctx(root));
    assert.deepEqual(widgets.at(-1), ["Review #101: Đang ở bước 00 intake", "Review #202: Đang ở bước 00 intake"]);
    assert.equal(statuses.at(-1), "Review #101: Đang ở bước 00 intake | Review #202: Đang ở bước 00 intake");

    const step = tools.review_step!;
    await assert.rejects(step("1", { action: "start", step: "00" }), /2 review \(#101, #202\).*pr=/);
    await assert.rejects(step("2", { action: "start", step: "00", pr: "303" }), /PR #303 chưa chạy.*#101, #202/);
    await step("3", { action: "start", step: "01", pr: "202" });
    await step("4", { action: "note", step: "01", pr: "#101", message: "đọc" });

    writeFileSync(join(work, "widget-202.txt"), "Review #202: Đang ở bước 01 comments (3s)\n▶ 01 comments\n");
    await new Promise((resolve) => setTimeout(resolve, POLL_MS + 400));
    assert.deepEqual(widgets.at(-1), ["Review #101: Đang ở bước 00 intake", "Review #202: Đang ở bước 01 comments (3s)"]);

    const calls = readWidget(join(work, "calls.txt")) ?? [];
    assert.deepEqual(calls.slice(-2), ["start 202 01", "note 101 01 --msg đọc"]);
    handlers.session_shutdown();
  });
});

test("review_step without pr goes to the only review still open, and a finished one does not block it", async () => {
  await perPr(async () => {
    const { root, work } = repo();
    const { commands, tools, ctx, handlers } = setup();
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/101", ctx(root));
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/202", ctx(root));
    await tools.review_step!("1", { action: "end", pr: "101" });
    await tools.review_step!("2", { action: "note", step: "02", message: "map" });
    const calls = readWidget(join(work, "calls.txt")) ?? [];
    assert.deepEqual(calls.slice(-2), ["end 101", "note 202 02 --msg map"]);
    handlers.session_shutdown();
  });
});

test("running /review-pr again for a PR replaces its entry instead of adding a second one", async () => {
  await perPr(async () => {
    const { root } = repo();
    const { commands, tools, ctx, widgets, handlers } = setup();
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/101", ctx(root));
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/101", ctx(root));
    assert.equal(widgets.at(-1)?.length, 2);
    assert.equal((await tools.review_step!("1", { action: "note", step: "00", message: "x" })).content[0].text, "ok note");
    handlers.session_shutdown();
  });
});

test("parseBegin returns url and widget only when both are strings on the last line", () => {
  const good = JSON.stringify({ url: "http://127.0.0.1:8765", widget: "/w.txt" });
  assert.deepEqual(parseBegin(good), { url: "http://127.0.0.1:8765", widget: "/w.txt" });
  assert.deepEqual(parseBegin(`noise\n${good}`), { url: "http://127.0.0.1:8765", widget: "/w.txt" });
  for (const bad of ["", "null", "{}", "[]", "5", '"text"', "not json", '{"url":"u"}', '{"widget":"w"}', '{"url":null,"widget":"w"}', '{"url":1,"widget":"w"}', `${good}\nwarning`]) {
    assert.equal(parseBegin(bad), undefined, JSON.stringify(bad));
  }
});

for (const [name, output] of [["an empty object", "{}"], ["null", "null"], ["nothing", ""], ["text that is not JSON", "oops"]]) {
  test(`/review-pr reports an error and starts nothing when begin prints ${name}`, async () => {
    const { root, work } = repo();
    const { commands, notes, sent, widgets, ctx } = setup();
    process.env.STUB_BEGIN = output;
    try {
      await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
    } finally {
      delete process.env.STUB_BEGIN;
    }
    assert.equal(sent.length, 0);
    assert.equal(widgets.length, 0);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /Không đọc được đầu ra của begin/);
    assert.equal(notes[0].includes("undefined"), false);
    assert.equal(existsSync(join(work, "calls.txt")), true);
  });
}

test("/review-pr reports the failure when the Python binary does not exist", async () => {
  const { root } = repo();
  const { commands, notes, sent, ctx } = setup();
  process.env.SWAG_REVIEW_PYTHON = "python-does-not-exist";
  try {
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
  } finally {
    process.env.SWAG_REVIEW_PYTHON = "python3";
  }
  assert.equal(sent.length, 0);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Không bật được UI: .*python-does-not-exist: not found/);
});

test("/review-pr still starts when begin prints a warning on stderr after its JSON", async () => {
  const { root } = repo();
  const { commands, notes, sent, ctx, handlers } = setup();
  process.env.STUB_STDERR = "DeprecationWarning: something noisy";
  try {
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
  } finally {
    delete process.env.STUB_STDERR;
  }
  assert.equal(sent.length, 1);
  assert.match(notes.join("\n"), /UI ở http:\/\/127\.0\.0\.1:9/);
  handlers.session_shutdown();
});

test("review_step throws on a traceback (exit 1) and returns only a red gate (exit 10) as a result", async () => {
  const { root } = repo();
  const { commands, tools, ctx, handlers } = setup();
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
  const step = tools.review_step!;
  await assert.rejects(step("1", { action: "note", step: "02", message: "traceback" }), /Traceback/);
  const red = await step("2", { action: "done", step: "01" });
  assert.match(red.content[0].text, /VERDICT bước 01 comments: fail/);
  handlers.session_shutdown();
});

test("splitFlags takes --takeover and --restart out of the arguments and keeps the link", () => {
  const link = "https://github.com/swaglive/swag-server/pull/19233";
  assert.deepEqual(splitFlags(`${link} --takeover`), { rest: link, flags: ["--takeover"] });
  assert.deepEqual(splitFlags(`  ${link}   --restart  --takeover `), { rest: link, flags: ["--restart", "--takeover"] });
  assert.deepEqual(splitFlags(link), { rest: link, flags: [] });
  assert.deepEqual(splitFlags("--restart"), { rest: "", flags: ["--restart"] });
  assert.deepEqual(splitFlags(""), { rest: "", flags: [] });
});

test("parseBegin keeps the resume fields only when they have the right types", () => {
  const base = { url: "http://127.0.0.1:8765", widget: "/w.txt" };
  assert.deepEqual(parseBegin(JSON.stringify({ ...base, resumed: true, next: "03", done: ["00", "01"] })), { ...base, resumed: true, next: "03", done: ["00", "01"] });
  assert.deepEqual(parseBegin(JSON.stringify({ ...base, resumed: false, next: null, done: [] })), { ...base, resumed: false, next: null, done: [] });
  assert.deepEqual(parseBegin(JSON.stringify({ ...base, resumed: "yes", next: 3, done: "00" })), base);
});

test("kickoff for a resumed review names the next step and tells the agent to redo intake, a fresh one does not", () => {
  const fresh = kickoff("swaglive/swag-server", "Sotatek-TheoNguyen2", RULES, "19233", "http://127.0.0.1:8765");
  assert.doesNotMatch(fresh, /ĐANG DỞ/);
  const resumed = kickoff("swaglive/swag-server", "Sotatek-TheoNguyen2", RULES, "19233", "http://127.0.0.1:8765", { url: "u", widget: "w", resumed: true, next: "03", done: ["00", "01", "02"] });
  assert.match(resumed, /ĐANG DỞ/);
  assert.match(resumed, /bước đã xong: 00, 01, 02; bước kế: 03/);
  assert.match(resumed, /Chạy lại bước 00 trước/);
  assert.match(resumed, /events\.jsonl/);
  assert.match(kickoff("swaglive/swag-server", "Sotatek-TheoNguyen2", RULES, "19233", "u", { url: "u", widget: "w", resumed: true, next: null, done: [] }), /chưa có; bước kế: không còn/);
});

test("/review-pr passes the pi pid and the flags to begin, and says when it resumes", async () => {
  const { root, work } = repo();
  const { commands, notes, sent, ctx, handlers } = setup();
  process.env.STUB_BEGIN = JSON.stringify({ url: "http://127.0.0.1:9", widget: join(work, "widget.txt"), resumed: true, next: "03", done: ["00", "01", "02"] });
  try {
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233 --takeover", ctx(root));
  } finally {
    delete process.env.STUB_BEGIN;
  }
  assert.deepEqual(readWidget(join(work, "calls.txt")), [`begin 19233 --owner ${process.pid} --takeover`]);
  assert.match(notes.join("\n"), /tiếp tục review dang dở/);
  assert.match(sent[0], /ĐANG DỞ/);
  assert.match(sent[0], /bước kế: 03/);
  handlers.session_shutdown();
});

test("/review-pr shows why another pi owns the review and starts nothing", async () => {
  const { root } = repo();
  const { commands, notes, sent, widgets, ctx } = setup();
  process.env.STUB_REFUSE = "review #19233 đang chạy ở tiến trình pi 4242. Thêm --takeover nếu chắc.";
  try {
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
  } finally {
    delete process.env.STUB_REFUSE;
  }
  assert.equal(sent.length, 0);
  assert.equal(widgets.length, 0);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /Không bật được UI: review #19233 đang chạy ở tiến trình pi 4242.*--takeover/);
});

test("parseBegin keeps waiting only as a string or null", () => {
  const base = { url: "u", widget: "w" };
  assert.deepEqual(parseBegin(JSON.stringify({ ...base, waiting: "05" })), { ...base, waiting: "05" });
  assert.deepEqual(parseBegin(JSON.stringify({ ...base, waiting: null })), { ...base, waiting: null });
  assert.deepEqual(parseBegin(JSON.stringify({ ...base, waiting: 5 })), base);
});

test("kickoff tells the agent to wait for Theo when a step is waiting, and not otherwise", () => {
  const waiting = kickoff("swaglive/swag-server", "Sotatek-TheoNguyen2", RULES, "19233", "u", { url: "u", widget: "w", resumed: true, next: "05", done: ["00", "01", "02", "03", "04"], waiting: "05" });
  assert.match(waiting, /Bước 05 đang CHỜ người review \(Sotatek-TheoNguyen2\)/);
  assert.match(waiting, /Chưa làm bước nào sau nó/);
  const free = kickoff("swaglive/swag-server", "Sotatek-TheoNguyen2", RULES, "19233", "u", { url: "u", widget: "w", resumed: true, next: "02", done: ["00", "01"], waiting: null });
  assert.doesNotMatch(free, /CHỜ người review/);
  assert.doesNotMatch(kickoff("swaglive/swag-server", "Sotatek-TheoNguyen2", RULES, "19233", "u"), /CHỜ người review/);
});

test("withIdleWarning replaces the first line only for a running step that was silent long enough", () => {
  const running = ["Review #19233: Đang ở bước 03 verify (40s): chạy mutant", "✔ 00 intake", "▶ 03 verify"];
  assert.deepEqual(withIdleWarning(running, IDLE_MS - 1, "19233"), running);
  const warned = withIdleWarning(running, IDLE_MS, "19233");
  assert.match(warned[0], /^Review #19233: 5 phút không có ghi chú mới/);
  assert.deepEqual(warned.slice(1), running.slice(1));
  assert.match(withIdleWarning(running, 12 * 60_000, "19233")[0], /12 phút/);
  const waiting = ["Review #19233: Bước 05 draft xong: chờ bạn đọc bản nháp rồi nói OK post", "✔ 00 intake"];
  assert.deepEqual(withIdleWarning(waiting, 3_600_000, "19233"), waiting);
  const done = ["Review #19233: Xong: đã post"];
  assert.deepEqual(withIdleWarning(done, 3_600_000, "19233"), done);
  assert.deepEqual(withIdleWarning(running, 3_600_000, "999"), running);
  assert.deepEqual(withIdleWarning([], 3_600_000, "19233"), []);
});

test("/review-pr widget shows the silence warning when events.jsonl has not been touched for ten minutes", async () => {
  const { root, work } = repo();
  mkdirSync(work, { recursive: true });
  const events = join(work, "events.jsonl");
  writeFileSync(events, "");
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(events, old, old);
  const { commands, widgets, statuses, ctx, handlers } = setup();
  await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/19233", ctx(root));
  assert.match(widgets[0]?.[0] ?? "", /^Review #19233: 10 phút không có ghi chú mới/);
  assert.equal(widgets[0]?.[1], "▶ 00 intake");
  assert.match(statuses[0] ?? "", /10 phút/);
  handlers.session_shutdown();
});

test("kickoff names the given reviewer and carries no Theo, Han or SotaTek rule for another reviewer", () => {
  const resumed = { url: "u", widget: "w", resumed: true, next: "05", done: ["00", "01", "02", "03", "04"], waiting: "05" };
  const text = kickoff("acme/widgets", "acme-reviewer", RULES, "7", "u", resumed);
  assert.match(text, /Dừng sau bước 05 để acme-reviewer đọc/);
  assert.match(text, /CHỜ người review \(acme-reviewer\)/);
  assert.doesNotMatch(text, /Theo|Han\b|SotaTek|SWAG/);
});

test("assembleTools removes tools folders an older build left behind, and only the old ones", () => {
  const f = repo();
  assert.equal(assembleTools(f.root, []), undefined);
  const reviews = join(f.root, "reports", "reviews");
  const stale = join(reviews, ".tools-stale");
  const fresh = join(reviews, ".tools-fresh");
  mkdirSync(stale);
  mkdirSync(fresh);
  const old = new Date(Date.now() - STALE_TOOLS_MS - 60_000);
  utimesSync(stale, old, old);
  assert.equal(assembleTools(f.root, []), undefined);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(join(reviews, "tools", ".review-pipeline-managed")), true);
});

test("run_tests_rc.sh refuses an argument with spaces instead of letting sh split it into a pytest usage error", () => {
  const f = repo();
  const real = join(dirname(new URL(import.meta.url).pathname), "..", "..", "review-pipeline");
  process.env.REVIEW_PIPELINE_ENGINE = real;
  const env = { REPO: "o/r", RV: f.root, HANDBOOK: join(f.root, "AGENTS.local.md"), REVIEWER: "me", WT_PREFIX: "wt-" };
  assert.equal(assembleTools(f.root, [], env), undefined);
  const script = join(f.root, "reports", "reviews", "tools", "rv");
  const run = (...args: string[]) => spawnSync("sh", [script, "run_tests_rc", "1", ...args], { cwd: f.root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, REVIEW_PIPELINE_HOME: process.env.REVIEW_PIPELINE_HOME } });
  const refused = run("-k", "case1 or case2");
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /argument with spaces \(case1 or case2\)/);
  assert.doesNotMatch(run("-k", "case1").stderr, /argument with spaces/);
});

test("run_tests_rc.sh records a ledger entry when no pytest rc came back, and still exits 3", () => {
  const rv = mkdtempSync(join(tmpdir(), "rv-rc-"));
  const tools = join(rv, "reports", "reviews", "tools");
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(tools, "run_pr_tests.sh"), "#!/bin/sh\necho 'nothing useful came back'\nexit 0\n", { mode: 0o755 });
  symlinkSync(RV_LAUNCHER, join(tools, "rv"));
  writeFileSync(join(rv, "HANDBOOK.md"), "handbook\n");
  const argv = join(rv, "argv.txt");
  const stub = join(rv, "rv-stub");
  writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > ${argv}\n`, { mode: 0o755 });
  const result = spawnSync("sh", [join(tools, "rv"), "run_tests_rc", "20152", "tests/x.py"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, RV: rv, HANDBOOK: join(rv, "HANDBOOK.md"), RV_BIN: stub },
  });
  assert.equal(result.status, 3);
  assert.match(result.stdout, /pytest_rc=VOID/);
  const args = readFileSync(argv, "utf8").split("\n");
  assert.equal(args[0], "record");
  for (const [flag, value] of [["--exit", "3"], ["--pr", "20152"], ["--component", "tests"]]) assert.equal(args[args.indexOf(flag) + 1], value, flag);
  assert.match(args[args.indexOf("--message") + 1], /pytest_rc=VOID/);
});

test("run_pr_tests.sh records its ABORT when it does not know where to run the tests", () => {
  const f = repo();
  process.env.REVIEW_PIPELINE_ENGINE = join(dirname(new URL(import.meta.url).pathname), "..", "..", "review-pipeline");
  assert.equal(assembleTools(f.root, [], { RV: f.root }), undefined);
  const worktree = mkdtempSync(join(tmpdir(), "wt-"));
  const result = spawnSync("sh", [join(f.root, "reports", "reviews", "tools", "rv"), "run_pr_tests", worktree, "tests/x.py"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, REVIEW_PIPELINE_HOME: process.env.REVIEW_PIPELINE_HOME!, REPO: "swaglive/swag-server" },
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /K3S_SSH trống/);
  const [row, ...rest] = ledgerRows(process.env.REVIEW_PIPELINE_HOME!);
  assert.equal(rest.length, 0);
  assert.deepEqual([row.code, row.exit, row.component, row.repo], ["K3S_UNAVAILABLE", 2, "tests", "swag-server"]);
  assert.equal(row.pr, undefined);
});

// One incident is one ledger row: the layer that failed records it, the commands above it stay silent.

test("run_tests_rc.sh does not record a second row when run_pr_tests.sh already gave up and recorded it", () => {
  for (const status of [1, 2, 123, 124, 125]) {
    const rv = mkdtempSync(join(tmpdir(), "rv-once-"));
    const tools = join(rv, "reports", "reviews", "tools");
    mkdirSync(tools, { recursive: true });
    // 123-125 are recorded by every runner; on 1 and 2 only the marker says so.
    const marker = status < 123 ? 'echo "ledger: recorded"\n' : "";
    writeFileSync(join(tools, "run_pr_tests.sh"), `#!/bin/sh\n${marker}exit ${status}\n`, { mode: 0o755 });
    symlinkSync(RV_LAUNCHER, join(tools, "rv"));
    writeFileSync(join(rv, "HANDBOOK.md"), "handbook\n");
    const calls = join(rv, "calls.txt");
    writeFileSync(join(rv, "rv-stub"), `#!/bin/sh\necho "$@" >> ${calls}\n`, { mode: 0o755 });
    // `sleep` is stubbed away: status 125 is retried after 5 s.
    writeFileSync(join(rv, "sleep"), "#!/bin/sh\n", { mode: 0o755 });
    const result = spawnSync("sh", [join(tools, "rv"), "run_tests_rc", "7", "tests/x.py"], {
      encoding: "utf8",
      env: { PATH: `${rv}:${process.env.PATH}`, HOME: process.env.HOME, RV: rv, HANDBOOK: join(rv, "HANDBOOK.md"), RV_BIN: join(rv, "rv-stub") },
    });
    assert.equal(result.status, 3, `status ${status}`);
    assert.equal(existsSync(calls), false, `status ${status}`);
  }
});

test("run_pr_tests.sh reads the PR number from the head and the side worktree names, and from nothing else", () => {
  const rv = mkdtempSync(join(tmpdir(), "rv-prn-"));
  const tools = join(rv, "reports", "reviews", "tools");
  mkdirSync(tools, { recursive: true });
  symlinkSync(RV_LAUNCHER, join(tools, "rv"));
  writeFileSync(join(tools, "k3s.sh"), `#!/bin/sh\necho "R0::pytest_rc=$3"\n`, { mode: 0o755 });
  for (const [name, pr] of [["swag-pr-19372", "19372"], ["swag-pr-19372-main", "19372"], ["swag-pr-19372-trial2", "19372"], ["develop-2", "0"]]) {
    const wt = join(rv, ".worktrees", name);
    mkdirSync(wt, { recursive: true });
    const result = spawnSync("sh", [join(tools, "rv"), "run_pr_tests", `${wt}/`, "tests/x.py"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, K3S_SSH: "root@node", RV_BIN: "true" } });
    assert.equal(result.stdout.trim(), `R0::pytest_rc=${pr}`, `${name}: ${result.stderr}`);
  }
});

test("run_pr_tests.sh records a k3s failure once, with the checkout for the per-PR copy, and silences rv_k3s.sh", () => {
  const rv = mkdtempSync(join(tmpdir(), "rv-k3s-once-"));
  const tools = join(rv, "reports", "reviews", "tools");
  mkdirSync(tools, { recursive: true });
  symlinkSync(RV_LAUNCHER, join(tools, "rv"));
  writeFileSync(join(tools, "k3s.sh"), `#!/bin/sh\n"$RV_BIN" record --component k3s\nexit 124\n`, { mode: 0o755 });
  const calls = join(rv, "calls.txt");
  writeFileSync(join(rv, "rv-stub"), `#!/bin/sh\necho "$RV $@" >> ${calls}\n`, { mode: 0o755 });
  const result = spawnSync("sh", [join(tools, "rv"), "run_pr_tests", rv, "tests/x.py"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, K3S_SSH: "root@node", RV_BIN: join(rv, "rv-stub") },
  });
  assert.equal(result.status, 124, result.stderr);
  const rows = readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(rows.length, 1, rows.join(" | "));
  assert.match(rows[0], / record --component tests --exit 124 /);
  assert.equal(realpathSync(rows[0].split(" ")[0]), realpathSync(rv));
});

test("an empty REVIEW_PIPELINE_HOME counts as unset for the rules home, as in the shell scripts", () => {
  const f = repo();
  const agent = mkdtempSync(join(tmpdir(), "review-agent-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.REVIEW_PIPELINE_HOME = "";
  process.env.PI_CODING_AGENT_DIR = agent;
  try {
    assert.ok(projectRulesDir(f.root).startsWith(join(agent, "review-pipeline", "projects")), projectRulesDir(f.root));
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("assembleTools is not stopped by a .tools-* entry it cannot read", () => {
  const f = repo();
  assert.equal(assembleTools(f.root, []), undefined);
  const reviews = join(f.root, "reports", "reviews");
  symlinkSync(join(f.root, "gone"), join(reviews, ".tools-dangling"));
  assert.equal(assembleTools(f.root, []), undefined);
  assert.equal(existsSync(join(reviews, "tools", ".review-pipeline-managed")), true);
});

const BOARD_STUB = `import sys
import os, time
print("BOARD " + " ".join(sys.argv[1:]) + " COLUMNS=" + os.environ.get("COLUMNS", "-"))
if "BOARD_CWD" in os.environ:
    print("CWD " + os.path.realpath(os.getcwd()))
if "BOARD_HANG" in os.environ:
    time.sleep(30)
if "BOARD_FAIL" in os.environ:
    print("gh search: boom", file=sys.stderr)
    sys.exit(2)
`;

test("/review-board runs the board for the checkout's repo and reviewer with the policy's author pattern, even with a busy agent", async () => {
  const f = repo();
  writeFileSync(join(f.engine, "review_board.py"), BOARD_STUB);
  writeFileSync(join(projectRulesDir(f.root), "pipeline.json"), JSON.stringify({ authorPattern: "^Sotatek-" }));
  const { commands, notes, ctx } = setup();
  await commands["review-board"]("", ctx(f.root, false));
  assert.equal(notes.length, 1);
  assert.equal(notes[0], "BOARD --repo swaglive/swag-server --reviewer Sotatek-TheoNguyen2 --no-color --author-pattern ^Sotatek- COLUMNS=-");
  assert.equal(existsSync(join(f.root, "reports")), false);
});

test("/review-board works without project rules, and reports a failing board or a checkout it cannot identify", async () => {
  const bare = repo("https://github.com/swaglive/swag-server.git", { projectRules: false });
  writeFileSync(join(bare.engine, "review_board.py"), BOARD_STUB);
  const { commands, notes, ctx } = setup();
  await commands["review-board"]("", ctx(bare.root));
  assert.equal(notes[0], "BOARD --repo swaglive/swag-server --reviewer Sotatek-TheoNguyen2 --no-color COLUMNS=-");

  process.env.BOARD_FAIL = "1";
  await commands["review-board"]("", ctx(bare.root));
  delete process.env.BOARD_FAIL;
  assert.match(notes[1], /boom/);

  await commands["review-board"]("", ctx(mkdtempSync(join(tmpdir(), "elsewhere-"))));
  const noOrigin = repo(null);
  await commands["review-board"]("", ctx(noOrigin.root));
  const noReviewer = repo("https://github.com/swaglive/swag-server.git", { reviewer: null });
  await commands["review-board"]("", ctx(noReviewer.root));
  assert.match(notes[2], /review checkout/);
  assert.match(notes[3], /remote origin/);
  assert.match(notes[4], /identity\.guard\.user/);
});

test("/review-board passes the terminal width, and gives up on a board that hangs instead of waiting for the pipeline's 15 minutes", async () => {
  const f = repo();
  writeFileSync(join(f.engine, "review_board.py"), BOARD_STUB);
  const { commands, notes, ctx } = setup();
  const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  Object.defineProperty(process.stdout, "columns", { value: 91, configurable: true });
  try {
    await commands["review-board"]("", ctx(f.root));
  } finally {
    if (columns) Object.defineProperty(process.stdout, "columns", columns);
    else delete (process.stdout as { columns?: number }).columns;
  }
  assert.match(notes[0], /COLUMNS=91$/);

  process.env.BOARD_HANG = "1";
  process.env.REVIEW_BOARD_TIMEOUT_MS = "300";
  const started = Date.now();
  await commands["review-board"]("", ctx(f.root));
  delete process.env.BOARD_HANG;
  delete process.env.REVIEW_BOARD_TIMEOUT_MS;
  assert.ok(Date.now() - started < 5000);
  assert.match(notes[1], /Command failed/);
});

test("/review-board runs the board in the checkout root, so its ack file is found from a subdirectory too", async () => {
  const f = repo();
  writeFileSync(join(f.engine, "review_board.py"), BOARD_STUB);
  const sub = join(f.root, "reports", "reviews");
  mkdirSync(sub, { recursive: true });
  const { commands, notes, ctx } = setup();
  process.env.BOARD_CWD = "1";
  try {
    await commands["review-board"]("", ctx(sub));
  } finally {
    delete process.env.BOARD_CWD;
  }
  assert.ok(notes[0].endsWith(`CWD ${realpathSync(f.root)}`), notes[0]);
});

test("/review-board shows a counting status while it loads and clears it on success, failure and timeout", async () => {
  const f = repo();
  writeFileSync(join(f.engine, "review_board.py"), BOARD_STUB);
  const { commands, statuses, ctx } = setup();
  await commands["review-board"]("", ctx(f.root));
  assert.match(statuses[0] ?? "", /đang tải PR.*0s/);
  assert.equal(statuses.at(-1), undefined);

  process.env.BOARD_FAIL = "1";
  statuses.length = 0;
  await commands["review-board"]("", ctx(f.root));
  delete process.env.BOARD_FAIL;
  assert.equal(statuses.at(-1), undefined);

  process.env.BOARD_HANG = "1";
  process.env.REVIEW_BOARD_TIMEOUT_MS = "1500";
  statuses.length = 0;
  await commands["review-board"]("", ctx(f.root));
  delete process.env.BOARD_HANG;
  delete process.env.REVIEW_BOARD_TIMEOUT_MS;
  assert.ok(statuses.some((s) => /1s$/.test(s ?? "")), "the status ticks while waiting");
  assert.equal(statuses.at(-1), undefined);
});
