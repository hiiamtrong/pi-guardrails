import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { assembleTools, projectRulesDir, repo, setup, perPr } from "./helpers.ts";

function testRunner() {
  const f = repo();
  process.env.REVIEW_PIPELINE_ENGINE = join(dirname(new URL(import.meta.url).pathname), "..", "..", "review-pipeline");
  assert.equal(assembleTools(f.root, [], { REPO: "o/r", RV: f.root, HANDBOOK: join(f.root, "AGENTS.local.md"), REVIEWER: "me", WT_PREFIX: "wt-" }), undefined);
  writeFileSync(join(f.root, "compose.yaml"), "services: {}\n");
  const bin = mkdtempSync(join(tmpdir(), "fake-docker-"));
  const log = join(bin, "log.txt");
  // `docker rm -f <name>` kills a hung fake run the way it would remove the real container; FAKE_HANG makes the run hang until then.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\nif [ "$1" = rm ]; then echo "rm $*" >> ${join(bin, "argv.txt")}; [ ! -f ${join(bin, "pid")} ] || kill $(cat ${join(bin, "pid")}) 2>/dev/null; exit 0; fi\ncase "$*" in *" ps --services"*) if [ -n "$FAKE_API_APPEARS" ] && [ -f ${join(bin, "ps-seen")} ]; then echo api; exit 0; fi; if [ -n "$FAKE_DEPS_ALREADY" ] || [ -f ${join(bin, "ps-seen")} ]; then echo postgres; else : > ${join(bin, "ps-seen")}; fi; exit 0 ;; *" rm -sf "*) echo "$*" >> ${join(bin, "deps-removed.txt")}; exit 0 ;; esac\ncase "$*" in *" up "*) echo "$*" >> ${join(bin, "ups.txt")}; exit 0 ;; *" config "*) [ -n "$FAKE_NO_CONFIG" ] || echo '{"name":"fakeproj"}'; exit 0 ;; esac\necho "start $$" >> ${log}\necho "argv $*" >> ${join(bin, "argv.txt")}\nif [ -n "$FAKE_HANG" ]; then echo $$ > ${join(bin, "pid")}; exec sleep 30; fi\nsleep 1\necho "end $$" >> ${log}\n[ -n "$FAKE_NO_RESULT" ] || echo "1 passed"\n`,
    { mode: 0o755 },
  );
  const wt = mkdtempSync(join(tmpdir(), "wt-"));
  const script = join(f.root, "reports", "reviews", "tools", "rv");
  const lock = join(f.root, "reports", "reviews", ".tests.lock");
  const run = (extraEnv: Record<string, string> = {}, cwd = f.root, path = script) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn("sh", [path, "run_pr_tests", wt, "tests/x.py"], { cwd, env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, REVIEW_PIPELINE_HOME: process.env.REVIEW_PIPELINE_HOME, REVIEW_ENV: "local", ...extraEnv } });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  return { run, log, lock, root: f.root, argv: join(bin, "argv.txt"), ups: join(bin, "ups.txt"), depsRemoved: join(bin, "deps-removed.txt") };
}

test("run_pr_tests.sh runs the tests under compose.review.yaml, which mounts the checkout read-only and gives /tmp to the run alone", async () => {
  const { run, root, argv } = testRunner();
  assert.equal((await run()).code, 0);
  const call = readFileSync(argv, "utf8");
  const override = join(root, "reports", "reviews", "tools", "compose.review.yaml");
  assert.match(call, new RegExp(`^argv compose -f ${root}/compose.yaml -f ${override} --project-directory ${root} run --rm -T `));
  const yaml = readFileSync(override, "utf8");
  assert.match(yaml, /volumes: !override\n\s+- \.:\/usr\/src\/app\/:ro\n\s+- \/usr\/src\/app\/\.venv\n/);
  assert.match(yaml, /tmpfs:\n\s+- \/tmp\n/);
  assert.doesNotMatch(yaml, /tmp:\/tmp|:\/usr\/src\/app\/\s*$/m);
});

test("run_pr_tests.sh starts the docker daemon the tests need and points them at its socket, mounted from the project's tmp volume", async () => {
  const { run, argv, ups } = testRunner();
  assert.equal((await run()).code, 0);
  // the service has `deploy.replicas: 0`, so only --scale brings it up
  assert.match(readFileSync(ups, "utf8"), / up -d --scale docker=1 docker\n/);
  const call = readFileSync(argv, "utf8");
  assert.match(call, / -v fakeproj_tmp:\/dind -e DOCKER_HOST=unix:\/\/\/dind\/docker\.sock /);
  assert.match(call, / -e TESTCONTAINERS_HOST_OVERRIDE=docker -e TESTCONTAINERS_RYUK_DISABLED=true /);
});

test("run_pr_tests.sh runs without the dind mount when compose cannot name the project", async () => {
  const { run, argv } = testRunner();
  assert.equal((await run({ FAKE_NO_CONFIG: "1" })).code, 0);
  assert.doesNotMatch(readFileSync(argv, "utf8"), /\/dind/);
});

test("run_pr_tests.sh exits 125 with NO TEST RESULT when pytest never printed a summary, instead of passing with empty output", async () => {
  const { run, lock } = testRunner();
  const result = await run({ FAKE_NO_RESULT: "1" });
  assert.equal(result.code, 125, result.stderr);
  assert.match(result.stderr, /NO TEST RESULT/);
  assert.equal(existsSync(lock), false);
});

test("run_pr_tests.sh refuses to fall back to the local compose stack when K3S_SSH is missing", async () => {
  const { run, log, root } = testRunner();
  const result = await run({ REVIEW_ENV: "" });
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /K3S_SSH trống nên không biết chạy test ở đâu/);
  assert.equal(existsSync(log), false);
  assert.equal(existsSync(join(root, "reports", "reviews", ".tests.lock")), false);
});

test("run_pr_tests.sh uses the k3s host that .pipeline-env provides instead of stopping at the guard", async () => {
  const { run, root } = testRunner();
  writeFileSync(join(root, "reports", "reviews", "tools", ".pipeline-env"), "export K3S_SSH=root@node\n");
  const sshDir = mkdtempSync(join(tmpdir(), "fake-ssh-"));
  writeFileSync(join(sshDir, "ssh"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  const result = await run({ REVIEW_ENV: "", PATH: `${sshDir}:${process.env.PATH}` });
  assert.notEqual(result.code, 2, result.stderr);
  assert.doesNotMatch(result.stderr, /K3S_SSH trống/);
});

test("run_pr_tests.sh removes the services a local run started, so nothing is left running", async () => {
  const { run, depsRemoved } = testRunner();
  assert.equal((await run()).code, 0);
  assert.match(readFileSync(depsRemoved, "utf8"), /rm -sf postgres$/m);
});

test("run_pr_tests.sh leaves services it found already running alone", async () => {
  const { run, depsRemoved } = testRunner();
  assert.equal((await run({ FAKE_DEPS_ALREADY: "1" })).code, 0);
  assert.equal(existsSync(depsRemoved), false);
});

test("run_pr_tests.sh does not remove the api service, its own container and that of any other compose run", async () => {
  const { run, depsRemoved } = testRunner();
  assert.equal((await run({ FAKE_API_APPEARS: "1" })).code, 0);
  assert.equal(existsSync(depsRemoved), false);
});

test("run_pr_tests.sh stops with a message when the lock path is taken by something that is not its link, instead of spinning forever", async () => {
  const { run, lock, log } = testRunner();
  writeFileSync(lock, "");
  const started = Date.now();
  const result = await run();
  assert.equal(result.code, 2);
  assert.match(result.stderr, /không tạo được khoá .*\.tests\.lock/);
  assert.ok(Date.now() - started < 15_000);
  assert.equal(existsSync(log), false);
});

test("run_pr_tests.sh refuses a checkout without compose.yaml before it touches the lock", async () => {
  const { run, root, lock, log } = testRunner();
  rmSync(join(root, "compose.yaml"));
  const result = await run();
  assert.equal(result.code, 2);
  assert.match(result.stderr, /no compose\.yaml in /);
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(log), false);
});

test("run_pr_tests.sh finds compose.review.yaml when called by a relative path from a subdirectory of the checkout", async () => {
  const { run, root, argv } = testRunner();
  assert.equal((await run({}, join(root, "reports", "reviews"), join("tools", "rv"))).code, 0);
  // pwd inside the script gives the physical path when the shell inherits a cwd, and /var/folders is a link on macOS; tools/ itself is a link, so only root is resolved
  assert.ok(readFileSync(argv, "utf8").includes(` -f ${join(realpathSync(root), "reports", "reviews", "tools", "compose.review.yaml")} `));
});

test("run_pr_tests.sh lets two PRs take turns on the shared test databases, and cleans its lock", async () => {
  const { run, log, lock } = testRunner();
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(a.code, 0);
  assert.equal(b.code, 0);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map((line) => line.split(" ")[0]), ["start", "end", "start", "end"]);
  assert.match([a.stderr, b.stderr].join(""), /đợi lượt chạy test/);
  assert.equal(existsSync(lock), false);
});

test("run_pr_tests.sh takes over a lock left by a dead process instead of waiting forever", async () => {
  const { run, lock, log } = testRunner();
  const dead = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(dead, lock);
  const result = await run();
  assert.equal(result.code, 0);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 2);
  assert.equal(existsSync(lock), false);
});

test("run_pr_tests.sh takes over a lock whose pid now belongs to an unrelated process", async () => {
  const { run, lock, log } = testRunner();
  const other = spawn("sleep", ["300"]);
  try {
    symlinkSync(String(other.pid), lock);
    const result = await run({ TESTS_LOCK_WAIT: "3" });
    assert.equal(result.code, 0);
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 2);
  } finally {
    other.kill();
  }
});

test("run_pr_tests.sh gives up with a clear message when a real test run holds the lock too long", async () => {
  const { run, lock, log } = testRunner();
  const holder = spawn("sh", ["-c", "sleep 30; true # run_pr_tests"]);
  try {
    symlinkSync(String(holder.pid), lock);
    const result = await run({ TESTS_LOCK_WAIT: "2" });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /đợi quá 2s, pid \d+ vẫn giữ/);
    assert.equal(existsSync(log), false);
    assert.equal(readlinkSync(lock), String(holder.pid));
  } finally {
    holder.kill();
  }
});

test("run_pr_tests.sh does not count the time spent waiting for the lock against the run", async () => {
  const { run, lock, log } = testRunner();
  const holder = spawn("sh", ["-c", "sleep 3; true # run_pr_tests"]);
  try {
    symlinkSync(String(holder.pid), lock);
    const result = await run({ TESTS_RUN_TIMEOUT: "2" });
    assert.equal(result.code, 0);
    assert.match(result.stderr, /đợi lượt chạy test/);
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 2);
  } finally {
    holder.kill();
  }
});

test("run_pr_tests.sh kills a run that hangs once it has the lock, removes its container and frees the lock", async () => {
  const { run, lock, argv } = testRunner();
  const started = Date.now();
  const result = await run({ TESTS_RUN_TIMEOUT: "2", FAKE_HANG: "1" });
  assert.equal(result.code, 124);
  assert.match(result.stderr, /test chạy quá 2s .*dừng container rvtest-\d+/);
  assert.ok(Date.now() - started < 15_000);
  assert.match(readFileSync(argv, "utf8"), /run --rm -T --name rvtest-\d+ /);
  assert.match(readFileSync(argv, "utf8"), /rm -f rvtest-\d+/);
  assert.equal(existsSync(lock), false);
});

test("/review-pr refuses a PR number that is open for another checkout in the same session, and allows it once that review ended", async () => {
  await perPr(async () => {
    const first = repo();
    const second = repo("https://github.com/swaglive/swag-openim.git");
    mkdirSync(join(projectRulesDir(first.root), "steps"), { recursive: true });
    const begins = () => (readFileSync(join(second.work, "calls.txt"), "utf8").match(/^begin /gm) ?? []).length;
    const { commands, tools, ctx, notes, handlers } = setup();
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/55", ctx(first.root));
    await commands["review-pr"]("https://github.com/swaglive/swag-openim/pull/55", ctx(second.root));
    assert.match(notes.at(-1) ?? "", /PR #55 đang mở ở .*review-pipeline-/);
    assert.equal(begins(), 1);
    await commands["review-pr"]("https://github.com/swaglive/swag-server/pull/55", ctx(first.root));
    assert.equal(begins(), 2);
    await tools.review_step!("1", { action: "end", pr: "55" });
    await commands["review-pr"]("https://github.com/swaglive/swag-openim/pull/55", ctx(second.root));
    assert.match(notes.at(-1) ?? "", /Review #55: UI ở/);
    handlers.session_shutdown();
  });
});

test("gate 00 checks the author only against the authorPattern the project set", () => {
  const f = repo();
  const real = join(dirname(new URL(import.meta.url).pathname), "..", "..", "review-pipeline");
  process.env.REVIEW_PIPELINE_ENGINE = real;
  const bin = mkdtempSync(join(tmpdir(), "fakegh-"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$*" in
  *"auth token"*) echo token ;;
  *"branches/"*) echo 0000000000000000000000000000000000000001 ;;
  *"issues/"*) echo "type/bug" ;;
  *"pulls/"*) echo "open false null $FAKE_AUTHOR 0000000000000000000000000000000000000002 \${FAKE_BASE:-develop}" ;;
esac
`, { mode: 0o755 });
  const gate = (author: string, pattern?: string, base?: { branch?: string; pr: string }) => {
    const env = { REPO: "o/r", RV: f.root, HANDBOOK: join(f.root, "AGENTS.local.md"), REVIEWER: "me", WT_PREFIX: "wt-", ...(pattern ? { AUTHOR_PATTERN: pattern } : {}), ...(base?.branch ? { BASE_BRANCH: base.branch } : {}) };
    assert.equal(assembleTools(f.root, [], env), undefined);
    return spawnSync("sh", [join(f.root, "reports", "reviews", "tools", "rv"), "gate_intake", "1"], {
      cwd: f.root, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, FAKE_AUTHOR: author, ...(base ? { FAKE_BASE: base.pr } : {}) },
    }).stdout;
  };
  assert.match(gate("acme-dev", "^acme-"), /INTAKE: PASS   author=acme-dev/);
  assert.match(gate("outsider", "^acme-"), /INTAKE: FAIL   author=outsider/);
  const unchecked = gate("outsider");
  assert.match(unchecked, /INTAKE: INFO   author=outsider \(pipeline.json không có authorPattern/);
  assert.doesNotMatch(unchecked, /FAIL   author/);
  // the base branch is develop unless the project says otherwise
  assert.match(gate("acme-dev", "^acme-", { pr: "develop" }), /INTAKE: PASS   base=develop/);
  assert.match(gate("acme-dev", "^acme-", { pr: "main" }), /INTAKE: FAIL   base=main/);
  assert.match(gate("acme-dev", "^acme-", { branch: "main", pr: "main" }), /INTAKE: PASS   base=main/);
  assert.match(gate("acme-dev", "^acme-", { branch: "main", pr: "develop" }), /INTAKE: FAIL   base=develop/);
});
