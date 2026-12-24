import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const RV = join(dirname(new URL(import.meta.url).pathname), "..", "..", "review-pipeline", "rv");
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

function rv(home: string, args: string[], extra: Record<string, string> = {}, bin = RV) {
  return spawnSync(bin, args, { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, REVIEW_PIPELINE_HOME: home, ...extra } });
}

const rows = (home: string, ...args: string[]) => JSON.parse(rv(home, ["errors", "--json", ...args]).stdout) as { code: string; class: string; count: number; prs: number; last: number; example: string }[];

test("rv record exits 0 silently and writes the entry", () => {
  const home = tmp("rv-cli-");
  const out = rv(home, ["record", "--message", "pytest_rc=VOID (no rc line)", "--pr", "7", "--step", "05", "--exit", "3", "--component", "tests", "--repo", "swag-server"]);
  assert.equal(out.status, 0);
  assert.equal(out.stdout, "");
  assert.equal(out.stderr, "");
  const [row, ...rest] = rows(home);
  assert.equal(rest.length, 0);
  assert.equal(row.code, "K3S_VOID");
  assert.equal(row.prs, 1);
  assert.equal(rows(home, "--repo", "other").length, 0);
});

test("rv record takes the repo from $REPO without its owner, and survives bad arguments", () => {
  const home = tmp("rv-cli-");
  assert.equal(rv(home, ["record", "--message", "ABORT: x"], { REPO: "swaglive/swag-server" }).status, 0);
  assert.equal(rv(home, ["record", "--no-such-flag"]).status, 0);
  assert.equal(rv(home, ["record", "--message", "bad", "--code", "NOT_A_CODE", "--pr", "abc"]).status, 0);
  assert.equal(rows(home, "--repo", "swag-server")[0].code, "GATE_ABORT");
  assert.ok(rows(home).some((row) => row.code === "UNCLASSIFIED"));
});

test("rv record rejects inherited properties as error codes", () => {
  const home = tmp("rv-cli-");
  for (const code of ["toString", "constructor", "__proto__"]) {
    assert.equal(rv(home, ["record", "--message", "unknown error", "--code", code]).status, 0);
  }
  assert.deepEqual(rows(home).map((row) => [row.code, row.count]), [["UNCLASSIFIED", 3]]);
});

test("rv record exits 0 when the ledger directory cannot be written", () => {
  const file = join(tmp("rv-cli-"), "plain");
  writeFileSync(file, "x");
  const out = rv(join(file, "sub"), ["record", "--message", "boom"]);
  assert.equal(out.status, 0);
  assert.equal(out.stdout, "");
});

test("rv errors prints the top codes first and hides content errors until --all", () => {
  const home = tmp("rv-cli-");
  for (const message of ["pytest_rc=VOID", "pytest_rc=VOID", "ABORT: one"]) rv(home, ["record", "--message", message, "--pr", "1"]);
  rv(home, ["record", "--message", "table not valid", "--code", "GATE_FAIL"]);
  const table = rv(home, ["errors"]).stdout.split("\n").filter(Boolean);
  assert.match(table[0], /^CODE\s+CLASS\s+COUNT\s+PRS\s+LAST\s+EXAMPLE$/);
  assert.match(table[1], /^K3S_VOID\s+infra\s+2\s+1\s+\d{4}-\d\d-\d\d/);
  assert.match(table[2], /^GATE_ABORT/);
  assert.equal(table.length, 3);
  assert.match(rv(home, ["errors", "--all"]).stdout, /GATE_FAIL\s+content/);
});

test("rv errors --since 1h ignores older entries", () => {
  const home = tmp("rv-cli-");
  const old = Math.floor(Date.now() / 1000) - 7200;
  appendFileSync(join(home, "errors.jsonl"), `${JSON.stringify({ ts: old, code: "K3S_VOID", class: "infra", message: "old" })}\n`);
  rv(home, ["record", "--message", "ABORT: new"]);
  assert.deepEqual(rows(home, "--since", "1h").map((row) => row.code), ["GATE_ABORT"]);
  assert.deepEqual(rows(home, "--since", "3h").map((row) => row.code).sort(), ["GATE_ABORT", "K3S_VOID"]);
  assert.deepEqual(rows(home, "--since", String(old + 1)).map((row) => row.code), ["GATE_ABORT"]);
  assert.equal(rv(home, ["errors", "--since", "soon"]).status, 2);
});

test("rv errors --import-events backfills a review checkout and reports 0 on the second run", () => {
  const home = tmp("rv-cli-");
  const checkout = tmp("rv-checkout-");
  const events = (pr: string, name = "events.jsonl") => {
    const dir = join(checkout, "reports", "reviews", "evidence", pr, "gates");
    mkdirSync(dir, { recursive: true });
    return join(dir, name);
  };
  const item = (msg: string) => JSON.stringify({ ts: 1792470729.2, step: "00", state: "done", msg: "", verdict: "fail", items: [{ st: "ABORT", msg }] });
  writeFileSync(events("20152"), `${item("pipeline_status.sh dừng với exit 2: fatal: cannot change to '/x/.worktrees/swag-pr-20152': No such file or directory")}\n`);
  writeFileSync(events("20153"), `${item("pipeline_status.sh dừng với exit 2: fatal: cannot change to '/x/.worktrees/swag-pr-20153': No such file or directory")}\n`);
  writeFileSync(events("18351-state-coverage"), `${item("ABORT ignored: not a PR folder")}\n`);
  assert.match(rv(home, ["errors", "--import-events", checkout, "--repo", "swag-server"]).stdout, /imported 2\b/);
  assert.match(rv(home, ["errors", "--import-events", checkout, "--repo", "swag-server"]).stdout, /imported 0\b/);
  const [row] = rows(home, "--repo", "swag-server");
  assert.deepEqual([row.code, row.count, row.prs], ["WORKTREE_MISSING", 2, 2]);
  assert.equal(rv(home, ["errors", "--import-events", checkout]).status, 2);
});

test("rv runs through a symlink", () => {
  const home = tmp("rv-cli-");
  const link = join(tmp("rv-link-"), "rv");
  symlinkSync(RV, link);
  assert.equal(rv(home, ["record", "--message", "ABORT: via link"], {}, link).status, 0);
  assert.equal(rows(home)[0].code, "GATE_ABORT");
});

test("run by hand, rv takes the repo from the .pipeline-env beside it, and --repo accepts owner/name", () => {
  const home = tmp("rv-cli-env-");
  const tools = tmp("rv-cli-tools-");
  symlinkSync(RV, join(tools, "rv"));
  writeFileSync(join(tools, ".pipeline-env"), "export RV='/x'\nexport REPO='swaglive/swag-server'\n");
  assert.equal(rv(home, ["record", "--message", "ABORT: x"], {}, join(tools, "rv")).status, 0);
  assert.equal(rows(home, "--repo", "swag-server").length, 1);
  assert.equal(rows(home, "--repo", "swaglive/swag-server").length, 1);
});

// An unresolved tools folder holding only the dispatcher, as /review-pr builds it.
function toolsWith(files: Record<string, string>) {
  const tools = tmp("rv-dispatch-");
  symlinkSync(RV, join(tools, "rv"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(tools, name), text);
  return tools;
}

test("rv rejects an unknown command, a path included, with exit 2 and the list of commands", () => {
  for (const name of ["nope", "../gates/check_head", ""]) {
    const out = rv(tmp("rv-cli-"), [name]);
    assert.equal(out.status, 2, name);
    assert.match(out.stderr, /usage: rv <command>/, name);
  }
});

test("a project's own <command>.sh or .py in the tools folder runs instead, keeping arguments, stdin, cwd and exit code", () => {
  const tools = toolsWith({
    "check_head.sh": 'echo "own sh $* $(cat) $(pwd -P)"; exit 7\n',
    "xlsx_rows.py": "import sys\nprint('own py', *sys.argv[1:])\nsys.exit(9)\n",
  });
  const cwd = realpathSync(tmp("rv-cwd-"));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const sh = spawnSync(join(tools, "rv"), ["check_head", "1", "a b"], { cwd, env, input: "piped", encoding: "utf8" });
  assert.deepEqual([sh.status, sh.stdout], [7, `own sh 1 a b piped ${cwd}\n`]);
  const py = spawnSync(join(tools, "rv"), ["xlsx_rows", "2"], { env, encoding: "utf8" });
  assert.deepEqual([py.status, py.stdout], [9, "own py 2\n"]);
});

test("run by hand, a gate loads the .pipeline-env beside rv", () => {
  const tools = toolsWith({ gh: "#!/bin/sh\nexit 1\n" });
  chmodSync(join(tools, "gh"), 0o755);
  const env = { PATH: `${tools}:${process.env.PATH}`, HOME: tmp("rv-home-") };
  const run = () => spawnSync(join(tools, "rv"), ["gate_intake", "1"], { env, encoding: "utf8" });
  assert.match(run().stderr, /set RV/);
  writeFileSync(join(tools, ".pipeline-env"), `export RV='${tools}' HANDBOOK='${join(tools, "rv")}' REPO='o/r' REVIEWER='me'\n`);
  assert.doesNotMatch(run().stderr, /set (RV|REPO|REVIEWER|HANDBOOK)/);
});

test("without node on PATH, rv takes the newest nvm node by version, not by text", () => {
  const home = tmp("rv-cli-");
  const user = tmp("rv-user-");
  for (const version of ["v9.0.0", "v10.0.0"]) mkdirSync(join(user, ".nvm", "versions", "node", version, "bin"), { recursive: true });
  writeFileSync(join(user, ".nvm/versions/node/v9.0.0/bin/node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  symlinkSync(process.execPath, join(user, ".nvm/versions/node/v10.0.0/bin/node"));
  const out = rv(home, ["record", "--message", "ABORT: no node"], { PATH: "/usr/bin:/bin", HOME: user });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(rows(home)[0].code, "GATE_ABORT");
});

test("through a linked tools folder, rv hands on the path as given and imports the code from where rv really is", () => {
  const real = tmp("rv-real-");
  symlinkSync(RV, join(real, "rv"));
  const reviews = join(tmp("rv-project-"), "reports", "reviews");
  mkdirSync(reviews, { recursive: true });
  symlinkSync(real, join(reviews, "tools"));
  const out = spawnSync(join(reviews, "tools", "rv"), ["build_payload", "5"], { env: { PATH: process.env.PATH, HOME: process.env.HOME, POST_DIR: tmp("rv-post-") }, encoding: "utf8" });
  assert.equal(out.status, 1, out.stderr);
  assert.ok(out.stderr.includes(join(reviews, "5.md")), out.stderr);
});
