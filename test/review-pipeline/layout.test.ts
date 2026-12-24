import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const repoRoot = join(dirname(new URL(import.meta.url).pathname), "..", "..");

// Files that are sourced, imported or filled in and copied, never run by name.
const LIBRARIES = new Set(["review-pipeline/ts_bridge.py", "review-pipeline/post_guard.template.sh"]);

test("rv is the one command: executable, with a shebang, and no launcher script beside it", () => {
  const listing = execFileSync("git", ["ls-files", "-s", "review-pipeline"], { cwd: repoRoot, encoding: "utf8" });
  const entries = listing.split("\n").filter(Boolean).map((line) => line.split(/\s+/));
  const launchers = entries.map(([, , , path]) => path).filter((path) =>
    /\.(sh|py)$/.test(path) && !path.split("/").pop()!.startsWith("test_") && !path.startsWith("review-pipeline/k3s/profiles/") && !LIBRARIES.has(path));
  assert.deepEqual(launchers, []);
  assert.equal(entries.find(([, , , path]) => path === "review-pipeline/rv")?.[0], "100755");
  assert.ok(readFileSync(join(repoRoot, "review-pipeline/rv"), "utf8").startsWith("#!"));
});

// Older Node has no import.meta.main: an entry guarded by it exits 0 without running, which a caller reads as a pass.
test("an entry point runs through a link and never depends on import.meta.main", () => {
  const src = join(repoRoot, "review-pipeline/src");
  const guarded = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts") && readFileSync(join(src, name), "utf8").includes("if (import.meta.main"));
  assert.deepEqual(guarded, []);

  const dir = mkdtempSync(join(tmpdir(), "rv-main-"));
  try {
    symlinkSync(join(src, "gates/local_paths.ts"), join(dir, "local_paths.ts"));
    const done = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(dir, "local_paths.ts")], { encoding: "utf8" });
    assert.equal(done.status, 2, done.stdout + done.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
