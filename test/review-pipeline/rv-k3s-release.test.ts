import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

// A fake ssh that answers the kubectl lines: a new pod stays Pending until some other pod has been deleted.
// Finished pods ($FAKE/dead) are listed unless the command filters them out, as kubectl does.
const SSH = `#!/bin/sh
for line; do :; done
case $line in
  "bash -s") cat >/dev/null ;;
  *"metadata.creationTimestamp}"*) ;;
  *"get pods"*--field-selector=*Failed*Succeeded*) cat "$FAKE/pods" ;;
  *"get pods"*) cat "$FAKE/dead" "$FAKE/pods" ;;
  *"delete pod"*) echo "$line" >> "$FAKE/deleted" ;;
  *"spec.nodeName"*) ;;
  *"waiting.reason"*) if [ -s "$FAKE/deleted" ]; then echo "Running True W: T:"; else echo "Pending W: T:"; fi ;;
  *"create -f"*|*" exec "*) cat >/dev/null ;;
esac
`;

const DEAD_PID = "999999999";

function fake(t: TestContext, pods: string[], dead: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "k3s-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "ssh"), SSH);
  chmodSync(join(dir, "ssh"), 0o755);
  writeFileSync(join(dir, "pods"), `${pods.join("\n")}\n`);
  writeFileSync(join(dir, "dead"), dead.map((name) => `${name}\n`).join(""));
  // What a caller inside the cluster runs instead of ssh.
  writeFileSync(join(dir, "kubectl"), '#!/bin/sh\nexec "$FAKE/ssh" "$*"\n');
  chmodSync(join(dir, "kubectl"), 0o755);
  const k3s = join(dir, "k3s");
  mkdirSync(join(k3s, "profiles"), { recursive: true });
  for (const [name, body] of [["p.conf", "RV_IMAGE=img\nRV_WORKDIR=/srv\n"], ["p.pod.yaml", "name: __POD__\n"], ["p.setup.sh", "true\n"]]) writeFileSync(join(k3s, "profiles", name!), body!);
  mkdirSync(join(dir, "tree"));
  const rvK3s = (argv: string[], target = "me@node", host = "me", extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", resolve("review-pipeline/src/runner/rv_k3s.ts"), k3s, ...argv], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE: dir, TMPDIR: dir, RV_LOCK_DIR: dir, K3S_SSH: target, RV_HOST: host, RV_POLL: "0.05", RV_QUEUE_WAIT: "10", RV_BIN: "true", RV_SCHEMA_DIRS: "", ...extra },
    });
  const hold = (tree: string, pid: string) => symlinkSync(pid, join(dir, `rv-k3s-keep-${tree}`));
  const deleted = () => (existsSync(join(dir, "deleted")) ? [...readFileSync(join(dir, "deleted"), "utf8").matchAll(/delete pod (rv-[a-z0-9-]+)/g)].map((m) => m[1]) : []);
  return { dir, rvK3s, hold, deleted };
}

test("release deletes only the PR's kept pods of this machine that no run holds", (t) => {
  const f = fake(t, ["rv-p-9-me-keep", "rv-p-9-me-r3-0123abcd-keep", "rv-p-9-me-mut-0123abcd-keep", "rv-p-90-me-keep", "rv-p-9-other-keep", "rv-p-9-abc123"]);
  f.hold("p-9-me-r3-0123abcd", String(process.pid));
  f.hold("p-9-me-mut-0123abcd", DEAD_PID);
  assert.equal(f.rvK3s(["release", "9"]).status, 0);
  assert.deepEqual(f.deleted(), ["rv-p-9-me-keep", "rv-p-9-me-mut-0123abcd-keep"]);
});

test("a long host name is hashed, so a machine that shares its first letters keeps its pods", (t) => {
  const tag = createHash("sha256").update("reviewer-one").digest("hex").slice(0, 4);
  const f = fake(t, [`rv-p-9-rev-${tag}-keep`, "rv-p-9-reviewer-keep"]);
  assert.equal(f.rvK3s(["release", "9"], "me@node", "reviewer-one").status, 0);
  assert.deepEqual(f.deleted(), [`rv-p-9-rev-${tag}-keep`]);
});

test("release does nothing from inside the cluster, where other jobs' locks cannot be seen", (t) => {
  const f = fake(t, ["rv-p-9-me-keep"]);
  assert.equal(f.rvK3s(["release", "9"], "local").status, 0);
  assert.deepEqual(f.deleted(), []);
});

test("a run waiting for room frees one idle kept pod, not a busy one and not its own", (t) => {
  const f = fake(t, ["rv-p-7-me-keep", "rv-p-8-me-keep", "rv-p-10-me-keep", "rv-p-11-me-keep"]);
  f.hold("p-8-me", String(process.pid));
  const done = f.rvK3s(["run", "p", "7", join(f.dir, "tree"), "true"]);
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(f.deleted(), ["rv-p-10-me-keep"]);
});

test("a run waiting for room leaves finished pods, which hold no CPU and still have their log", (t) => {
  const f = fake(t, ["rv-p-10-me-keep"], ["rv-p-5-me-keep", "rv-p-6-me-keep"]);
  const done = f.rvK3s(["run", "p", "7", join(f.dir, "tree"), "true"]);
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(f.deleted(), ["rv-p-10-me-keep"]);
});

test("a run waiting for room inside the cluster deletes no other job's pod", (t) => {
  const f = fake(t, ["rv-p-10-me-keep"]);
  const done = f.rvK3s(["run", "p", "7", join(f.dir, "tree"), "true"], "local", "me", { RV_QUEUE_WAIT: "1" });
  assert.equal(done.status, 125, done.stderr);
  // Only its own pod, which never got ready.
  assert.deepEqual(f.deleted(), ["rv-p-7-me-keep"]);
});

test("a stale lock that another process is taking over is left to it, pod and all", (t) => {
  const f = fake(t, ["rv-p-9-me-keep"]);
  f.hold("p-9-me", DEAD_PID);
  f.hold(`p-9-me.takeover-${DEAD_PID}`, String(process.pid));
  assert.equal(f.rvK3s(["release", "9"]).status, 0);
  assert.deepEqual(f.deleted(), []);
});
