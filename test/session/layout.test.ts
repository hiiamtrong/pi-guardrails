import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { engineDir } from "../../extensions/review-pipeline/review-pipeline.ts";

const repoRoot = join(import.meta.dirname, "..", "..");

test("every extension package.json registers exists", () => {
  const { pi } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  assert.ok(pi.extensions.length > 0);
  assert.deepEqual(pi.extensions.filter((path: string) => !existsSync(join(repoRoot, path))), []);
});

test("without an override the review extension finds the engine in this repository", () => {
  const saved = process.env.REVIEW_PIPELINE_ENGINE;
  delete process.env.REVIEW_PIPELINE_ENGINE;
  try {
    assert.ok(existsSync(join(engineDir(), "rv")), engineDir());
  } finally {
    if (saved !== undefined) process.env.REVIEW_PIPELINE_ENGINE = saved;
  }
});

// Links, not files that re-export: Pi loads one real path once, so a second file would register the extension twice.
test("the paths that settings and installed hooks name are links to the moved files", () => {
  const real = (path: string) => realpathSync(join(repoRoot, "extensions", path));
  assert.equal(real("secret-guard.ts"), real("guard/secret-guard.ts"));
  assert.equal(real("auto-router.ts"), real("session/auto-router.ts"));
  assert.equal(real("worktree-bootstrap-hook.mjs"), real("worktree/worktree-bootstrap-hook.mjs"));
  const run = spawnSync(process.execPath, [join(repoRoot, "extensions", "worktree-bootstrap-hook.mjs"), "--sync-back", "--dry-run"], { cwd: "/", encoding: "utf8" });
  assert.match(run.stdout + run.stderr, /^worktree-bootstrap: /);
});
