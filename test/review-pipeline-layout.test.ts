import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const repoRoot = join(dirname(new URL(import.meta.url).pathname), "..");

// Files that are sourced, imported or filled in and copied, never run by name.
const LIBRARIES = new Set(["review-pipeline/agent/lib.sh", "review-pipeline/triggers_config.py", "review-pipeline/ts_bridge.py", "review-pipeline/post_guard.template.sh"]);

test("every script an agent calls directly has a shebang and is executable", () => {
  const listing = execFileSync("git", ["ls-files", "-s", "review-pipeline"], { cwd: repoRoot, encoding: "utf8" });
  const problems: string[] = [];
  for (const line of listing.split("\n").filter(Boolean)) {
    const [mode, , , path] = line.split(/\s+/);
    const name = path.split("/").pop()!;
    if (!/\.(sh|py)$/.test(path) || name.startsWith("test_") || path.startsWith("review-pipeline/k3s/profiles/") || LIBRARIES.has(path)) continue;
    if (!readFileSync(join(repoRoot, path), "utf8").startsWith("#!")) problems.push(`${path}: no shebang`);
    if (mode !== "100755") problems.push(`${path}: mode ${mode}, want 100755`);
  }
  assert.deepEqual(problems, []);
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
