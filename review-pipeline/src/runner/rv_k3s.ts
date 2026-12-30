// rv_k3s.ts <k3s-dir> run <profile> <PR> <worktree> <command>, run as `rv k3s run ...`.
// rv_k3s.ts <k3s-dir> release <PR>, run as `rv k3s release <PR>`: deletes that PR's kept pods of this machine that no run holds.
// Runs <command> (a shell snippet) on a pod of its own on the k3s node: the PR's code and its databases live and die together, so two
// reviews never share a database, a lock or a container. The reviewer's agent stays on this machine; only the test run goes to the node.
//   queue:  the pod waits (Pending) until the node has room for it. Waiting is free: RV_QUEUE_WAIT (default 1200 s) only caps how long we are willing to wait, so a slot is found well inside an agent tool call.
//           While it waits for room, kept pods of this machine that no run holds are deleted, oldest first, one at a time: each one reserves
//           CPU until the node's deadline, so idle ones filled the node and reviews waited on each other. Not with K3S_SSH=local.
//   copy:   the worktree goes into the pod. Capped by RV_COPY_TIMEOUT (default 300 s): an ssh channel can stay open and dead.
//   setup:  starts databases, builds the schema. Capped by RV_SETUP_TIMEOUT (default 600 s).
//   run:    <command> in the pod. RV_RUN_TIMEOUT (default 1500 s) starts only here, once the pod is ready and set up.
//   kept:   the pod stays for the next run of the same PR from this machine (name rv-<profile>-<PR>-<host>-keep): a fresh pod cost 2 s to start, 1 s to ship the code and
//           5 s to build the databases on every run, and most runs of a review are under 5 s of tests. A run reuses it only while it is Running,
//           has RV_RUN_TIMEOUT left before the node's deadline, and was set up with the same migration files (RV_SCHEMA_DIRS of the profile,
//           hashed into the label rv/schema); otherwise the old pod goes and a new one is built. The databases keep what earlier runs left.
//   ship:   the code is wiped (all but the dependencies) and shipped on every run, in a fresh pod too: the image holds the tree it was built
//           from, and a file this tree does not have must not be there to import or apply. RV_FRESH_POD=1 asks for
//           a throwaway pod (a probe that counts rows wants empty databases); a second run of the same PR at the same time gets one by itself.
//   gone:   a throwaway pod is deleted on exit and on a signal; a kept pod when its setup or run broke (exit 124/125), and every pod by the
//           node itself after RV_POD_DEADLINE (default 5400 s) from its creation.
// Needs K3S_SSH (user@host of the node, set by "k3sHost" in pipeline.json). Output of <command> goes to stdout, our own messages to stderr.
// K3S_SSH=local is for a caller that already runs in the cluster (the review agent's pod): kubectl is run directly with the pod's service account, there is no node to
// ssh into and no image store to refill (the image is on the node already). RV_HOST then names the kept pod, since a Job's pod gets a new host name every run.
// Exit: the command's own status, or 123 the PR head moved while we waited, 124 a timeout, 125 the node or the pod could not be used.
import { spawn, spawnSync, type SpawnOptions, type SpawnSyncOptions } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { closeSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { setImmediate as nextCheck, setTimeout as delay } from "node:timers/promises";
import { byBytes, mainAsync, quote, record, statusOf, Stop } from "../gates/shell.ts";
import { isMain } from "../is_main.ts";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const LEDGER = [123, 124, 125];
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex").slice(0, 12);
const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const isDirectory = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

// The hash of the files under RV_SCHEMA_DIRS, in path order: a kept pod is reused only for the same migrations.
export function schemaHash(wt: string, entries: string[]): string {
  const files: string[] = [];
  // lstat, as `find` does: a link the PR commits at a listed path, or under a listed folder, is not read through.
  const walk = (path: string) => {
    const stat = lstatSync(`${wt}/${path}`, { throwIfNoEntry: false });
    if (stat?.isDirectory()) for (const name of readdirSync(`${wt}/${path}`)) walk(`${path}/${name}`);
    else if (stat?.isFile()) files.push(path);
  };
  entries.forEach(walk);
  return sha(Buffer.concat(files.sort(byBytes).map((path) => readFileSync(`${wt}/${path}`))));
}

const readLock = (path: string) => {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
};

const running = (pid: number) => {
  if (!(pid > 0)) return false;
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

// One kept pod per tree, one run in it at a time: the lock is a link to our pid (symlink is atomic, as in run_pr_tests.ts), and a
// lock whose pid is gone is taken over.
// Only the maker of a takeover marker removes a stale lock, after reading it again: two that both saw its holder dead would
// otherwise remove each other's new one.
// shortcut: a process killed while it holds the marker leaves it, and that tree then gets throwaway pods until the marker is
// removed. Expire markers by age if that ever happens.
function takeLock(path: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      symlinkSync(String(process.pid), path);
      return true;
    } catch {
      const holder = readLock(path);
      if (holder === undefined) continue;
      if (running(Number(holder))) return false;
      const marker = `${path}.takeover-${holder}`;
      try {
        symlinkSync(String(process.pid), marker);
      } catch {
        return false;
      }
      try {
        if (readLock(path) === holder) rmSync(path, { force: true });
      } finally {
        rmSync(marker, { force: true });
      }
    }
  }
  return false;
}

// Not TMPDIR: a lock says a pod is busy, so every session of this machine must see it, a sandboxed one included.
const lockPath = (dir: string | undefined, tree: string) => `${dir || "/tmp"}/rv-k3s-keep-${tree}`;
// Kept pod and lock carry this machine's name: two machines reviewing the same PR must not share a pod, and the lock is local.
// A long name is hashed, not cut: two machines with the same first 8 letters would delete each other's idle-looking pods.
const hostName = (given?: string) => {
  const name = (given || spawnSync("hostname", ["-s"], { encoding: "utf8" }).stdout.trim()).toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return name.length > 8 ? `${name.slice(0, 3)}-${sha(name).slice(0, 4)}` : name;
};

type Kubectl = (args: string[]) => { status: number; out: string };

// Deletes up to `limit` kept pods of this machine that no run holds, oldest first. A finished pod holds no CPU and keeps its log
// for the sweep, so it is not listed. The pod's own lock is held while it goes, so no run
// picks it up in between. `pr` is a number, or a pattern for any PR. Only for a caller whose locks cover every user of the pods.
function dropIdle(kubectl: Kubectl, host: string, lockDir: string | undefined, pr: string, limit: number): number {
  const names = kubectl(["get", "pods", "--field-selector=status.phase!=Failed,status.phase!=Succeeded", "--sort-by=.metadata.creationTimestamp", "-o", 'jsonpath={range .items[*]}{.metadata.name}{"\\n"}{end}']).out.split("\n");
  const kept = new RegExp(`^rv-([a-z0-9-]+-${pr}-${host}(?:-[a-z0-9-]{1,12}-[0-9a-f]{8})?)-keep$`);
  let dropped = 0;
  for (const name of names) {
    if (dropped >= limit) break;
    const tree = kept.exec(name)?.[1];
    if (!tree) continue;
    const path = lockPath(lockDir, tree);
    if (!takeLock(path)) continue;
    if (kubectl(["delete", "pod", name, "--wait=false", "--grace-period=1"]).status === 0) {
      console.error(`k3s: xoá pod đang rảnh ${name} để nhả chỗ`);
      dropped++;
    }
    rmSync(path, { force: true });
  }
  return dropped;
}

// Best effort: a node that cannot be reached leaves the pods to their deadline.
function release(pr: string): number {
  const target = process.env.K3S_SSH;
  if (!/^[0-9]+$/.test(pr)) {
    console.error("usage: rv k3s release <PR>");
    return 2;
  }
  if (!target || target === "local") return 0;
  const ns = process.env.RV_NS || "review-env";
  const kubectl: Kubectl = (args) => {
    const done = spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", target, `kubectl -n ${ns} ${args.map(quote).join(" ")}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    return { status: statusOf(done), out: String(done.stdout ?? "") };
  };
  dropIdle(kubectl, hostName(process.env.RV_HOST), process.env.RV_LOCK_DIR, pr, Infinity);
  return 0;
}

export async function main([here, ...argv]: string[]): Promise<number> {
  if (argv[0] === "release") return release(argv[1] ?? "");
  const rvBin = process.env.RV_BIN || `${here}/../rv`;
  const [verb, profile = "", pr = "", tree = "", command = ""] = argv;
  // One ledger line for a run that ends 123 (head moved), 124 (timeout) or 125 (node or pod unusable).
  const ledger = (code: number) => {
    if (LEDGER.includes(code)) record(rvBin, process.env.RV ?? "", ["--component", "k3s", "--exit", String(code), "--pr", pr, "--message", `rv_k3s exit ${code}`]);
  };
  // run() sets these as it goes, so that a signal or a crash cleans up exactly what exists by then.
  const state: { kill?: () => void; cleanup?: (code: number) => void } = {};
  const finish = (code: number) => {
    ledger(code);
    state.cleanup?.(code);
    state.cleanup = undefined;
  };
  const stop = () => {
    state.kill?.();
    finish(125);
    process.exit(125);
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  let code = 125;
  try {
    code = await run();
  } catch (error) {
    console.error(error instanceof Stop ? error.message : error);
    if (error instanceof Stop) code = error.code;
  } finally {
    finish(code);
    for (const signal of SIGNALS) process.off(signal, stop);
  }
  return code;

  async function run(): Promise<number> {
    const abort = (message: string, status = 125) => {
      throw new Stop(message, status);
    };
    if (verb !== "run" || argv.length < 5) abort("usage: rv k3s run <profile> <PR> <worktree> <command>");
    if (!/^[0-9]+$/.test(pr)) abort(`ABORT: PR phải là số, nhận được '${pr}'`);
    if (!/^[a-z0-9-]+$/.test(profile)) abort(`ABORT: tên profile lạ '${profile}'`);
    const target = process.env.K3S_SSH || abort('ABORT: K3S_SSH trống: đặt "k3sHost": "user@host" trong pipeline.json của dự án (host của node k3s qua Tailscale)');
    const profiles = `${here}/profiles`;
    if (!isFile(`${profiles}/${profile}.pod.yaml`)) abort(`ABORT: không có profile ${profile} trong ${profiles}`);
    if (!isDirectory(tree)) abort(`ABORT: không có worktree ${tree}`);
    const wt = realpathSync(tree);
    // The profile is a shell file (it defines rv_build for `rv build_image`), so the shell reads it.
    const conf = spawnSync("bash", ["-c", 'set -a; . "$1" >&2; env -0', "_", `${profiles}/${profile}.conf`], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
    if (conf.status !== 0) abort(`ABORT: không đọc được ${profiles}/${profile}.conf`);
    const env: Record<string, string> = Object.fromEntries(conf.stdout.split("\0").filter(Boolean).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
    const image = env.RV_IMAGE;
    const workdir = env.RV_WORKDIR;
    const setting = (name: string, fallback: number) => {
      const value = Number(env[name] || fallback);
      // NaN would fire a time limit at once and never end a wait.
      if (!Number.isFinite(value)) abort(`ABORT: ${name} phải là số, nhận được '${env[name]}'`);
      return value;
    };
    const deadline = setting("RV_POD_DEADLINE", 5400);
    const queueWait = setting("RV_QUEUE_WAIT", 1200);
    const runTimeout = setting("RV_RUN_TIMEOUT", 1500);
    const copyTimeout = setting("RV_COPY_TIMEOUT", 300);
    const setupTimeout = setting("RV_SETUP_TIMEOUT", 600);
    const poll = setting("RV_POLL", 2);
    const pytestStores = env.RV_PYTEST_STORES === "1" ? "1" : "0";
    // The pod's namespace, so a caller that runs in the cluster can keep its test pods out of review-env (see networkpolicy.yaml there).
    const ns = env.RV_NS || "review-env";

    const ctl = mkdtempSync(`${env.TMPDIR || tmpdir()}/rv-k3s.`);
    const local = target === "local";
    const [shell, ...shellArgs] = local
      ? ["sh", "-c", 'eval "$1"', "_"]
      : ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ControlMaster=auto", "-o", `ControlPath=${ctl}/ssh`, "-o", "ControlPersist=120", target];
    const ssh = (line: string, options: SpawnSyncOptions = {}) => {
      const done = spawnSync(shell, [...shellArgs, line], { encoding: "utf8", stdio: ["ignore", "ignore", "ignore"], ...options });
      return { status: statusOf(done), out: String(done.stdout ?? "").replace(/\n+$/, "") };
    };
    const kubectl = (args: string[]) => `kubectl -n ${ns} ${args.map(quote).join(" ")}`;
    const query = (args: string[]) => ssh(kubectl(args), { stdio: ["ignore", "pipe", "ignore"] }).out;
    // A child this process can stop, on a signal or when it runs past its limit.
    const supervised = async (name: string, args: string[], options: SpawnOptions, limit?: number) => {
      // spawnSync holds back signal handlers, which run in the poll phase: two check-phase turns always have a poll between them.
      await nextCheck();
      await nextCheck();
      return new Promise<{ status: number; killed: boolean }>((done) => {
        const child = spawn(name, args, options);
        // A detached child leads its own process group, so the whole pipeline under it can be stopped.
        const kill = () => {
          if (!options.detached) child.kill();
          else if (child.exitCode === null && child.pid) process.kill(-child.pid, "SIGTERM");
        };
        state.kill = kill;
        let killed = false;
        const watch = limit === undefined ? undefined : setTimeout(() => {
          killed = true;
          kill();
        }, limit * 1000);
        const end = (status: number) => {
          clearTimeout(watch);
          state.kill = undefined;
          done({ status, killed });
        };
        child.on("error", () => end(127));
        child.on("exit", (status, signal) => end(statusOf({ status, signal })));
      });
    };

    // The whole integration folder, as run_pr_tests quotes it; the own_services run of it is a handful of tests.
    const fullSuite = /'tests\/integration\/?'/.test(command) && !/'-m' 'own_services'/.test(command);
    let suite = "";

    let pod = `rv-${profile}-${pr}-${Array.from({ length: 6 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[randomInt(36)]).join("")}`;
    let created = false;
    let lock = "";
    let reuse = false;
    let ready = false;
    const host = hostName(env.RV_HOST);
    state.cleanup = (code) => {
      // A kept pod outlives the run only once it is set up and the run did not show it broken: a pod left behind before its setup
      // (the head moved while it queued) would be reused next time with empty databases.
      if (created && (!lock || !ready || code === 124 || code === 125)) ssh(kubectl(["delete", "pod", pod, "--wait=false", "--grace-period=1"]));
      if (lock) rmSync(lock, { force: true });
      if (suite) rmSync(suite, { force: true });
      if (!local) spawnSync(shell, [...shellArgs, "-O", "exit"], { stdio: "ignore" });
      rmSync(ctl, { recursive: true, force: true });
    };

    const checker = `${here}/../rv`;
    let moved = "";
    const headMoved = () => {
      if (!isFile(checker)) return false;
      // The scripts that call us may have reused REPO for a path: the environment the extension wrote next to the tools is the source of truth.
      const done = spawnSync("bash", ["-c", '[ ! -f "$1" ] || . "$1"; exec "$2" check_head "$3"', "_", `${here}/../.pipeline-env`, checker, pr], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
      moved = done.stderr ?? "";
      return done.status === 5;
    };
    const headCheck = () => {
      if (!headMoved()) return;
      abort(moved.replace(/\n$/, ""), 123);
    };
    headCheck();

    // One full suite on the node at a time: two share the CPUs and both take more than twice as long. Waited for before the pod,
    // so a run in line holds no room on the node. Shorter runs never wait.
    if (fullSuite) {
      const path = lockPath(env.RV_LOCK_DIR, "full-suite");
      const limit = setting("RV_SUITE_WAIT", 3600);
      for (let waited = 0; !takeLock(path); waited += poll) {
        if (waited >= limit) abort(`ABORT: đợi quá ${limit}s mà lượt toàn bộ suite khác chưa xong`);
        if (waited === 0) console.error("k3s: đợi lượt toàn bộ suite khác chạy xong, thời gian đợi không tính vào hạn chạy test");
        else if (waited % setting("RV_HEAD_CHECK", 60) === 0) headCheck();
        await delay(poll * 1000);
      }
      suite = path;
    }

    // A side tree of the PR (swag-pr-<N>-main, -mut, -trial) keeps a pod of its own: base and head must not share databases.
    let side = (new RegExp(`/swag-pr-${pr}-([^/]*)$`).exec(wt)?.[1] ?? "").toLowerCase().replace(/[^a-z0-9\n-]/g, "-").slice(0, 12);
    if (side) side = `${side}-${createHash("sha256").update(`${wt}\n`).digest("hex").slice(0, 8)}`;
    // Two runs started in the same instant (develop and trial, step 03) must not both get the pod.
    if (!env.RV_FRESH_POD && pr !== "0") {
      const path = lockPath(env.RV_LOCK_DIR, `${profile}-${pr}-${host}${side ? `-${side}` : ""}`);
      if (takeLock(path)) lock = path;
    }
    const schemaDirs = (env.RV_SCHEMA_DIRS ?? "").split(/\s+/).filter(Boolean);
    let schema = schemaDirs.length ? schemaHash(wt, schemaDirs) : "none";
    // A pytest-only setup leaves the stores empty; direct commands need the initialized environment instead.
    if (profile === "swag-server" && pytestStores === "1") schema = sha(`${schema}-pytest`);

    if (lock) {
      pod = `rv-${profile}-${pr}-${host}${side ? `-${side}` : ""}-keep`;
      // A pod being deleted (the last run broke it) still reports Running and Ready for a second or two: deletionTimestamp tells.
      const [phase, isReady, born, label, ...going] = query(["get", "pod", pod, "-o", 'jsonpath={.status.phase} {.status.conditions[?(@.type=="Ready")].status} {.metadata.creationTimestamp} {.metadata.labels.rv/schema} {.metadata.deletionTimestamp}']).split("\n")[0].split(/[ \t]+/).filter(Boolean);
      if (phase) {
        const age = Math.floor(Date.now() / 1000) - (Math.floor(Date.parse(born ?? "") / 1000) || 0);
        if (phase === "Running" && isReady === "True" && !going.length && label === schema && age < deadline - runTimeout - 120) {
          reuse = true;
        } else {
          console.error(`k3s: pod ${pod} cũ (${phase} ${isReady ?? ""}${going.length ? ", đang xoá" : ""}, ${age}s, schema ${label || "?"}), xoá để dựng lại`);
          ssh(kubectl(["delete", "pod", pod, "--wait=true", "--grace-period=1"]));
        }
      }
    }

    // A reused pod is Running and Ready as of the probe above: no sweep, no image check, no queue.
    if (reuse) {
      created = true; // ours to delete if this run shows it broken
      console.error(`k3s: pod ${pod} (dùng lại), chép mã PR lên`);
    } else {
      // Sweep by age, never by phase alone: a finished pod of a review running right now keeps its log for an hour, and a pod whose
      // creator died before it was scheduled (so the node's deadline never started) goes once it is older than deadline plus queue.
      ssh("bash -s", {
        stdio: ["pipe", "ignore", "ignore"],
        input: `now=$(date +%s)
kubectl -n ${ns} get pods -o jsonpath='{range .items[*]}{.metadata.name} {.metadata.creationTimestamp} {.status.phase}{"\\n"}{end}' | while read -r name created phase; do
  age=$((now - $(date -d "$created" +%s)))
  case "$phase" in
    Failed|Succeeded) [ "$age" -gt 3600 ] || continue ;;
    *) [ "$age" -gt ${deadline + queueWait + 300} ] || continue ;;
  esac
  kubectl -n ${ns} delete pod "$name" --wait=false
done
`,
      });
      // The runner image is local to the node (imagePullPolicy Never), and kubelet's image GC drops unused images when the disk passes 85%: put it back from docker's copy.
      if (!local) ssh(`k3s ctr images ls -q | grep -qx docker.io/library/${image} || { docker image inspect ${image} >/dev/null 2>&1 && docker save ${image} | k3s ctr images import - >/dev/null; }`);
      const values: Record<string, string> = { POD: pod, PR: pr, SCHEMA: schema, REPO: profile, IMAGE: image, MONGO_IMAGE: env.RV_MONGO_IMAGE || "mongo:7.0.11", DEADLINE: String(deadline) };
      const manifest = readFileSync(`${profiles}/${profile}.pod.yaml`, "utf8").replace(/__(POD|PR|SCHEMA|REPO|IMAGE|MONGO_IMAGE|DEADLINE)__/g, (_, key) => values[key]);
      if (ssh(kubectl(["create", "-f", "-"]), { input: manifest, stdio: ["pipe", "ignore", "inherit"] }).status !== 0) abort("ABORT: không tạo được pod trên k3s (kubectl create lỗi)");
      created = true;

      // Queue: Pending is the normal wait for room on the node; a pod that cannot start for another reason is reported at once.
      console.error(`k3s: pod ${pod}, đợi node có chỗ`);
      let waited = 0;
      let evictAt = 5 * poll;
      for (let noted = false; ; ) {
        const phase = query(["get", "pod", pod, "-o", 'jsonpath={.status.phase} {.status.conditions[?(@.type=="Ready")].status} W:{.status.containerStatuses[*].state.waiting.reason} T:{.status.containerStatuses[*].state.terminated.reason}']);
        if (phase.startsWith("Running True")) break;
        if (/^(Failed|Succeeded)/.test(phase)) abort(`ABORT: pod ${pod} dừng khi chưa chạy: ${query(["get", "pod", pod, "-o", "jsonpath={.status.reason} {.status.message}"])}`);
        if (/T:[\s\S]*[A-Za-z]/.test(phase)) {
          console.error(`ABORT: một container của pod ${pod} đã dừng trước khi test chạy (${phase}):`);
          for (const name of query(["get", "pod", pod, "-o", "jsonpath={range .status.containerStatuses[?(@.state.terminated)]}{.name} {end}"]).split(/\s+/).filter(Boolean)) {
            console.error(`--- ${name}`);
            const log = ssh(`${kubectl(["logs", pod, "-c", name, "--tail=15"])} 2>&1`, { stdio: ["ignore", "pipe", "pipe"] });
            console.error(log.out);
          }
          return 125;
        }
        if (/ErrImageNeverPull|InvalidImageName|CreateContainerConfigError/.test(phase)) abort(`ABORT: pod ${pod} không khởi động được (${phase}): image ${image} chưa có trên node, chạy rv build_image ${profile} <checkout>`);
        // Every five polls with no node yet: free one idle pod. A Job in the cluster cannot see the other Jobs' locks, so it frees none.
        if (!local && waited >= evictAt) {
          evictAt = waited + 5 * poll;
          if (!query(["get", "pod", pod, "-o", "jsonpath={.spec.nodeName}"]))
            dropIdle((args) => ssh(kubectl(args), { stdio: ["ignore", "pipe", "ignore"] }), host, env.RV_LOCK_DIR, "[0-9]+", 1);
        }
        if (waited >= queueWait) abort(`ABORT: đợi quá ${queueWait}s mà node vẫn chưa có chỗ cho pod ${pod}`);
        if (waited > 0 && waited % setting("RV_HEAD_CHECK", 60) === 0) headCheck();
        if (!noted && waited >= 20) {
          noted = true;
          console.error(`k3s: vẫn đợi chỗ (${phase}), thời gian đợi không tính vào hạn chạy test`);
        }
        await delay(poll * 1000);
        waited += poll;
      }
      console.error(`k3s: pod sẵn sàng sau ${waited}s, chép mã PR lên`);
    }

    // The whole worktree goes up (the image only holds the dependencies); COPYFILE_DISABLE keeps macOS ._ files out.
    // The image holds the tree it was built from and a kept pod the last tree: everything but the dependencies goes before this tree
    // lands, so a file this tree does not have (a module the PR deleted, a migration only the base has) is not there to import or apply.
    const unpack = `sh -c 'cd ${workdir} && find . -mindepth 1 -maxdepth 1 ! -name .venv -exec rm -rf {} + && tar -xz -o -C ${workdir}'`;
    // gzip: the link to the node is a relay at about 170 KB/s, so the raw 28 MB tree took minutes; gzip brings it to about 6.6 MB.
    const excluded = ["./.git", "./.venv", "./reports", "./node_modules", "__pycache__", ".pytest_cache"].map((path) => `--exclude=${path}`).join(" ");
    const shipped = await supervised("sh", ["-c", `tree=$1; shift; tar -C "$tree" -cz --no-xattrs ${excluded} . | "$@"`, "sh", wt, shell, ...shellArgs, `kubectl -n ${ns} exec -i ${pod} -c runner -- ${unpack}`],
      { detached: true, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, COPYFILE_DISABLE: "1" } }, copyTimeout);
    // 125, not 124: run_pr_tests tries an unusable pod once more, and this one is deleted on the way out.
    if (shipped.killed) abort(`ABORT: chép mã PR vào pod ${pod} quá ${copyTimeout}s (kết nối treo), đã dừng`);
    if (shipped.status !== 0) abort(`ABORT: không chép được mã PR vào pod ${pod}`);

    const piped = async (inputFile: string, output: number | "inherit", line: string, limit: number) => {
      const input = openSync(inputFile, "r");
      try {
        return await supervised(shell, [...shellArgs, line], { stdio: [input, output, output] }, limit);
      } finally {
        closeSync(input);
      }
    };
    if (!reuse) {
      const log = openSync(`${ctl}/setup.out`, "w");
      const setup = await piped(`${profiles}/${profile}.setup.sh`, log, `kubectl -n ${ns} exec -i ${pod} -c runner -- sh -s -- ${pytestStores}`, setupTimeout);
      closeSync(log);
      const tail = (count: number) => console.error(readFileSync(`${ctl}/setup.out`, "utf8").replace(/\n$/, "").split("\n").slice(-count).join("\n"));
      if (setup.killed) {
        tail(20);
        abort(`ABORT: dựng môi trường quá ${setupTimeout}s`, 124);
      }
      if (setup.status !== 0) {
        tail(30);
        abort(`ABORT: dựng môi trường lỗi (exit ${setup.status})`);
      }
    }

    ready = true;
    // The run: from here the clock counts.
    writeFileSync(`${ctl}/run.sh`, `[ ! -f /tmp/rv.env ] || . /tmp/rv.env\n${fullSuite ? "export PYTEST_XDIST_AUTO_NUM_WORKERS=8\n" : ""}cd ${workdir}\nexec 2>&1\n${reuse ? (env.RV_REUSE_PREP ?? "") : ""}${command}\n`);
    console.error(`k3s: chạy test (hạn ${runTimeout}s)`);
    const test = await piped(`${ctl}/run.sh`, "inherit", `kubectl -n ${ns} exec -i ${pod} -c runner -- sh -s`, runTimeout);
    if (test.killed) abort(`ABORT: test chạy quá ${runTimeout}s (không tính thời gian xếp hàng), đã xoá pod ${pod}`, 124);
    return test.status;
  }
}

if (isMain(import.meta)) await mainAsync(main, 125);
