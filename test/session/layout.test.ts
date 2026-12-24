import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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

test("the paths that settings and installed hooks name still lead to the moved files", async () => {
  for (const [old, moved] of [["secret-guard", "guard/secret-guard"], ["auto-router", "session/auto-router"]]) {
    assert.equal((await import(`../../extensions/${old}.ts`)).default, (await import(`../../extensions/${moved}.ts`)).default);
  }
  const hook = join(repoRoot, "extensions", "worktree-bootstrap-hook.mjs");
  const run = spawnSync(process.execPath, [hook, "--sync-back", "--dry-run"], { cwd: "/", encoding: "utf8" });
  assert.match(run.stdout + run.stderr, /^worktree-bootstrap: /);
});
