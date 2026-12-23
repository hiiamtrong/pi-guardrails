import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { Operation } from "../review-pipeline/src/prepare.ts";

const STEP = resolve("review-pipeline/src/pipeline_step.ts");

const script = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/bash\n${body}\n`);
  chmodSync(path, 0o755);
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rv-prepare-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rv = join(root, "rv");
  const wt = join(rv, ".worktrees", "x-pr-7");
  const tools = join(root, "tools");
  const bin = join(root, "bin");
  for (const dir of [rv, tools, bin]) mkdirSync(dir);
  symlinkSync(resolve("review-pipeline/rv"), join(tools, "rv"));
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  git(rv, "init", "-q");
  writeFileSync(join(rv, "a.py"), "x = 1\n");
  git(rv, "add", "a.py");
  git(rv, "commit", "-qm", "base");
  git(rv, "update-ref", "refs/remotes/origin/develop", "HEAD");
  git(rv, "worktree", "add", "-q", "--detach", wt);
  writeFileSync(join(wt, "a.py"), "x = 2\n");
  git(wt, "commit", "-qam", "change");
  const head = git(wt, "rev-parse", "HEAD");
  writeFileSync(join(root, "head"), head);
  writeFileSync(join(root, "handbook"), "");
  script(join(bin, "gh"), `case "$*" in
  "auth token"*) echo reviewer-token ;;
  *.head.sha) cat ${root}/head ;;
  *.body) echo "a description" ;;
  *) exit 1 ;;
esac`);
  script(join(tools, "gate_intake.sh"), 'echo "INTAKE: PASS WORK=${WORK:-none}"');
  script(join(tools, "comments_seen.sh"), "printf '11\\t01-01T00:00\\n'");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RV: rv, REPO: "o/r", REVIEWER: "me", HANDBOOK: join(root, "handbook"), WT_PREFIX: "x-pr-" };
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "CHECKS", "WT", "BASE_BRANCH", "TRIGGERS", "REVIEW_ENV", "K3S_SSH", "PREPARE_TIMEOUT"]) delete env[key];
  const dir = join(rv, "reports", "reviews", "evidence", "7", "prepare");
  const run = (extra: NodeJS.ProcessEnv = {}, pr = "7") => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", STEP, tools, "prepare", pr], { env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });
  const manifest = () => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const statuses = () => Object.fromEntries((manifest().operations as Operation[]).map((op) => [op.name, op.status]));
  return { root, rv, wt, tools, head, env, dir, run, manifest, statuses };
}

test("prepare writes a manifest with head, base, timing, logs and artifacts, and passes no step", (t) => {
  const f = fixture(t);
  const done = f.run({ WORK: join(f.root, "work") });
  assert.equal(done.status, 0, done.stdout + done.stderr);
  const manifest = f.manifest();
  assert.equal(manifest.inputs.runner, "local");
  assert.match(readFileSync((manifest.operations as Operation[])[1]!.log, "utf8"), /WORK=none/, "intake records no head");
  // the scans are the existing scanners' own output
  for (const [name, file, args] of [["scan_triggers", "triggers.tsv", [join(f.dir, "description.txt")]], ["scan_expected", "expected.tsv", []]] as const) {
    const direct = execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", resolve(`review-pipeline/src/scan/${name}.ts`), f.wt, manifest.base, manifest.head, ...args], { encoding: "utf8" });
    assert.equal(readFileSync(join(f.dir, file), "utf8"), direct, name);
  }
  assert.equal(manifest.status, "pass");
  assert.equal(manifest.head, f.head);
  assert.match(manifest.base, /^[0-9a-f]{40}$/);
  assert.equal(manifest.repo, "o/r");
  assert.ok(manifest.finishedAt);
  assert.deepEqual(Object.keys(f.statuses()), ["remote-head", "intake", "comments", "description", "changed", "scan_triggers", "scan_expected", "remote-head-after"]);
  for (const op of manifest.operations as Operation[]) {
    assert.equal(op.exit, 0, op.name);
    assert.ok(op.ms >= 0 && existsSync(op.log), op.name);
    for (const artifact of op.artifacts) assert.ok(existsSync(artifact), artifact);
  }
  assert.equal(readFileSync(join(f.dir, "changed.txt"), "utf8"), "a.py\n");
  assert.equal(readFileSync(join(f.dir, "comments.tsv"), "utf8"), "11\t01-01T00:00\n");
  assert.equal(existsSync(join(f.dir, "..", "gates")), false, "no head.sha and no step event");

  assert.equal(f.run({ K3S_SSH: "root@node" }).status, 0, "a second run replaces the first");
  assert.equal(f.manifest().inputs.runner, "k3s");
  const kept = readdirSync(join(f.dir, "..")).filter((name) => name.startsWith("prepare-"));
  assert.equal(kept.length, 1, "the earlier run's logs are kept");
  assert.equal(readFileSync(join(f.dir, "..", kept[0]!, "comments.tsv"), "utf8"), "11\t01-01T00:00\n");
});

test("prepare stops with HEAD_MOVED when GitHub has another head, before and after the checks", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, "head"), "0".repeat(40));
  const before = f.run();
  assert.equal(before.status, 5, before.stdout + before.stderr);
  assert.match(before.stderr, /^HEAD_MOVED: #7 /m);
  assert.equal(f.manifest().status, "head_moved");
  assert.equal(f.statuses()["remote-head"], "head_moved");
  assert.equal(f.statuses().intake, "skipped", "nothing runs on a stale head");

  writeFileSync(join(f.root, "head"), f.head);
  script(join(f.root, "bin", "gh"), `case "$*" in
  "auth token"*) echo reviewer-token ;;
  *.head.sha) if [ -f "${f.root}/first-head" ]; then echo ${"1".repeat(40)}; else touch "${f.root}/first-head"; cat "${f.root}/head"; fi ;;
  *.body) echo "a description" ;;
  *) exit 1 ;;
esac`);
  const after = f.run({ CHECKS: JSON.stringify([["move.sh"]]) });
  assert.equal(after.status, 5, after.stdout + after.stderr);
  assert.equal(f.statuses()["check-1"], "abort");
  assert.equal(f.statuses()["remote-head-after"], "head_moved");
});

test("configured checks are recorded as blocked and never run without isolation", (t) => {
  const f = fixture(t);
  const ran = join(f.root, "check-ran");
  const credential = join(f.root, "hosts.yml");
  writeFileSync(credential, "fixture-secret");
  script(join(f.tools, "run_tests_rc.sh"), `cat "${credential}" > "${ran}"`);
  const done = f.run({ CHECKS: JSON.stringify([["run_tests_rc.sh", "{pr}"], ["missing.sh"]]), GH_CONFIG_DIR: f.root });
  assert.equal(done.status, 10, done.stdout + done.stderr);
  const ops = (f.manifest().operations as Operation[]).filter((op) => op.name.startsWith("check-"));
  assert.deepEqual(ops.map((op) => op.status), ["abort", "abort"]);
  assert.deepEqual(ops.map((op) => op.exit), [null, null]);
  assert.deepEqual(ops[0]!.command.slice(1), ["7"]);
  assert.match(readFileSync(ops[0]!.log, "utf8"), /require an isolated runner/);
  assert.equal(existsSync(ran), false, "the check cannot read the fixture credential");
  assert.equal(f.manifest().status, "fail");
  assert.equal(f.statuses()["remote-head-after"], "pass");
});

test("a failed collection step stays explicit and does not stop the others", (t) => {
  const f = fixture(t);
  script(join(f.tools, "gate_intake.sh"), 'echo "INTAKE: ABORT no token"; exit 2');
  script(join(f.tools, "scan_triggers.sh"), "");
  writeFileSync(join(f.tools, "scan_triggers.py"), "");
  const done = f.run();
  assert.equal(done.status, 10, done.stdout + done.stderr);
  assert.equal(f.statuses().intake, "abort");
  assert.equal(f.statuses().scan_triggers, "abort", "a scanner that prints nothing did not run");
  assert.equal(f.statuses().scan_expected, "pass");
});

test("prepare refuses a PR that is not a number, a missing worktree and malformed CHECKS", (t) => {
  const f = fixture(t);
  assert.match(f.run({}, "../7").stderr, /PR phải là số/);
  assert.match(f.run({ WT: join(f.root, "gone") }).stderr, /ABORT: worktree .*chưa có/);
  for (const checks of ["{", '"x"', "[[]]", '[["../x"]]', '[["a", 1]]']) assert.match(f.run({ CHECKS: checks }).stderr, /CHECKS không đúng dạng/, checks);
  assert.match(f.run({ PREPARE_TIMEOUT: "soon" }).stderr, /PREPARE_TIMEOUT phải là số/);
  assert.equal(existsSync(f.dir), false);
});

test("prepare aborts when git cannot resolve the base or the reviewer token is unavailable", (t) => {
  const f = fixture(t);
  const gitFailure = f.run({ BASE_BRANCH: "missing" });
  assert.equal(gitFailure.status, 2);
  assert.match(gitFailure.stderr, /ABORT: git merge-base origin\/missing .*failed:/);
  assert.equal(existsSync(f.dir), false);

  script(join(f.root, "bin", "gh"), 'echo "authentication failed" >&2; exit 1');
  const tokenFailure = f.run();
  assert.equal(tokenFailure.status, 2);
  assert.match(tokenFailure.stderr, /ABORT: no token for me/);
  assert.equal(existsSync(f.dir), false);
});

test("prepare rejects zero and negative timeout values", (t) => {
  const f = fixture(t);
  for (const value of ["0", "-1"]) {
    const done = f.run({ PREPARE_TIMEOUT: value });
    assert.equal(done.status, 2, `PREPARE_TIMEOUT=${value}`);
    assert.match(done.stderr, /ABORT: PREPARE_TIMEOUT phải là số/);
  }
  assert.equal(existsSync(f.dir), false);
});

test("a second prepare of the same PR is refused, and a lock left by a dead run is taken over", (t) => {
  const f = fixture(t);
  const lock = `${f.dir}.lock`;
  assert.equal(f.run().status, 0);
  assert.equal(existsSync(lock), false, "a finished run releases its lock");
  for (const holder of [String(process.pid), ""]) {
    writeFileSync(lock, holder);
    const refused = f.run();
    assert.equal(refused.status, 3, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /đang chạy/);
    assert.deepEqual(readdirSync(join(f.dir, "..")).sort(), ["prepare", "prepare.lock"], "the running prepare's folder is not renamed");
  }
  const dead = String(spawnSync("true").pid);
  writeFileSync(lock, dead);
  const marker = `${lock}.takeover-${dead}`;
  mkdirSync(marker);
  const recovering = f.run();
  assert.equal(recovering.status, 3, recovering.stdout + recovering.stderr);
  assert.equal(readFileSync(lock, "utf8"), dead, "another takeover must not remove the stale lock");
  rmSync(marker, { recursive: true });
  const taken = f.run();
  assert.equal(taken.status, 0, taken.stdout + taken.stderr);
  assert.equal(existsSync(lock), false);
});

test("concurrent recoveries of a stale prepare lock have only one winner", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.dir, ".."), { recursive: true });
  writeFileSync(`${f.dir}.lock`, String(spawnSync("true").pid));
  const release = join(f.root, "release");
  script(join(f.tools, "gate_intake.sh"), `while [ ! -f "${release}" ]; do sleep 0.05; done; echo "INTAKE: PASS"`);
  let exited = 0;
  let fiveExited!: () => void;
  const five = new Promise<void>((done) => { fiveExited = done; });
  const children = Array.from({ length: 6 }, () => spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", STEP, f.tools, "prepare", "7"], { env: f.env, stdio: "ignore" }));
  const runs = children.map((child) => new Promise<number | null>((done, fail) => {
    child.on("error", fail);
    child.on("close", (code) => { if (++exited === 5) fiveExited(); done(code); });
  }));
  const timer = setTimeout(() => fiveExited(), 30_000);
  await five;
  clearTimeout(timer);
  const exitedBeforeRelease = exited;
  writeFileSync(release, "");
  if (exitedBeforeRelease < 5) for (const child of children) child.kill("SIGTERM");
  const results = await Promise.all(runs);
  assert.equal(exitedBeforeRelease, 5, "five contenders must finish while the winner holds the lock");
  assert.equal(results.filter((code) => code === 0).length, 1, String(results));
  assert.equal(results.filter((code) => code === 3).length, 5, String(results));
  assert.equal(f.manifest().status, "pass");
});

test("stopping prepare kills what the running check started and marks the manifest interrupted", async (t) => {
  const f = fixture(t);
  script(join(f.tools, "gate_intake.sh"), `sleep 30 & echo $! > ${f.root}/pid; wait`);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", STEP, f.tools, "prepare", "7"], { env: f.env, stdio: "ignore" });
  const exit = new Promise<number | null>((done) => child.on("close", done));
  const pidFile = join(f.root, "pid");
  for (let i = 0; i < 400 && !existsSync(pidFile); i++) await new Promise((done) => setTimeout(done, 50));
  const grandchild = Number(readFileSync(pidFile, "utf8"));
  child.kill("SIGTERM");
  assert.equal(await exit, 143);
  assert.equal(f.manifest().status, "interrupted");
  assert.deepEqual([f.statuses().intake, f.statuses().comments], ["interrupted", "skipped"]);
  assert.throws(() => process.kill(grandchild, 0), { code: "ESRCH" });
});
