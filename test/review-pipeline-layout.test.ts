import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

const repoRoot = join(dirname(new URL(import.meta.url).pathname), "..");

// Files that are sourced, imported or filled in and copied, never run by name.
const LIBRARIES = new Set(["review-pipeline/agent/lib.sh", "review-pipeline/triggers_config.py", "review-pipeline/post_guard.template.sh"]);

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
