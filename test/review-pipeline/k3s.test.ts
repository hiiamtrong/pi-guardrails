import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { schemaHash } from "../../review-pipeline/src/runner/rv_k3s.ts";
import { assembleTools, repo, ledgerRows } from "./helpers.ts";

// The k3s driver against a fake ssh that plays the node: it answers kubectl calls from a list of pod states and records every call.
const FAKE_NODE = `#!/bin/sh
for a; do cmd="$a"; done
[ "$cmd" = exit ] && exit 0
echo "$cmd" >> "$NODE_DIR/calls.txt"
case "$cmd" in
  *range*) echo "mongo" ;;
  *"-keep -o jsonpath"*creationTimestamp*) cat "$NODE_DIR/keep" 2>/dev/null ;;
  *"get pod"*)
    n=$(( $(cat "$NODE_DIR/n" 2>/dev/null || echo 0) + 1 )); echo $n > "$NODE_DIR/n"
    line=$(sed -n "\${n}p" "$NODE_DIR/states"); [ -n "$line" ] || line=$(tail -1 "$NODE_DIR/states"); echo "$line" ;;
  *"create -f -"*) cat > "$NODE_DIR/pod.yaml"; [ -z "$FAKE_STOP_ON_CREATE" ] || kill -TERM $PPID ;;
  *"tar -x"*) cat > "$NODE_DIR/shipped.tar"
    [ -z "$FAKE_COPY_HANG" ] || exec sleep 30
    # ssh here is a child of the copy pipeline's sh, whose parent is the driver
    [ -z "$FAKE_STOP_ON_COPY" ] || { echo $$ > "$NODE_DIR/copy.pid"; kill -TERM $(ps -o ppid= -p $PPID); exec sleep 30; } ;;
  *"bash -s"*) cat > "$NODE_DIR/sweep.sh" ;;
  *"logs"*) echo "mongod: illegal instruction" ;;
  *"sh -s"*)
    script=$(cat)
    case "$script" in
      "# Runs in the runner container"*) [ -z "$FAKE_SETUP_FAIL" ] || { echo "alembic: boom"; exit 1; }; [ -z "$FAKE_SETUP_HANG" ] || sleep 30 ;;
      *) printf '%s\\n' "$script" > "$NODE_DIR/run.sh"; [ -z "$FAKE_HANG" ] || exec sleep 30; sleep "\${FAKE_RUN_SECONDS:-0}"; echo "5 passed"; exit "\${FAKE_RUN_RC:-0}" ;;
    esac ;;
esac
exit 0
`;

function k3sNode(states: string[], name = "wt", profile = "swag-server") {
  const dir = mkdtempSync(join(tmpdir(), "fake-node-"));
  writeFileSync(join(dir, "ssh"), FAKE_NODE, { mode: 0o755 });
  writeFileSync(join(dir, "states"), states.join("\n") + "\n");
  const wt = join(mkdtempSync(join(tmpdir(), "wts-")), name);
  mkdirSync(wt);
  writeFileSync(join(wt, "marker.txt"), "pr head");
  const engine = join(dirname(new URL(import.meta.url).pathname), "..", "..", "review-pipeline");
  const run = (extraEnv: Record<string, string> = {}, pr = "19372", command = "echo hi") =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn("sh", [join(engine, "rv"), "k3s", "run", profile, pr, wt, command], {
        env: { PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME, TMPDIR: dir, RV_LOCK_DIR: dir, NODE_DIR: dir, K3S_SSH: "root@node", REPO: "o/swag-server", RV_POLL: "1", REVIEW_PIPELINE_HOME: dir, ...extraEnv },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  const calls = () => (existsSync(join(dir, "calls.txt")) ? readFileSync(join(dir, "calls.txt"), "utf8") : "");
  // what the node answers about the PR's kept pod: phase, creation time, schema label (empty file: no such pod)
  const keep = (phase: string, ageMs: number, schema: string, going = false) =>
    writeFileSync(join(dir, "keep"), `${phase} ${phase === "Running" ? "True" : "False"} ${new Date(Date.now() - ageMs).toISOString().replace(/\.\d+Z$/, "Z")} ${schema}${going ? " 2026-01-01T00:00:00Z" : ""}\n`);
  return { dir, run, calls, engine, wt, keep };
}

// sha256 of nothing: the test worktree has no alembic/versions, so that is the schema hash of every tree here
const NO_SCHEMA = "e3b0c44298fc";

// the kept pod and its lock carry this machine's short host name, as rv_k3s.sh computes it
const NODE = execFileSync("hostname", ["-s"], { encoding: "utf8" }).trim().toLowerCase().replace(/[^a-z0-9]/g, "-");

const HOST = NODE.length > 8 ? `${NODE.slice(0, 3)}-${createHash("sha256").update(NODE).digest("hex").slice(0, 4)}` : NODE;

const KEEP = `rv-swag-server-19372-${HOST}-keep`;

const LOCK = `rv-k3s-keep-swag-server-19372-${HOST}`;

// the lock is a symlink to a pid, so existsSync (which follows it) says false either way
const linkExists = (path: string) => { try { lstatSync(path); return true; } catch { return false; } };

const READY = "Running True W: T:";

const PENDING = "Pending False W:ContainerCreating T:";

// Records every async spawn of the driver: a child that is spawned and killed at once leaves no other trace.
const SPAWN_SPY = `const cp = require("node:child_process");
const real = cp.spawn;
cp.spawn = (...args) => { require("node:fs").appendFileSync(process.env.SPAWN_LOG, JSON.stringify(args.slice(0, 2)) + "\\n"); return real(...args); };
// A slow machine: a 0 ms timer has expired before the loop reaches the poll phase that delivers the signal.
const timers = require("node:timers/promises");
const wait = timers.setTimeout;
timers.setTimeout = (ms, ...rest) => { const due = wait(ms, ...rest); if (!ms) for (const end = Date.now() + 5; Date.now() < end; ); return due; };
require("node:module").syncBuiltinESMExports();
`;

test("rv_k3s.sh does not ship the tree when a stop arrived while the pod was being created", async () => {
  const node = k3sNode([READY]);
  const spy = join(node.dir, "spy.cjs");
  const log = join(node.dir, "spawned.txt");
  writeFileSync(spy, SPAWN_SPY);
  const result = await node.run({ FAKE_STOP_ON_CREATE: "1", NODE_OPTIONS: `--require ${spy}`, SPAWN_LOG: log });
  assert.equal(result.code, 125, result.stderr);
  assert.equal(existsSync(log), false, "nothing is started after the stop");
  assert.match(node.calls(), new RegExp(`delete pod ${KEEP}`));
});

test("rv_k3s.sh stops the whole copy pipeline when it is told to stop mid copy", async () => {
  const node = k3sNode([READY]);
  const started = Date.now();
  const result = await node.run({ FAKE_STOP_ON_COPY: "1" });
  assert.equal(result.code, 125, result.stderr);
  // an orphan would hold the driver's stdout, and so this promise, for the 30 s it sleeps
  assert.ok(Date.now() - started < 20_000, "the caller is not left waiting on the copy");
  const pid = Number(readFileSync(join(node.dir, "copy.pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), "no orphan keeps copying into the deleted pod");
});

test("rv_k3s.sh aborts on a time limit that is not a number", async () => {
  const node = k3sNode([READY]);
  const result = await node.run({ RV_RUN_TIMEOUT: "abc" });
  assert.equal(result.code, 125);
  assert.match(result.stderr, /RV_RUN_TIMEOUT phải là số/);
  assert.equal(node.calls(), "");
});

test("the schema hash does not follow a link the PR commits", () => {
  const wt = mkdtempSync(join(tmpdir(), "schema-"));
  mkdirSync(join(wt, "tests"));
  writeFileSync(join(wt, "real.py"), "x\n");
  symlinkSync("../real.py", join(wt, "tests", "services.py"));
  symlinkSync("/", join(wt, "alembic"));
  assert.equal(schemaHash(wt, ["tests/services.py", "alembic"]), NO_SCHEMA);
});

test("rv_k3s.sh builds the PR's kept pod on the first run, wipes the image's tree before the worktree lands, sets up, runs, and leaves the pod for the next run", async () => {
  const node = k3sNode([PENDING, READY]);
  const result = await node.run({}, "19372", "python -m pytest tests/x.py");
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /5 passed/);
  const yaml = readFileSync(join(node.dir, "pod.yaml"), "utf8");
  assert.match(yaml, new RegExp(`name: ${KEEP}\\n`));
  assert.match(yaml, /rv\/pr: "19372"/);
  assert.match(yaml, new RegExp(`rv/schema: "${NO_SCHEMA}"`));
  assert.match(yaml, /activeDeadlineSeconds: 5400/);
  assert.doesNotMatch(yaml, /__[A-Z_]+__/);
  assert.match(yaml, /automountServiceAccountToken: false/);
  assert.match(readFileSync(join(node.dir, "run.sh"), "utf8"), /^\[ ! -f \/tmp\/rv\.env \] \|\| \. \/tmp\/rv\.env\ncd \/usr\/src\/app\nexec 2>&1\npython -m pytest tests\/x\.py\n$/);
  const calls = node.calls();
  assert.match(calls, /ctr images ls -q \| grep -qx docker\.io\/library\/rv-swag-server:dev \|\| \{ docker image inspect rv-swag-server:dev/);
  assert.ok(calls.indexOf("ctr images ls") < calls.indexOf("create -f -"), "the image is back in k3s before the pod needs it");
  assert.match(calls, /kubectl -n review-env create -f -/);
  // the image holds the tree it was built from: a module the PR deleted must not survive into the run
  assert.match(calls, new RegExp(`exec -i ${KEEP} -c runner -- sh -c 'cd /usr/src/app && find \\. -mindepth 1 -maxdepth 1 ! -name \\.venv -exec rm -rf \\{\\} \\+ && tar -xz -o -C /usr/src/app'`));
  assert.doesNotMatch(calls, /delete pod/);
  assert.ok(calls.indexOf("tar -x") < calls.indexOf("-- sh -s"), "the code goes up before anything runs");
  assert.match(execFileSync("tar", ["-tf", join(node.dir, "shipped.tar")], { encoding: "utf8" }), /marker\.txt/);
  assert.equal(linkExists(join(node.dir, LOCK)), false, "the per-PR lock is released");
});

test("rv_k3s.sh reuses the kept pod of the PR: no new pod, no setup, the tree shipped again and compiled before the command", async () => {
  const node = k3sNode([READY]);
  node.keep("Running", 60_000, NO_SCHEMA);
  const result = await node.run({ FAKE_SETUP_FAIL: "1" }, "19372", "python -m pytest tests/x.py");
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, new RegExp(`${KEEP} \\(dùng lại\\)`));
  assert.match(result.stdout, /5 passed/);
  const calls = node.calls();
  assert.doesNotMatch(calls, /create -f -|delete pod|bash -s|ctr images/);
  assert.equal((calls.match(/get pod/g) ?? []).length, 1, "one probe, no queue polling");
  assert.match(calls, /find \. -mindepth 1 -maxdepth 1 ! -name \.venv -exec rm -rf \{\} \+ && tar -xz -o -C \/usr\/src\/app/);
  assert.match(readFileSync(join(node.dir, "run.sh"), "utf8"), /cd \/usr\/src\/app\nexec 2>&1\npython -m compileall -q -j 0 -o 0 swag libs tests >\/dev\/null 2>&1 \|\| true\n/);
  // stores given by URL start every run empty, as the containers the tests would start themselves do
  assert.match(readFileSync(join(node.dir, "run.sh"), "utf8"), /\[ -z "\$\{TEST_MONGO_URL:-\}" \] \|\| python - <<'RESET' \|\| \{.*exit 125; \}\n[\s\S]*flushall[\s\S]*\nRESET\npython -m pytest tests\/x\.py\n$/);
});

test("resetting a reused pod empties the template, worker databases, Redis and Mongo before each run", () => {
  const conf = readFileSync(join(process.cwd(), "review-pipeline/k3s/profiles/swag-server.conf"), "utf8");
  const reset = conf.match(/python - <<'RESET'.*\n([\s\S]*?)\nRESET/)?.[1];
  assert.ok(reset);
  const check = `
import re, sys, types
state = {'swag_test': {}, 'swag_tpl_test': {'old': 1}, 'swag_gw0_test': {'old': 1}, 'redis': {'old': 1}, 'mongo': {'old': 1}}
class DB:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def execute(self, sql):
        if sql.startswith('SELECT'): return self
        if sql.startswith('DROP DATABASE'):
            name = re.search(r'(swag_(?:gw[0-9]+|tpl)_test)', sql).group(1)
            state.pop(name, None)
        elif sql == 'CREATE DATABASE swag_tpl_test': state['swag_tpl_test'] = {}
        else: raise AssertionError(sql)
        return self
    def fetchall(self): return [(name,) for name in state if re.fullmatch(r'swag_gw[0-9]+_test', name)]
psycopg = types.ModuleType('psycopg')
psycopg.connect = lambda *a, **kw: DB()
redis = types.ModuleType('redis')
redis.Redis = lambda *a, **kw: types.SimpleNamespace(flushall=lambda: state['redis'].clear())
pymongo = types.ModuleType('pymongo')
pymongo.errors = types.ModuleType('pymongo.errors')
pymongo.errors.ConnectionFailure = type('ConnectionFailure', (Exception,), {})
def command(name, **kw):
    if name == 'shutdown': state['mongo'].clear()
    return {'setName': 'swag-test'} if state['mongo'] else {}
pymongo.MongoClient = lambda *a, **kw: types.SimpleNamespace(admin=types.SimpleNamespace(command=command))
sys.modules.update({'psycopg': psycopg, 'redis': redis, 'pymongo': pymongo, 'pymongo.errors': pymongo.errors})
for _ in range(2):
    exec(sys.argv[1], {})
    assert state == {'swag_test': {}, 'swag_tpl_test': {}, 'redis': {}, 'mongo': {}}, state
    state.update({'swag_tpl_test': {'new': 1}, 'swag_gw1_test': {'new': 1}, 'redis': {'new': 1}, 'mongo': {'new': 1}})
`;
  execFileSync("python3", ["-c", check, reset], { stdio: "pipe" });
});

test("rv_k3s.sh labels the pod of a profile without schema folders with a value Kubernetes accepts", async () => {
  const node = k3sNode([READY], "wt", "openim");
  assert.equal((await node.run()).code, 0);
  assert.match(readFileSync(join(node.dir, "pod.yaml"), "utf8"), /rv\/schema: "none"/);
});

test("rv_k3s.sh separates pytest-only stores from the initialized environment for direct commands", async () => {
  const direct = k3sNode([READY]);
  assert.equal((await direct.run()).code, 0);
  assert.match(direct.calls(), /sh -s -- 0/);
  const pytest = k3sNode([READY]);
  assert.equal((await pytest.run({ RV_PYTEST_STORES: "1" })).code, 0);
  assert.match(pytest.calls(), /sh -s -- 1/);
  const label = (node: ReturnType<typeof k3sNode>) => readFileSync(join(node.dir, "pod.yaml"), "utf8").match(/rv\/schema: "([^"]+)"/)?.[1];
  assert.notEqual(label(direct), label(pytest), "one mode cannot reuse the other mode's pod");
  const setup = readFileSync(join(direct.engine, "k3s/profiles/swag-server.setup.sh"), "utf8");
  assert.match(setup, /\[ "\$\{1:-0\}" = 1 \] && grep -qs TEST_MONGO_URL/);
  assert.match(setup, /export MONGO_URL=/);
  assert.match(setup, /export POSTGRES_URL=/);
});

test("rv_k3s.sh replaces a kept pod that has other migration files, or too little time left before the node's deadline", async () => {
  for (const [why, phase, age, schema] of [["schema", "Running", 60_000, "deadbeef0000"], ["age", "Running", 4000_000, NO_SCHEMA], ["phase", "Failed", 60_000, NO_SCHEMA]] as const) {
    const node = k3sNode([READY]);
    node.keep(phase, age, schema);
    const result = await node.run();
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, new RegExp(`pod ${KEEP} cũ .* xoá để dựng lại`), why);
    const calls = node.calls();
    assert.ok(calls.indexOf(`delete pod ${KEEP} --wait=true`) < calls.indexOf("create -f -"), `${why}: the old pod goes before the new one is created`);
  }
});

test("rv_k3s.sh gives a throwaway pod on RV_FRESH_POD=1 and to a second run of the same PR at the same time, and takes over a lock whose owner died", async () => {
  const fresh = k3sNode([READY]);
  fresh.keep("Running", 60_000, NO_SCHEMA);
  await fresh.run({ RV_FRESH_POD: "1" });
  assert.match(readFileSync(join(fresh.dir, "pod.yaml"), "utf8"), /name: rv-swag-server-19372-[a-z0-9]{6}\n/);
  assert.match(fresh.calls(), /delete pod rv-swag-server-19372-[a-z0-9]{6} --wait=false/);
  assert.doesNotMatch(fresh.calls(), /-keep/);

  const busy = k3sNode([READY]);
  symlinkSync(`${process.pid}`, join(busy.dir, LOCK));
  await busy.run();
  assert.match(readFileSync(join(busy.dir, "pod.yaml"), "utf8"), /name: rv-swag-server-19372-[a-z0-9]{6}\n/);
  assert.equal(linkExists(join(busy.dir, LOCK)), true, "another run's lock is left alone");

  const stale = k3sNode([READY]);
  symlinkSync("999999", join(stale.dir, LOCK));
  await stale.run();
  assert.match(readFileSync(join(stale.dir, "pod.yaml"), "utf8"), new RegExp(`name: ${KEEP}\\n`));
});

test("rv_k3s.sh keeps a pod of its own for each side worktree of a PR, apart from the head's", async () => {
  const pods = new Set<string>();
  for (const name of ["swag-pr-19372", "swag-pr-19372-main", "swag-pr-19372-abcdefghijkl-main", "swag-pr-19372-abcdefghijkl-trial"]) {
    const node = k3sNode([READY], name);
    const result = await node.run();
    assert.equal(result.code, 0, result.stderr);
    const hash = createHash("sha256").update(`${realpathSync(node.wt)}\n`).digest("hex").slice(0, 8);
    const side = name.slice("swag-pr-19372".length + 1).slice(0, 12);
    const pod = side ? `rv-swag-server-19372-${HOST}-${side}-${hash}-keep` : KEEP;
    assert.match(readFileSync(join(node.dir, "pod.yaml"), "utf8"), new RegExp(`name: ${pod}\\n`), name);
    assert.equal(pods.has(pod), false, "each worktree has its own pod");
    pods.add(pod);
  }
});

test("the swag-server pod offers stores a test run can take by URL, so no run pulls database images of its own", async () => {
  const node = k3sNode([READY]);
  assert.equal((await node.run()).code, 0);
  const yaml = readFileSync(join(node.dir, "pod.yaml"), "utf8");
  assert.match(yaml, /"max_connections=500"/);
  assert.match(yaml, /--databases 1040 /);
  assert.match(yaml, /--setParameter enableTestCommands=1/);
  // mongod comes back empty after the reset shuts it down, and a crash still ends the container
  assert.match(yaml, /rm -rf \/data\/db\/\*\n\s+mongod [^&]* &\n\s+wait \$! \|\| exit\n/);
  // another tests/services.py may want other stores: it takes a pod of its own
  mkdirSync(join(node.wt, "tests"));
  writeFileSync(join(node.wt, "tests", "services.py"), "PROVIDED_STORES = {'mongo': 'TEST_MONGO_URL'}");
  node.keep("Running", 60_000, NO_SCHEMA);
  assert.match((await node.run()).stderr, new RegExp(`pod ${KEEP} cũ .* xoá để dựng lại`));
});

test("rv_k3s.sh does not reuse a kept pod that is being deleted, even while it still reports Running and Ready", async () => {
  const node = k3sNode([READY]);
  node.keep("Running", 60_000, NO_SCHEMA, true);
  const result = await node.run();
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /đang xoá.*xoá để dựng lại/);
  assert.ok(node.calls().indexOf(`delete pod ${KEEP} --wait=true`) < node.calls().indexOf("create -f -"), "the dying pod is waited out before a new one");
});

test("rv_k3s.sh deletes a kept pod whose setup or run broke, so the next run builds a sound one", async () => {
  const node = k3sNode([READY]);
  const failed = await node.run({ FAKE_SETUP_FAIL: "1" });
  assert.equal(failed.code, 125);
  assert.match(node.calls(), new RegExp(`delete pod ${KEEP} --wait=false`));
  const hung = k3sNode([READY]);
  hung.keep("Running", 60_000, NO_SCHEMA);
  const result = await hung.run({ RV_RUN_TIMEOUT: "2", FAKE_HANG: "1" });
  assert.equal(result.code, 124);
  assert.match(hung.calls(), new RegExp(`delete pod ${KEEP} --wait=false`));
});

test("rv_k3s.sh does not count the time in the queue against the run", async () => {
  const node = k3sNode([PENDING, PENDING, PENDING, PENDING, PENDING, READY]);
  const result = await node.run({ RV_RUN_TIMEOUT: "3", FAKE_RUN_SECONDS: "1" });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /pod sẵn sàng sau [4-9]s/);
  assert.match(result.stdout, /5 passed/);
});

test("rv_k3s.sh stops a run that hangs after the run limit, with exit 124, and still deletes the pod", async () => {
  const node = k3sNode([READY]);
  const started = Date.now();
  const result = await node.run({ RV_RUN_TIMEOUT: "2", FAKE_HANG: "1" });
  assert.equal(result.code, 124);
  assert.match(result.stderr, /test chạy quá 2s/);
  assert.ok(Date.now() - started < 15_000);
  assert.match(node.calls(), /delete pod rv-swag-server-19372-/);
});

test("rv_k3s.sh gives the setup its own limit, and reports a setup that fails instead of running the tests on a broken pod", async () => {
  const hang = await k3sNode([READY]).run({ RV_SETUP_TIMEOUT: "2", FAKE_SETUP_HANG: "1" });
  assert.equal(hang.code, 124);
  assert.match(hang.stderr, /dựng môi trường quá 2s/);
  const node = k3sNode([READY]);
  const failed = await node.run({ FAKE_SETUP_FAIL: "1" });
  assert.equal(failed.code, 125);
  assert.match(failed.stderr, /alembic: boom/);
  assert.equal(existsSync(join(node.dir, "run.sh")), false);
  assert.match(node.calls(), /delete pod/);
});

test("rv_k3s.sh reports a container that died while the pod was starting, with its log, instead of waiting for a pod that cannot become ready", async () => {
  const node = k3sNode(["Running False W: T:Error"]);
  const result = await node.run({ RV_QUEUE_WAIT: "5" });
  assert.equal(result.code, 125);
  assert.match(result.stderr, /một container của pod .* đã dừng/);
  assert.match(result.stderr, /illegal instruction/);
});

test("rv_k3s.sh gives up waiting for room on the node after RV_QUEUE_WAIT, and says the wait is not part of the run limit", async () => {
  const node = k3sNode([PENDING]);
  const result = await node.run({ RV_QUEUE_WAIT: "3" });
  assert.equal(result.code, 125);
  assert.match(result.stderr, /đợi quá 3s mà node vẫn chưa có chỗ/);
  assert.match(node.calls(), /delete pod/);
});

test("rv_k3s.sh sweeps old pods by age on the node, and leaves the finished pods of a review that is still running alone", async () => {
  const node = k3sNode([READY]);
  await node.run();
  const sweep = readFileSync(join(node.dir, "sweep.sh"), "utf8");
  assert.doesNotMatch(node.calls(), /--field-selector/);
  // finished pods wait an hour; anything else (a Pending pod whose creator died) waits for the deadline, the longest queue and 5 minutes
  assert.match(sweep, /Failed\|Succeeded\) \[ "\$age" -gt 3600 \]/);
  assert.match(sweep, /-gt 6900 \]/);
  // run for real against a fake kubectl: only the old pods go (a Running pod past the deadline is stuck by definition)
  const fake = mkdtempSync(join(tmpdir(), "fake-kubectl-"));
  const old = new Date(Date.now() - 7200_000).toISOString().replace(/\.\d+Z$/, "Z");
  const fresh = new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, "Z");
  writeFileSync(
    join(fake, "kubectl"),
    `#!/bin/sh\ncase "$*" in\n  *"get pods"*) printf 'old-failed ${old} Failed\\nfresh-failed ${fresh} Failed\\nold-running ${old} Running\\nfresh-pending ${fresh} Pending\\n' ;;\n  *delete*) echo "$*" >> ${join(fake, "deleted.txt")} ;;\nesac\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(fake, "date"), `#!/bin/sh\nif [ "$1" = "-d" ]; then exec python3 -c 'import sys,datetime;print(int(datetime.datetime.fromisoformat(sys.argv[1].replace("Z","+00:00")).timestamp()))' "$2"; fi\nexec /bin/date "$@"\n`, { mode: 0o755 });
  spawnSync("bash", ["-s"], { input: sweep, env: { PATH: `${fake}:${process.env.PATH}` } });
  assert.deepEqual(readFileSync(join(fake, "deleted.txt"), "utf8").trim().split("\n").map((l) => l.match(/pod (\S+)/)![1]), ["old-failed", "old-running"]);
});

// Inside the cluster (the review agent's pod) there is no node to ssh into: kubectl answers with the pod's service account.
const FAKE_KUBECTL = `#!/bin/sh
echo "$*" >> "$NODE_DIR/kubectl-calls.txt"
case "$*" in
  *"create -f -"*) cat > "$NODE_DIR/pod.yaml" ;;
  *"tar -x"*) cat > "$NODE_DIR/shipped.tar" ;;
  *"-keep -o jsonpath"*creationTimestamp*) cat "$NODE_DIR/keep" 2>/dev/null ;;
  *"get pods"*) : ;;
  *"get pod"*)
    n=$(( $(cat "$NODE_DIR/n" 2>/dev/null || echo 0) + 1 )); echo $n > "$NODE_DIR/n"
    line=$(sed -n "\${n}p" "$NODE_DIR/states"); [ -n "$line" ] || line=$(tail -1 "$NODE_DIR/states"); echo "$line" ;;
  *"sh -s"*)
    script=$(cat)
    case "$script" in
      "# Runs in the runner container"*) ;;
      *) printf '%s\\n' "$script" > "$NODE_DIR/run.sh"; echo "5 passed" ;;
    esac ;;
esac
exit 0
`;

test("rv_k3s.sh puts the pod in RV_NS when the caller names one, and in review-env otherwise", async () => {
  for (const [env, ns] of [[{}, "review-env"], [{ RV_NS: "review-agent-tests" }, "review-agent-tests"]] as const) {
    const node = k3sNode([PENDING, READY]);
    writeFileSync(join(node.dir, "kubectl"), FAKE_KUBECTL, { mode: 0o755 });
    const result = await node.run({ K3S_SSH: "local", RV_HOST: "agent", ...env }, "19372", "true");
    assert.equal(result.code, 0, result.stderr);
    assert.match(readFileSync(join(node.dir, "kubectl-calls.txt"), "utf8"), new RegExp(`^-n ${ns} create -f -$`, "m"));
  }
});

test("rv_k3s.sh with K3S_SSH=local talks to kubectl directly, never ssh or the node's own image store, and names the kept pod after RV_HOST", async () => {
  const node = k3sNode([PENDING, READY]);
  const stub = (name: string, body: string) => writeFileSync(join(node.dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  writeFileSync(join(node.dir, "kubectl"), FAKE_KUBECTL, { mode: 0o755 });
  for (const name of ["ssh", "k3s", "docker"]) stub(name, `echo ${name} >> "$NODE_DIR/node-only.txt"; exit 1`);
  const result = await node.run({ K3S_SSH: "local", RV_HOST: "Agent" }, "19372", "python -m pytest tests/x.py");
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /5 passed/);
  assert.equal(existsSync(join(node.dir, "node-only.txt")), false, "ssh, k3s and docker exist only on the node");
  const calls = readFileSync(join(node.dir, "kubectl-calls.txt"), "utf8");
  assert.match(calls, /^-n review-env create -f -$/m);
  assert.match(calls, /^-n review-env exec -i rv-swag-server-19372-agent-keep -c runner -- sh -c .*tar -x/m);
  assert.match(readFileSync(join(node.dir, "pod.yaml"), "utf8"), /name: rv-swag-server-19372-agent-keep\n/);
  assert.match(readFileSync(join(node.dir, "run.sh"), "utf8"), /python -m pytest tests\/x\.py\n$/);
});

test("rv_k3s.sh records exit 125 in the ledger when the worktree is missing", async () => {
  const node = k3sNode([READY]);
  rmSync(node.wt, { recursive: true });
  const result = await node.run();
  assert.equal(result.code, 125);
  const [row, ...rest] = ledgerRows(node.dir);
  assert.equal(rest.length, 0);
  assert.deepEqual([row.code, row.exit, row.component, row.pr, row.message], ["K3S_UNAVAILABLE", 125, "k3s", 19372, "rv_k3s exit 125"]);
});

test("rv_k3s.sh records exit 124 in the ledger when the run hangs past its limit", async () => {
  const node = k3sNode([READY]);
  const result = await node.run({ RV_RUN_TIMEOUT: "2", FAKE_HANG: "1" });
  assert.equal(result.code, 124);
  assert.deepEqual(ledgerRows(node.dir).map((row) => [row.code, row.exit]), [["K3S_TIMEOUT", 124]]);
});

test("rv_k3s.sh refuses a PR that is not a number before it uses it anywhere", async () => {
  const node = k3sNode([READY]);
  const result = await node.run({}, "1|touch /tmp/pwned");
  assert.equal(result.code, 125);
  assert.match(result.stderr, /PR phải là số/);
  assert.equal(node.calls(), "");
});

test("rv_k3s.sh refuses to start without the node's address, before it touches anything", async () => {
  const node = k3sNode([READY]);
  const result = await node.run({ K3S_SSH: "" });
  assert.equal(result.code, 125);
  assert.match(result.stderr, /K3S_SSH trống/);
  assert.equal(node.calls(), "");
});

test("rv_k3s.sh stops with exit 123 before it creates a pod when the PR head already moved, and while it waits in the queue", async () => {
  const rv = mkdtempSync(join(tmpdir(), "rv-head-"));
  const work = join(rv, "reports", "reviews", "evidence", "19372", "gates");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "head.sha"), `${"a".repeat(40)}\n`);
  const node = k3sNode([READY]);
  writeFileSync(join(node.dir, "gh"), `#!/bin/sh\ncase "$1" in auth) echo token ;; api) echo ${"b".repeat(40)} ;; esac\n`, { mode: 0o755 });
  const result = await node.run({ RV: rv, REVIEWER: "me" });
  assert.equal(result.code, 123);
  assert.match(result.stderr, /HEAD_MOVED/);
  assert.equal(node.calls(), "");
  const queued = k3sNode([PENDING]);
  writeFileSync(join(queued.dir, "gh"), `#!/bin/sh\ncase "$1" in auth) echo token ;; api) echo "$(cat ${join(queued.dir, "head")})" ;; esac\n`, { mode: 0o755 });
  writeFileSync(join(queued.dir, "head"), "a".repeat(40));
  const slow = queued.run({ RV: rv, REVIEWER: "me", RV_QUEUE_WAIT: "200", RV_HEAD_CHECK: "2" });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  writeFileSync(join(queued.dir, "head"), "b".repeat(40));
  const moved = await slow;
  assert.equal(moved.code, 123);
  assert.match(queued.calls(), /delete pod/);
});

test("run_pr_tests.sh with a k3s host runs on the node, filters the pod's output like the local run, and passes the infrastructure exit codes on", async () => {
  const node = k3sNode([READY]);
  const f = repo();
  process.env.REVIEW_PIPELINE_ENGINE = node.engine;
  assert.equal(assembleTools(f.root, [], { REPO: "o/swag-server", RV: f.root, HANDBOOK: join(f.root, "AGENTS.local.md"), REVIEWER: "me", WT_PREFIX: "wt-", K3S_SSH: "root@node" }), undefined);
  const script = join(f.root, "reports", "reviews", "tools", "rv");
  const wt = join(mkdtempSync(join(tmpdir(), "wts-")), "swag-pr-19372");
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, "marker.txt"), "pr head");
  const go = (extraEnv: Record<string, string> = {}) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn("sh", [script, "run_pr_tests", wt, "tests/x.py", "; echo R0::pytest_rc=$?"], {
        cwd: f.root,
        env: { PATH: `${node.dir}:${process.env.PATH}`, HOME: process.env.HOME, REVIEW_PIPELINE_HOME: process.env.REVIEW_PIPELINE_HOME, NODE_DIR: node.dir, RV_POLL: "1", ...extraEnv },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  const ok = await go();
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), "5 passed");
  assert.match(readFileSync(join(node.dir, "run.sh"), "utf8"), /python -m pytest -q -s -p no:cacheprovider -rfE 'tests\/x\.py' ; echo R0::pytest_rc=\$\?\n$/);
  assert.equal(existsSync(join(f.root, "reports", "reviews", ".tests.lock")), false);
  const hung = await go({ RV_RUN_TIMEOUT: "2", FAKE_HANG: "1" });
  assert.equal(hung.code, 124);
  assert.match(hung.stderr, /test chạy quá 2s/);
  const local = await go({ REVIEW_ENV: "local" });
  assert.match(local.stderr, /no compose\.yaml/);
});

test("rv_k3s.sh stops a copy that hangs, with exit 125, and deletes the pod so that the next try gets a new one", async () => {
  const node = k3sNode([READY]);
  const started = Date.now();
  const result = await node.run({ RV_COPY_TIMEOUT: "2", FAKE_COPY_HANG: "1" });
  assert.equal(result.code, 125, result.stderr);
  assert.match(result.stderr, /chép mã PR vào pod .* quá 2s/);
  assert.match(node.calls(), /delete/);
  assert.ok(Date.now() - started < 20_000, "the copy was waited for");
});

test("rv_k3s.sh runs one full integration suite at a time, with more workers, and never holds up a shorter run", async () => {
  const full = "python -m pytest 'tests/integration' '-m' 'not own_services'";
  const node = k3sNode([READY]);
  const held = join(node.dir, "rv-k3s-keep-full-suite");
  symlinkSync(String(process.pid), held);
  const short = await node.run({}, "19372", "python -m pytest 'tests/integration/test_a.py'");
  assert.equal(short.code, 0, short.stderr);
  assert.doesNotMatch(readFileSync(join(node.dir, "run.sh"), "utf8"), /AUTO_NUM_WORKERS/);
  const own = await node.run({}, "19372", "python -m pytest 'tests/integration' '-m' 'own_services'");
  assert.equal(own.code, 0, own.stderr);
  const refused = await node.run({ RV_SUITE_WAIT: "1" }, "19372", full);
  assert.equal(refused.code, 125, refused.stderr);
  setTimeout(() => rmSync(held), 2000);
  const waited = await node.run({}, "19372", full);
  assert.equal(waited.code, 0, waited.stderr);
  assert.match(waited.stderr, /đợi lượt toàn bộ suite/);
  assert.match(readFileSync(join(node.dir, "run.sh"), "utf8"), /export PYTEST_XDIST_AUTO_NUM_WORKERS=8\n/);
  assert.equal(linkExists(held), false);
});
