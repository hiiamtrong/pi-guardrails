import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { extractReviewCandidate, jevVerdict, default: commentGuard } = await import(
  `../../extensions/guard/comment-guard.ts?test=${Date.now()}`
);

const commented = `${"/".repeat(2)} Keep in sync with client_max_body_size in nginx.conf\nexport const MAX_UPLOAD_MB = 25;\n`;

function guard(jev: Record<string, number> | Error, reviewerScript: string) {
  process.env.TYPESAFE_API_KEY = "test-key";
  process.env.TYPESAFE_BASE_URL = "https://jev.test/api";
  let jevCalls = 0;
  globalThis.fetch = (async () => {
    jevCalls += 1;
    if (jev instanceof Error) throw jev;
    const answers = Object.fromEntries(Object.entries(jev).map(([id, noul]) => [id, { type: "noul", noul }]));
    return new Response(JSON.stringify({ answers }));
  }) as typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), "comment-guard-"));
  const reviewer = join(dir, "reviewer");
  writeFileSync(reviewer, `#!/bin/sh\n${reviewerScript}\n`);
  chmodSync(reviewer, 0o755);
  process.env.PI_COMMENT_REVIEWER_EXECUTABLE = reviewer;
  const config = join(dir, "comment-guard.json");
  process.env.PI_COMMENT_GUARD_CONFIG = config;
  let handler: (event: unknown, ctx: unknown) => Promise<{ block: true; reason: string } | undefined>;
  commentGuard({ on: (_event: string, h: typeof handler) => (handler = h) });
  return {
    write: (content: string) => handler({ toolName: "write", input: { path: "src/upload.ts", content } }, { cwd: dir }),
    jevCalls: () => jevCalls,
    dir,
    allow: (projectAllowlist: unknown) => writeFileSync(config, JSON.stringify({ projectAllowlist })),
    writeAt: (path: string, cwd = dir) =>
      handler({ toolName: "write", input: { path, content: commented } }, { cwd }),
  };
}

const CONFIDENT_REJECT = { documentsWhy: 0.1, restatesCode: 0.9, unverifiedSuppression: 0 };
const CONFIDENT_APPROVE = { documentsWhy: 0.9, restatesCode: 0.1, unverifiedSuppression: 0 };
const UNSURE = { documentsWhy: 0.5, restatesCode: 0.3, unverifiedSuppression: 0.1 };

test("Jev decides confident cases without running the Pi reviewer", async () => {
  const rejected = await guard(CONFIDENT_REJECT, "echo APPROVE").write(commented);
  assert.equal(rejected?.block, true);
  assert.match(rejected?.reason ?? "", /rejected this change: REJECT\nJev: documentsWhy=0\.10, restatesCode=0\.90/);

  assert.equal(await guard(CONFIDENT_APPROVE, "exit 1").write(commented), undefined);
});

test("falls back to the Pi reviewer when Jev fails or is unsure", async () => {
  assert.equal(await guard(new Error("network down"), "echo APPROVE").write(commented), undefined);

  const rejected = await guard(UNSURE, "echo REJECT; echo restates the code").write(commented);
  assert.match(rejected?.reason ?? "", /rejected this change: REJECT\nrestates the code/);
});

test("blocks the write when neither Jev nor the Pi reviewer can run", async () => {
  const blocked = await guard(new Error("network down"), "exit 3").write(commented);
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /could not run; refusing to add unreviewed comments: .*exit code 3/);
});

test("empty writes and edits need no review", async () => {
  assert.equal(extractReviewCandidate({ toolName: "write", input: { path: "src/a.ts", content: "" } }), undefined);
  assert.equal(extractReviewCandidate({ toolName: "edit", input: { path: "src/a.ts", edits: [] } }), undefined);

  const empty = guard(CONFIDENT_REJECT, "exit 1");
  assert.equal(await empty.write(""), undefined);
  assert.equal(empty.jevCalls(), 0);
});

test("Jev decides only confident cases and defers the rest to the Pi reviewer", () => {
  const verdict = (documentsWhy: number, restatesCode = 0, unverifiedSuppression = 0) =>
    jevVerdict({ documentsWhy, restatesCode, unverifiedSuppression });

  assert.equal(verdict(0.9), "APPROVE");
  assert.equal(verdict(0.6, 0.4, 0.2), "APPROVE");
  assert.equal(verdict(0.59), undefined);
  assert.equal(verdict(0.9, 0.41), undefined);
  assert.equal(verdict(0.9, 0, 0.21), undefined);
  assert.equal(verdict(0.1), "REJECT");
  assert.equal(verdict(0.2), "REJECT");
  assert.equal(verdict(0.9, 0.8), "REJECT");
  assert.equal(verdict(0.9, 0, 0.8), "REJECT");
});

test("sends new code comments to the reviewer", () => {
  for (const newText of [
    "// Return early when the user is inactive\nreturn;\n",
    "const value = 1; // Verified compatibility rationale\n",
    "value = 1  # Verified compatibility rationale\n",
  ]) {
    const candidate = extractReviewCandidate({
      toolName: "edit",
      input: {
        path: newText.startsWith("value =") ? "example.py" : "src/handler.ts",
        edits: [{ newText }],
      },
    });
    assert.match(candidate ?? "", /(?:inactive|rationale)/);
  }
});

test("sends SQL comments to the reviewer", () => {
  const candidate = extractReviewCandidate({
    toolName: "edit",
    input: {
      path: "query.sql",
      edits: [{ newText: "SELECT 1; -- Verified compatibility rationale\n" }],
    },
  });
  assert.match(candidate ?? "", /compatibility rationale/);
});

test("detects comments after regular expressions containing quotes", () => {
  const slash = String.fromCharCode(47);
  for (const expression of [
    "/'/",
    `/['"]/`,
    "() => /'/",
    "typeof /'/",
    "if (ok) /'/",
    "for await (const value of values) /'/",
  ]) {
    const candidate = extractReviewCandidate({
      toolName: "edit",
      input: {
        path: "src/handler.ts",
        edits: [
          {
            newText: `const re = ${expression}; ${slash}${slash} it's required\n`,
          },
        ],
      },
    });
    assert.match(candidate ?? "", /required/);
  }
});

test("detects comments after C++ raw strings", () => {
  const slash = String.fromCharCode(47);
  const candidate = extractReviewCandidate({
    toolName: "edit",
    input: {
      path: "sample.cpp",
      edits: [
        {
          newText: `auto text = R"(foo")"; ${slash}${slash} it's required\n`,
        },
      ],
    },
  });
  assert.match(candidate ?? "", /required/);
});

test("detects comments after Rust raw strings", () => {
  const slash = String.fromCharCode(47);
  const candidate = extractReviewCandidate({
    toolName: "edit",
    input: {
      path: "sample.rs",
      edits: [
        {
          newText: `let text = r${String.fromCharCode(35)}"foo""${String.fromCharCode(35)}; ${slash}${slash} it's required\n`,
        },
      ],
    },
  });
  assert.match(candidate ?? "", /required/);
});

test("line comments terminate quote scanning", () => {
  const hash = String.fromCharCode(35);
  for (const [path, content, expected] of [
    ["example.py", `value=1${hash} don't\n${hash} KEEP_PY`, "KEEP_PY"],
    ["query.sql", "SELECT 1; -- don't\n-- KEEP_SQL", "KEEP_SQL"],
    ["script.sh", `echo ok;${hash} KEEP_SHELL`, "KEEP_SHELL"],
  ]) {
    const candidate = extractReviewCandidate({
      toolName: "write",
      input: { path, content },
    });
    assert.match(candidate ?? "", new RegExp(expected));
  }
});

test("detects comments inside template interpolations", () => {
  const slash = String.fromCharCode(47);
  const candidate = extractReviewCandidate({
    toolName: "write",
    input: {
      path: "src/template.ts",
      content: [
        "const value = `${input",
        `${slash}${slash} rationale`,
        "}`;",
      ].join("\n"),
    },
  });
  assert.match(candidate ?? "", /rationale/);
});

test("sends complete multiline block comments to the reviewer", () => {
  const slash = String.fromCharCode(47);
  const star = String.fromCharCode(42);
  const candidate = extractReviewCandidate({
    toolName: "edit",
    input: {
      path: "src/handler.ts",
      edits: [
        {
          newText: `${slash}${star}${star}\n ${star} rationale\n ${star}${slash}\n`,
        },
      ],
    },
  });
  assert.match(candidate ?? "", /rationale/);

  const chained = extractReviewCandidate({
    toolName: "edit",
    input: {
      path: "src/handler.ts",
      edits: [
        {
          newText: `${slash}${star} done ${star}${slash} ${slash}${star}\n ${star} KEEP_SECOND_BLOCK\n ${star}${slash}\n`,
        },
      ],
    },
  });
  assert.match(chained ?? "", /KEEP_SECOND_BLOCK/);

  for (const path of ["sample.rs", "sample.swift"]) {
    const nested = extractReviewCandidate({
      toolName: "edit",
      input: {
        path,
        edits: [
          {
            newText: `${slash}${star} outer\n ${slash}${star} inner ${star}${slash}\n KEEP_NESTED_BLOCK\n ${star}${slash}\n`,
          },
        ],
      },
    });
    assert.match(nested ?? "", /KEEP_NESTED_BLOCK/);
  }
});

test("sends type suppressions and future annotations to the reviewer", () => {
  for (const newText of [
    "from __future__ import annotations\n",
    "from package import dependency  # type: ignore[import-not-found]\n",
    "// eslint-disable-next-line no-explicit-any\n",
  ]) {
    assert.ok(
      extractReviewCandidate({
        toolName: "edit",
        input: { path: "swag/example.py", edits: [{ newText }] },
      }),
    );
  }
});

test("ignores changes without comments and documentation files", () => {
  const hash = String.fromCharCode(35);
  const slash = String.fromCharCode(47);
  for (const [path, newText] of [
    ["src/value.ts", "const value = 1;\n"],
    [
      "src/value.ts",
      `export const MAX_INDEX_BYTES = 25 ${String.fromCharCode(42)} 1024;\n`,
    ],
    ["src/value.ts", `const heading = "value ${hash} heading";\n`],
    ["src/value.ts", `const text = "value ${slash}${slash} text";\n`],
    [
      "src/value.ts",
      `const area =\n  width\n  ${String.fromCharCode(42)} height;\n`,
    ],
    ["example.py", `value = 8 ${slash}${slash} 2\n`],
    ["sample.c", `${hash}include <stdio.h>\n`],
    ["sample.cpp", `auto text = R"(value ${slash}${slash} text)";\n`],
    ["sample.rs", `let text = r${hash}"value ${slash}${slash} text"${hash};\n`],
    ["script.sh", `printf '%s' 'value ${hash} text'\n`],
    ["query.sql", "SELECT '--not a comment';\n"],
    [
      "src/value.ts",
      ["const text = `", `value ${slash}${slash} text`, "`;"].join("\n"),
    ],
    [
      "example.py",
      [`text = ${'"'.repeat(3)}`, `${hash} text`, '"'.repeat(3)].join("\n"),
    ],
    ["script.sh", ["printf '%s' '", `${hash} text`, "'"].join("\n")],
  ]) {
    assert.equal(
      extractReviewCandidate({
        toolName: "edit",
        input: { path, edits: [{ newText }] },
      }),
      undefined,
    );
  }
  assert.equal(
    extractReviewCandidate({
      toolName: "write",
      input: {
        path: "script.sh",
        content: `${String.fromCharCode(42)}'/files?'${String.fromCharCode(42)}) echo ok ;;\n`,
      },
    }),
    undefined,
  );
  assert.equal(
    extractReviewCandidate({
      toolName: "write",
      input: { path: "README.md", content: "# Heading\n" },
    }),
    undefined,
  );
});

test("preserves comments after oversized context lines", () => {
  const marker = String.fromCharCode(47).repeat(2);
  const candidate = extractReviewCandidate({
    toolName: "write",
    input: {
      path: "src/large.ts",
      content: `${"x".repeat(20_000)}\n${marker} KEEP_FIRST\n${"y".repeat(20_000)}\n${marker} KEEP_SECOND\n`,
    },
  });
  assert.match(candidate ?? "", /KEEP_FIRST/);
  assert.match(candidate ?? "", /KEEP_SECOND/);
  assert.ok((candidate?.length ?? 0) < 6_000);

  const sameLine = extractReviewCandidate({
    toolName: "write",
    input: {
      path: "src/same-line.ts",
      content: `${"z".repeat(6_000)} ${marker} KEEP_LATE_COMMENT\n`,
    },
  });
  assert.match(sameLine ?? "", /KEEP_LATE_COMMENT/);
});

test("sends only nearby context from large files", () => {
  const candidate = extractReviewCandidate({
    toolName: "write",
    input: {
      path: "src/large.ts",
      content: `${"const value = 1;\n".repeat(5_000)}// Verified compatibility rationale\nreturn value;\n`,
    },
  });
  assert.match(candidate ?? "", /compatibility rationale/);
  assert.ok((candidate?.length ?? 0) < 1_000);
});

test("skips review only for files inside an allowlisted project", async () => {
  const g = guard(CONFIDENT_REJECT, "exit 1");
  const project = join(g.dir, "project");
  mkdirSync(project);
  mkdirSync(join(g.dir, "outside"));
  symlinkSync(join(g.dir, "outside"), join(project, "link"));
  g.allow([project]);

  assert.equal(await g.writeAt("src/new/a.ts", project), undefined);
  assert.equal(await g.writeAt(join(project, "a.ts")), undefined);
  assert.equal(await g.writeAt("@project/a.ts"), undefined);
  assert.equal(g.jevCalls(), 0);

  for (const path of ["project-other/a.ts", "project/../a.ts", "project/link/a.ts", "a.ts"])
    assert.equal((await g.writeAt(path))?.block, true, path);
  assert.equal((await g.writeAt("~/a.ts", project))?.block, true);
});

test("an allowlisted project covers its linked git worktrees", async () => {
  const g = guard(CONFIDENT_REJECT, "exit 1");
  const project = join(g.dir, "project");
  const worktree = join(g.dir, "worktree");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { stdio: "ignore" });
  git("init", project);
  git("-C", project, "commit", "--allow-empty", "-m", "init");
  git("-C", project, "worktree", "add", worktree);

  assert.equal((await g.writeAt("src/a.ts", worktree))?.block, true);
  g.allow([project]);
  assert.equal(await g.writeAt("src/a.ts", worktree), undefined);
});

test("keeps reviewing when the allowlist is unusable", async () => {
  const g = guard(CONFIDENT_REJECT, "exit 1");
  for (const entries of ["not-an-array", [".", "", 1]]) {
    g.allow(entries);
    assert.equal((await g.writeAt("a.ts"))?.block, true, JSON.stringify(entries));
  }
});
