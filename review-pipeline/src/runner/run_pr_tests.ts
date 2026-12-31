// run_pr_tests.ts <tools> <PR or worktree path> <pytest args...>
// Run pytest on a PR head without rebuilding the image: mount the PR worktree's swag/, tests/ and libs/ read-only over the compose
// `api` image. Only valid while the dependency diff between the image and the PR is trivial.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readlinkSync, rmSync, statSync, symlinkSync } from "node:fs";
import { basename, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CRASH, lines, mainAsync, record, statusOf } from "../gates/shell.ts";
import { isMain } from "../is_main.ts";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const SUMMARY = /[0-9]+ (passed|failed|error)|no tests ran/;
// Only result lines reach the agent: the rest of a run is noise that costs tokens.
const shown = (line: string) => /passed|failed|error|FAILED|ERROR|Error|assert|R[0-9]+::/.test(line) && !/Warning|warn\(/.test(line);

// The last 25 result lines, led by the first crash line when the run printed it earlier than that.
function tail() {
  const last: string[] = [];
  let crash = "";
  return {
    keep(line: string) {
      crash ||= CRASH.test(line) ? line : "";
      if (shown(line) && last.push(line) > 25) last.shift();
    },
    lines: () => (crash && !last.includes(crash) ? [crash, ...last] : last),
  };
}

export async function main([toolsDir, target = "", ...pytest]: string[]): Promise<number> {
  const env = process.env;
  const tools = resolve(toolsDir);
  const repo = resolve(tools, "../../..");
  const rvBin = env.RV_BIN || `${tools}/rv`;
  const isDirectory = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  const prefix = env.WT_PREFIX || "swag-pr-";
  const wt = isDirectory(target) ? resolve(target) : resolve(repo, ".worktrees", `${prefix}${target}`);
  // swag-pr-<N> is the head, swag-pr-<N>-<name> a side tree of the same PR (base, mutant, trial merge).
  const wtName = basename(wt);
  const prn = wtName.startsWith(prefix) ? /^(\d+)(?:-.*)?$/.exec(wtName.slice(prefix.length))?.[1] ?? "" : "";
  const ledger = (rv: string, code: number, message: string) =>
    record(rvBin, rv, ["--component", "tests", "--exit", String(code), ...(prn ? ["--pr", prn] : []), "--message", message]);
  // Every way this script gives up leaves a line in the error ledger.
  const die = (code: number, message: string) => {
    console.error(message);
    ledger(env.RV ?? "", code, message);
    console.log("ledger: recorded"); // the marker stops rv run_tests_rc adding a second line
    return code;
  };
  if (!isDirectory(wt)) return die(1, `no worktree at ${wt}`);
  process.chdir(repo);
  // REVIEW_ENV=k3s (the default once pipeline.json names a "k3sHost") runs the tests in a pod of their own on the k3s node: its own
  // databases, no shared lock, nothing left behind (see src/runner/rv_k3s.ts). REVIEW_ENV=local keeps the compose stack on this machine,
  // shared and one run at a time. No silent fallback to it: a run whose .pipeline-env lost K3S_SSH (or was overwritten by another
  // session) used to start the compose databases here, and they stayed up for days. Local is a deliberate debug choice.
  if (!env.K3S_SSH && env.REVIEW_ENV !== "local") {
    return die(2, 'ABORT: K3S_SSH trống nên không biết chạy test ở đâu: đặt "k3sHost": "<user>@<node>" trong pipeline.json rồi chạy lại /review-pr (file .pipeline-env chỉ có K3S_SSH khi pipeline.json có k3sHost, nên nạp lại file đang thiếu dòng đó thì không thay đổi gì), hoặc đặt REVIEW_ENV=local để chủ động chạy trên compose của máy này');
  }
  // The only shell fragment is our fixed rc sentinel. Quote every caller word, including
  // the fixed marker expressions, so an argument can never become shell syntax.
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const marker: Record<string, string[]> = {
    "--integration-not-own-services": ["-m", "not own_services"],
    "--integration-own-services": ["-m", "own_services"],
  };
  const sentinel = "; echo R0::pytest_rc=$?";
  const hasSentinel = pytest.at(-1) === sentinel;
  const words = pytest.slice(0, hasSentinel ? -1 : undefined).flatMap((arg) => marker[arg] ?? [arg]).map(quote).join(" ") + (hasSentinel ? ` ${sentinel}` : "");

  if ((env.REVIEW_ENV || (env.K3S_SSH ? "k3s" : "local")) === "k3s") {
    if (env.EXTRA_DOCKER_ARGS) console.error("cảnh báo: EXTRA_DOCKER_ARGS không dùng với k3s, cả worktree đã được chép lên pod");
    const label = env.PROBE_LABEL ? `export PROBE_LABEL=${quote(env.PROBE_LABEL)}; ` : "";
    // RV_BIN=true: this script records the ledger line itself, so rv k3s must not add a second one.
    const done = spawnSync(`${tools}/rv`, ["k3s", "run", "swag-server", prn || "0", wt, `${label}python -m pytest -q -s -p no:cacheprovider -rfE ${words}`], {
      encoding: "utf8", stdio: ["inherit", "pipe", "inherit"], maxBuffer: 256 * 1024 * 1024, env: { ...env, RV_BIN: "true", RV_PYTEST_STORES: "1" },
    });
    const status = statusOf(done);
    const kept = tail();
    (done.stdout ?? "").split("\n").forEach(kept.keep);
    const out = kept.lines();
    console.log(out.join("\n"));
    if ([123, 124, 125].includes(status)) {
      ledger(repo, status, out.at(-1) || `rv_k3s exit ${status}`);
      return status;
    } // anything else is pytest's status, which the caller reads from the output
    // A k3s run whose result we cannot confirm used to exit 0 and read as a pass.
    if (!/[0-9]+ (passed|failed|error)|no tests ran|R[0-9]+::pytest_rc=/.test(out.join("\n"))) {
      return die(125, `UNCONFIRMED RESULT on k3s (rv_k3s exit ${status}): no pytest summary or R0 marker in the filtered output; the run's result could not be confirmed (ssh dropped, pod died, or output lost in the filter)`);
    }
    return 0;
  }

  // Every run shares the swag_test databases and redis db 15, so two PRs testing at once would corrupt each other: take turns.
  // The lock is a link to our pid (symlink is atomic). A lock whose pid is gone, or now belongs to some other process, is taken over.
  // shortcut: two waiters taking over the same stale lock can both run; waiting stops after TESTS_LOCK_WAIT seconds (default 30 min).
  // The time in the queue is not the time of the run: TESTS_RUN_TIMEOUT (default 25 min) starts only once the lock is ours, and a run
  // over it is killed with its container (exit 124), so a hung test cannot keep the databases and the lock until someone notices.
  if (!statSync(`${repo}/compose.yaml`, { throwIfNoEntry: false })?.isFile()) return die(2, `no compose.yaml in ${repo}: run the script from reports/reviews/tools of the review checkout`);
  const lock = `${repo}/reports/reviews/.tests.lock`;
  const container = `rvtest-${process.pid}`;
  const composeArgs = (args: string[]) => ["compose", "-f", `${repo}/compose.yaml`, "-f", `${tools}/compose.review.yaml`, "--project-directory", repo, ...args];
  const compose = (args: string[]) => spawnSync("docker", composeArgs(args), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).stdout ?? "";
  const services = () => lines(compose(["ps", "--services"]));
  const removeContainer = () => spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
  const holderOf = () => {
    try {
      return readlinkSync(lock);
    } catch {
      return "";
    }
  };
  // `run --rm` removes only the run container: the services it starts as dependencies stayed up and piled up in the VM. Remember what
  // was already running, so only what this run started is removed, never another stack's containers.
  let before: string[] | undefined;
  let child: ChildProcess | undefined;
  const cleanup = () => {
    if (before) {
      // `api` is this run's own container, removed by name below; another agent's `compose run api` is not ours to remove.
      const started = services().filter((name) => !before!.includes(name) && name !== "api");
      if (started.length) compose(["rm", "-sf", ...started]);
    }
    removeContainer();
    if (holderOf() === String(process.pid)) rmSync(lock, { force: true });
  };
  const stop = () => {
    child?.kill();
    cleanup();
    process.exit(1);
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  try {
    const limit = Number(env.TESTS_LOCK_WAIT || 1800);
    const runLimit = Number(env.TESTS_RUN_TIMEOUT || 1500);
    // NaN would fire the run limit at once and never end the wait for the lock.
    if (!Number.isFinite(limit) || !Number.isFinite(runLimit)) return die(2, "ABORT: TESTS_LOCK_WAIT và TESTS_RUN_TIMEOUT phải là số giây");
    for (let waited = 0, blind = 0; ; ) {
      try {
        symlinkSync(String(process.pid), lock);
        break;
      } catch {
        // held, or the path cannot be created: the branches below tell them apart
      }
      const holder = holderOf();
      // No link to read: a holder that vanished between the two calls, or something that is not our link at that path.
      if (!holder) {
        if (++blind >= 5) return die(2, `ABORT: không tạo được khoá ${lock} (có file lạ ở đó?)`);
        await delay(1000);
      } else if (spawnSync("ps", ["-p", holder, "-o", "command="], { encoding: "utf8" }).stdout?.includes("run_pr_tests")) {
        if (!waited) console.error(`đợi lượt chạy test: pid ${holder} đang chạy (mọi PR dùng chung DB test)`);
        if (waited >= limit) return die(2, `ABORT: đợi quá ${limit}s, pid ${holder} vẫn giữ ${lock}: dừng nó hoặc xoá khoá rồi chạy lại`);
        waited++;
        await delay(1000);
      } else {
        rmSync(lock, { force: true });
      }
    }
    before = services();
    // The tests start their own containers with testcontainers. The compose stack points clients at DOCKER_HOST=unix:///tmp/docker.sock,
    // which only the `docker` service serves, and that service carries `deploy.replicas: 0`, so --scale brings it up. Its socket lives in
    // the project's `tmp` volume, which compose.review.yaml replaces with a private tmpfs inside the run container, so the volume is
    // mounted at /dind. Ryuk stays off: it publishes its port on the dind container, which the run container cannot reach.
    compose(["up", "-d", "--scale", "docker=1", "docker"]);
    let project = "";
    try {
      project = JSON.parse(compose(["config", "--format", "json"])).name ?? "";
    } catch {
      // no readable config: run without the dind volume
    }
    const inside = `
    # The image's venv has no pip of its own: uv installs into the interpreter that runs pytest, pip is the fallback for an image without uv.
    if command -v uv >/dev/null; then uv pip install -q --python "$(command -v python)" pytest pytest-flask pytest-mock pytest-forked pytest-xdist testcontainers
    else pip install -q pytest pytest-flask pytest-mock pytest-forked pytest-xdist testcontainers; fi
    PYTHONPATH=/usr/src/app:/usr/src/app/libs:/tmp/.local/lib/python3.12/site-packages python -m pytest -q -s -p no:cacheprovider -rfE ${words}
  `;
    // compose.review.yaml mounts the checkout read-only and gives /tmp to the run alone: the PR's tests cannot touch the evidence the gates read.
    const args = composeArgs([
      "run", "--rm", "-T", "--name", container,
      ...(project ? ["-v", `${project}_tmp:/dind`, "-e", "DOCKER_HOST=unix:///dind/docker.sock"] : []),
      "-e", "TESTCONTAINERS_HOST_OVERRIDE=docker", "-e", "TESTCONTAINERS_RYUK_DISABLED=true",
      ...["swag", "tests", "libs"].flatMap((dir) => ["-v", `${wt}/${dir}:/usr/src/app/${dir}:ro`]),
      ...(env.EXTRA_DOCKER_ARGS ?? "").split(/[ \t\n]+/).filter(Boolean),
      "-e", "MONGO_URL=mongodb://mongos:27018/swag_test", "-e", "POSTGRES_URL=postgresql+psycopg://swag:swag@postgres:5432/swag_test",
      "-e", "REDIS_URL=redis://redis:6379/15", "-e", "SWAG_RUNNING_IN_TESTS=1", "-e", "PYTHONOPTIMIZE=0", "-e", "HOME=/tmp", "-e", "PROBE_LABEL",
      "--entrypoint", "", "api", "sh", "-c", inside,
    ]);
    // spawnSync holds back signal handlers: a stop sent while compose was busy must land before the PR's tests start.
    await delay(0);
    let timedOut = false;
    const watch = setTimeout(() => {
      timedOut = true;
      removeContainer();
    }, runLimit * 1000);
    const result = tail();
    // sh points stderr at the same pipe as stdout, which keeps the two in the order they were written.
    child = spawn("sh", ["-c", 'exec "$@" 2>&1', "sh", "docker", ...args], { stdio: ["inherit", "pipe", "inherit"] });
    // Split on \n only, as grep does: readline would also cut a progress line at its \r.
    let partial = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      const parts = (partial + chunk).split("\n");
      partial = parts.pop()!;
      parts.forEach(result.keep);
    });
    await new Promise((done) => child!.on("close", done));
    if (partial) result.keep(partial);
    clearTimeout(watch);
    for (const line of result.lines()) console.log(line);
    if (timedOut) return die(124, `ABORT: test chạy quá ${env.TESTS_RUN_TIMEOUT || 1500}s (không tính thời gian đợi khoá), đã dừng container ${container}`);
    // The filter hides everything but result lines and pytest's status is lost: a failed install or a crash before pytest started
    // used to end with empty output and exit 0, which reads as a pass. A run with no pytest summary is an infrastructure failure.
    if (!result.lines().some((line) => SUMMARY.test(line))) return die(125, "NO TEST RESULT: pytest did not print a summary (install or startup failed)");
    return 0;
  } finally {
    cleanup();
    for (const signal of SIGNALS) process.off(signal, stop);
  }
}

if (isMain(import.meta)) await mainAsync(main, 125);
