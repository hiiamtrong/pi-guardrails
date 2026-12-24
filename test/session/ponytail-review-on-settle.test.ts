import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const {
  isReviewableEdit,
  isReviewTarget,
  parseFindingsBlock,
  repoKey,
  openFindingsDb,
  default: ponytailReviewOnSettle,
} =
  await import(
    `../../extensions/session/ponytail-review-on-settle.ts?test=${Date.now()}`
  );
const { MAX_STATE_CHARS } = await import(`../../extensions/shared/jev.ts?test=${Date.now()}`);
const { agentRoot } = await import("../../packages/claude-memory/memory.ts");

// The gate walks up looking for `.git`, so these fixtures are real directories.
const project = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const bare = mkdtempSync(join(tmpdir(), "ponytail-no-repo-"));
// Each setup gets its own agent directory so the findings database never touches
// the real ~/.pi/agent and tests stay isolated.
const agentDirs: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
test.afterEach(() => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});
process.on("exit", () => {
  rmSync(bare, { recursive: true, force: true });
  for (const dir of agentDirs) rmSync(dir, { recursive: true, force: true });
});
// On Linux tmpdir() is /tmp, which the scratch rule already rejects, so the no-.git
// check can only be told apart where the temp directory is somewhere else (macOS).
const bareProvesNoRepo = !/(?:^|\/)tmp\//.test(`${bare}/`);
const REVIEW = /^\/skill:ponytail-review End your reply .*recap/;

const reviewed = (sent: string[]) => {
  assert.equal(sent.length, 1, "exactly one follow-up");
  assert.match(sent[0], REVIEW);
};

test("flags write/edit calls on code files", () => {
  assert.equal(
    isReviewableEdit({ toolName: "write", input: { path: "src/foo.ts" } }),
    "src/foo.ts",
  );
  assert.equal(
    isReviewableEdit({ toolName: "edit", input: { path: "swag/foo.py" } }),
    "swag/foo.py",
  );
});

test("ignores non-code files and non-write/edit tools", () => {
  assert.equal(
    isReviewableEdit({ toolName: "write", input: { path: "README.md" } }),
    undefined,
  );
  assert.equal(
    isReviewableEdit({ toolName: "read", input: { path: "src/foo.ts" } }),
    undefined,
  );
  assert.equal(isReviewableEdit({ toolName: "write", input: {} }), undefined);
});

test("tolerates events with a missing input, a missing path, or null edit entries", async () => {
  assert.equal(isReviewableEdit({ toolName: "write" }), undefined);
  assert.equal(isReviewableEdit({ toolName: "edit", input: undefined }), undefined);
  assert.equal(isReviewableEdit({ toolName: "edit", input: { path: null } }), undefined);
  assert.equal(isReviewableEdit({ toolName: undefined, input: { path: "a.ts" } }), undefined);

  const { sent, states, handlers } = setup(0.1);
  handlers.tool_call({
    toolName: "edit",
    input: { path: "a.ts", edits: [null, { oldText: "a" }, { newText: "b" }] },
  });
  await handlers.agent_settled({ aborted: false });
  assert.deepEqual(states, [
    {
      edits: [
        { path: "a.ts", before: "a", after: "" },
        { path: "a.ts", before: "", after: "b" },
      ],
    },
  ]);
  reviewed(sent);

  const empty = setup(0.1);
  empty.handlers.tool_call({ toolName: "edit", input: { path: "a.ts" } });
  await empty.handlers.agent_settled({ aborted: false });
  assert.deepEqual(empty.sent, []);
  assert.deepEqual(empty.states, []);
});

test("counts code in any git tree and skips scratch, dependency and report directories", () => {
  const source = join(project, "extensions", "session", "whoami.ts");
  assert.equal(isReviewTarget(source, project), true);
  assert.equal(isReviewTarget("extensions/session/whoami.ts", project), true);
  // Same file, session opened elsewhere: another repo's code is still reviewed.
  assert.equal(isReviewTarget(source, bare), true);
  assert.equal(isReviewTarget("/tmp/rv/19528/probe.py", project), false);
  assert.equal(isReviewTarget("/Users/x/proj/reports/reviews/evidence/19528/probe.py", project), false);
  assert.equal(isReviewTarget("/Users/x/proj/node_modules/x/index.js", project), false);
  assert.equal(isReviewTarget(join(project, "reports", "Report.ts"), project), true);
  assert.equal(isReviewTarget(join(project, "reports", "reviews", "probe.py"), project), false);
  assert.equal(isReviewTarget(join(project, "dist", "build.js"), project), true);
  // The home directory can itself be a git repo (dotfiles); scratch files under it do not count.
  assert.equal(isReviewTarget(join(homedir(), "ponytail-no-such-dir", "x.ts"), project), false);
  // ...except the pi config, which is edited by hand but is not a repository.
  assert.equal(isReviewTarget(join(agentRoot(), "extensions", "limits.ts"), project), true);
  assert.equal(isReviewTarget(join(agentRoot(), "npm", "node_modules", "x", "index.js"), project), false);
  assert.equal(isReviewTarget(`${agentRoot()}x/limits.ts`, project), false);
  const configured = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(homedir(), "ponytail-other-agent");
  try {
    assert.equal(isReviewTarget(join(homedir(), "ponytail-other-agent", "extensions", "x.ts"), project), true);
    assert.equal(isReviewTarget(join(homedir(), ".pi", "agent", "extensions", "x.ts"), project), false);
  } finally {
    if (configured === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = configured;
  }
  if (bareProvesNoRepo) assert.equal(isReviewTarget(join(bare, "src", "foo.ts"), project), false);

  assert.equal(
    isReviewableEdit({ toolName: "write", input: { path: "/tmp/rv/probe.py" } }, project),
    undefined,
  );
  assert.equal(
    isReviewableEdit({ toolName: "edit", input: { path: "extensions/session/whoami.ts" } }, project),
    "extensions/session/whoami.ts",
  );
});

test("does not review a turn whose code edits were all scratch or outside any repo", async () => {
  const { sent, handlers } = setup(0.1);
  const cwd = project;
  handlers.tool_call(
    { toolName: "write", input: { path: "/tmp/rv/19528/probe.py", content: "x" } },
    { cwd },
  );
  handlers.tool_call(
    {
      toolName: "edit",
      input: {
        path: "/repo/project/reports/reviews/evidence/19528/run.sh",
        edits: [{ oldText: "a", newText: "b" }],
      },
    },
    { cwd },
  );
  await handlers.agent_settled({ aborted: false });
  assert.deepEqual(sent, []);
});

function setup(trivial: number | Error) {
  process.env.TYPESAFE_API_KEY = "test-key";
  process.env.TYPESAFE_BASE_URL = "https://jev.test/api";
  const agentDir = mkdtempSync(join(tmpdir(), "ponytail-agent-"));
  agentDirs.push(agentDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const states: unknown[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    if (trivial instanceof Error) throw trivial;
    states.push(JSON.parse(init.body as string).state);
    return new Response(
      JSON.stringify({ answers: { trivial: { type: "noul", noul: trivial } } }),
    );
  }) as typeof fetch;

  const sent: string[] = [];
  const options: unknown[] = [];
  const handlers: Record<
    string,
    (event?: unknown, ctx?: unknown) => unknown
  > = {};
  const commands: Record<
    string,
    { description: string; handler: (args: string, ctx: unknown) => Promise<void> }
  > = {};
  ponytailReviewOnSettle({
    on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
      handlers[event] = handler;
    },
    sendUserMessage: (text: string, option: unknown) => {
      sent.push(text);
      options.push(option);
    },
    registerCommand: (
      name: string,
      command: { description: string; handler: (args: string, ctx: unknown) => Promise<void> },
    ) => {
      commands[name] = command;
    },
  });
  return { sent, options, states, handlers, commands };
}

const editCtx = (sessionId = "sess-1") => ({
  cwd: project,
  ui: { setStatus: () => {}, notify: () => {} },
  sessionManager: { getSessionId: () => sessionId },
});

const findingsReply = (json: string) => ({
  message: {
    role: "assistant",
    content: [
      { type: "text", text: `Verdict: fix 1 first.\n\`\`\`findings\n${json}\n\`\`\`` },
    ],
  },
});

test("sends ponytail-review exactly once on settle after a non-trivial code edit, and stays silent when nothing was touched", async () => {
  const { sent, options, states, handlers } = setup(0.1);

  await handlers.agent_settled({ aborted: false });
  assert.deepEqual(sent, []);

  handlers.tool_call({
    toolName: "edit",
    input: {
      path: "src/foo.ts",
      edits: [{ oldText: "new Foo()", newText: "class Factory {}" }],
    },
  });
  handlers.tool_call({
    toolName: "write",
    input: { path: "src/bar.ts", content: "export {}" },
  });
  await handlers.agent_settled({ aborted: false });
  reviewed(sent);
  assert.deepEqual(options, [
    { deliverAs: "followUp", expandPromptTemplates: true },
  ]);
  assert.deepEqual(states, [
    {
      edits: [
        { path: "src/foo.ts", before: "new Foo()", after: "class Factory {}" },
        { path: "src/bar.ts", after: "export {}" },
      ],
    },
  ]);

  await handlers.agent_settled({ aborted: false });
  reviewed(sent);
});
test("skips ponytail-review when Jev is confident the change is trivial", async () => {
  const { sent, handlers } = setup(0.95);
  handlers.tool_call({
    toolName: "write",
    input: { path: "src/foo.ts", content: "const x = 1;" },
  });
  await handlers.agent_settled({ aborted: false });
  assert.deepEqual(sent, []);
});

test("still reviews when Jev fails or the change is too large to send", async () => {
  const failing = setup(new Error("network down"));
  failing.handlers.tool_call({ toolName: "write", input: { path: "a.ts", content: "x" } });
  await failing.handlers.agent_settled({ aborted: false });
  reviewed(failing.sent);

  const large = setup(0.99);
  large.handlers.tool_call({
    toolName: "write",
    input: { path: "a.ts", content: "x".repeat(70_000) },
  });
  await large.handlers.agent_settled({ aborted: false });
  reviewed(large.sent);
  assert.deepEqual(large.states, []);
});

test("skips the review at exactly the Jev threshold and still asks Jev at exactly the size limit", async () => {
  const atThreshold = setup(0.8);
  atThreshold.handlers.tool_call({
    toolName: "write",
    input: { path: "a.ts", content: "const x = 1;" },
  });
  await atThreshold.handlers.agent_settled({ aborted: false });
  assert.deepEqual(atThreshold.sent, []);
  assert.equal(atThreshold.states.length, 1);

  // JSON.stringify of the edit adds `[{"path":"a.ts","after":""}]`, so the padding lands exactly on the limit.
  const padding = MAX_STATE_CHARS - JSON.stringify([{ path: "a.ts", after: "" }]).length;
  const atLimit = setup(0.1);
  atLimit.handlers.tool_call({
    toolName: "write",
    input: { path: "a.ts", content: "x".repeat(padding) },
  });
  await atLimit.handlers.agent_settled({ aborted: false });
  assert.equal(atLimit.states.length, 1, "exactly at the limit still goes to Jev");
  reviewed(atLimit.sent);

  const overLimit = setup(0.1);
  overLimit.handlers.tool_call({
    toolName: "write",
    input: { path: "a.ts", content: "x".repeat(padding + 1) },
  });
  await overLimit.handlers.agent_settled({ aborted: false });
  assert.deepEqual(overLimit.states, [], "one character over the limit skips Jev");
  reviewed(overLimit.sent);
});

test("does not review after an aborted run, then reviews the queued edits on the next settle", async () => {
  const { sent, handlers } = setup(0.1);
  handlers.tool_call({ toolName: "write", input: { path: "a.ts", content: "x" } });
  await handlers.agent_settled({ aborted: true });
  assert.deepEqual(sent, []);
  await handlers.agent_settled({ aborted: false });
  reviewed(sent);
});

test("parseFindingsBlock reads the tagged block and drops malformed items", () => {
  const block = (body: string) => `verdict\n\`\`\`findings\n${body}\n\`\`\``;
  assert.deepEqual(
    parseFindingsBlock(block('{"findings":[{"id":"F1","status":"fixed"},{"id":"F2","status":"still-open"}]}')),
    [{ id: "F1", status: "fixed" }, { id: "F2", status: "still-open" }],
  );
  assert.deepEqual(
    parseFindingsBlock(block('{"findings":[{"severity":"Must fix","title":"t","loc":"a.ts:1","status":"open"}]}')),
    [{ severity: "Must fix", title: "t", loc: "a.ts:1", status: "open" }],
  );
  // Unknown status, bad id shape, and a new item without severity or title are dropped.
  assert.deepEqual(
    parseFindingsBlock(block('{"findings":[{"id":"F9","status":"done"},{"id":"x","status":"open","severity":"Must fix","title":"t"},{"status":"open"},{"id":"F3","status":"wontfix"}]}')),
    [{ id: "F3", status: "wontfix" }],
  );
  assert.equal(parseFindingsBlock("no block here"), undefined);
  assert.equal(parseFindingsBlock(block("{not json")), undefined);
});

test("repoKey maps an edit to its repository root, the pi agent root, or the file itself", () => {
  assert.equal(repoKey("src/foo.ts", project), project);
  const agentDir = mkdtempSync(join(tmpdir(), "ponytail-agent-key-"));
  agentDirs.push(agentDir);
  const configured = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    assert.equal(repoKey(join(agentDir, "extensions", "x.ts")), agentDir);
  } finally {
    process.env.PI_CODING_AGENT_DIR = configured;
  }
  assert.equal(repoKey(join(bare, "x.py")), join(bare, "x.py"));
});

test("stores review findings, lists them in the next review, and closes them when fixed", async () => {
  const { sent, handlers, commands } = setup(0.1);
  const statuses: Array<[string, string | undefined]> = [];
  const ctx = {
    cwd: project,
    ui: { setStatus: (key: string, text: string | undefined) => statuses.push([key, text]), notify: () => {} },
    sessionManager: { getSessionId: () => "sess-1" },
  };

  handlers.tool_call({
    toolName: "edit",
    input: { path: "src/foo.ts", edits: [{ oldText: "a", newText: "class B {}" }] },
  }, ctx);
  await handlers.agent_settled({ aborted: false });
  reviewed(sent);
  assert.match(sent[0], /fenced block tagged `findings`/);

  await handlers.message_end(findingsReply(
    '{"findings":[{"severity":"Must fix","title":"Gate 02 aborts on bash 3.2","loc":"pipeline_status.sh:46","status":"open"}]}',
  ), ctx);
  assert.deepEqual(statuses.at(-1), ["ponytail-findings", "findings: 1 open"]);

  handlers.tool_call({
    toolName: "edit",
    input: { path: "src/bar.ts", edits: [{ oldText: "b", newText: "class C {}" }] },
  }, ctx);
  await handlers.agent_settled({ aborted: false });
  assert.equal(sent.length, 2);
  assert.match(sent[1], /F1 \[Must fix\] Gate 02 aborts on bash 3\.2 \(pipeline_status\.sh:46\)/);

  await handlers.message_end(findingsReply(
    '{"findings":[{"id":"F1","status":"fixed"},{"severity":"Should fix","title":"Symlinked tools folder","status":"open"}]}',
  ), ctx);

  const notes: string[] = [];
  const cmdCtx = {
    cwd: project,
    ui: { notify: (text: string) => notes.push(text) },
    sessionManager: { getSessionId: () => "sess-1" },
  };
  await commands.findings.handler("", cmdCtx);
  const listing = notes.join("\n");
  assert.match(listing, /F1 \[Must fix\] fixed \(round 1, closed 2\)/);
  assert.match(listing, /F2 \[Should fix\] open \(round 2\)/);

  await commands.findings.handler("resolve F2", cmdCtx);
  await commands.findings.handler("", cmdCtx);
  assert.match(notes.join("\n"), /F2 \[Should fix\] fixed \(round 2, closed 2\)/);

  await commands.findings.handler("reopen F1", cmdCtx);
  await commands.findings.handler("", cmdCtx);
  assert.match(notes.join("\n"), /F1 \[Must fix\] open \(round 1\)/);
});

test("ignores a malformed findings block without corrupting the ledger", async () => {
  const { handlers } = setup(0.1);
  const ctx = editCtx();
  handlers.tool_call({
    toolName: "edit",
    input: { path: "src/foo.ts", edits: [{ oldText: "a", newText: "class B {}" }] },
  }, ctx);
  await handlers.agent_settled({ aborted: false });

  await handlers.message_end(findingsReply("{not json"), ctx);
  // A non-assistant message and a block without findings must not fail either.
  await handlers.message_end({ message: { role: "user", content: "```findings\n{}\n```" } }, ctx);
  await handlers.message_end(findingsReply('{"findings":42}'), ctx);
  // A non-string loc would throw on bind; the parser must drop it instead.
  await handlers.message_end(findingsReply('{"findings":[{"severity":"Must fix","title":"t","loc":{"a":1},"status":"open"}]}'), ctx);

  const db = openFindingsDb();
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM findings").get() as { n: number };
    assert.equal(row.n, 0);
  } finally {
    db.close();
  }
});

test("two database handles on one findings file see each other's writes", () => {
  setup(0.1);
  const a = openFindingsDb();
  const b = openFindingsDb();
  try {
    a.prepare(
      "INSERT INTO findings (repo, session_id, severity, title, status, opened_round, opened_at) VALUES (?, 's', 'Must fix', 't', 'open', 1, 0)",
    ).run("r");
    // node:sqlite rows have a null prototype; compare plain objects.
    const rows = b
      .prepare("SELECT title FROM findings")
      .all()
      .map((row: Record<string, unknown>) => ({ ...row }));
    assert.deepEqual(rows, [{ title: "t" }]);
  } finally {
    a.close();
    b.close();
  }
});

test("/findings lists every repository with --all and rejects ids outside a repository", async () => {
  const { commands } = setup(0.1);
  const notes: Array<[string, string]> = [];
  const cmdCtx = {
    cwd: bare,
    ui: { notify: (text: string, level: string) => notes.push([text, level]) },
    sessionManager: { getSessionId: () => "sess-1" },
  };
  await commands.findings.handler("resolve F1", cmdCtx);
  assert.deepEqual(notes.at(-1), ["Not inside a git repository.", "error"]);
  await commands.findings.handler("resolve Fx", { ...cmdCtx, cwd: project });
  assert.match(notes.at(-1)![0], /Usage: \/findings resolve/);
  // The UPDATE is repo-scoped, so an id that belongs to another repository is a miss here.
  await commands.findings.handler("resolve F99", { ...cmdCtx, cwd: project });
  assert.deepEqual(notes.at(-1), ["0 finding(s) resolved.", "info"]);

  const db = openFindingsDb();
  try {
    db.prepare(
      "INSERT INTO findings (repo, session_id, severity, title, status, opened_round, opened_at) VALUES (?, ?, 'Must fix', ?, 'open', 1, 0)",
    ).run(project, "sess-1", "one");
    db.prepare(
      "INSERT INTO findings (repo, session_id, severity, title, status, opened_round, opened_at) VALUES (?, ?, 'Should fix', ?, 'open', 1, 0)",
    ).run(join(bare, "other"), "sess-2", "two");
  } finally {
    db.close();
  }

  await commands.findings.handler("--all", cmdCtx);
  const listing = notes.at(-1)![0];
  assert.match(listing, /one/);
  assert.match(listing, new RegExp(`other-repo|${bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("a repeated new finding is stored once, and a repeated id lands on its last status", async () => {
	const { handlers } = setup(0.1);
	const ctx = editCtx();
	const review = async () => {
		handlers.tool_call({
			toolName: "edit",
			input: { path: "src/foo.ts", edits: [{ oldText: "a", newText: "class B {}" }] },
		}, ctx);
		await handlers.agent_settled({ aborted: false });
	};

	await review();
	await handlers.message_end(findingsReply(
		'{"findings":[{"severity":"Must fix","title":"dup","status":"open"},{"severity":"Must fix","title":"dup","status":"open"}]}',
	), ctx);

	// The same new finding reported again in a later round: still one row.
	await review();
	await handlers.message_end(findingsReply(
		'{"findings":[{"severity":"Must fix","title":"dup","status":"open"}]}',
	), ctx);

	// The same id twice in one block: the last status wins.
	await review();
	await handlers.message_end(findingsReply(
		'{"findings":[{"id":"F1","status":"fixed"},{"id":"F1","status":"still-open"}]}',
	), ctx);

	const db = openFindingsDb();
	try {
		const rows = db.prepare("SELECT title, status, closed_round FROM findings ORDER BY id").all()
			.map((row: Record<string, unknown>) => ({ ...row }));
		assert.deepEqual(rows, [{ title: "dup", status: "open", closed_round: null }]);
	} finally {
		db.close();
	}
});

test("overlapping reviews record each reply under its own round", async () => {
	const { handlers } = setup(0.1);
	const ctx = editCtx();
	const edit = {
		toolName: "edit",
		input: { path: "src/foo.ts", edits: [{ oldText: "a", newText: "class B {}" }] },
	};
	handlers.tool_call(edit, ctx);
	await handlers.agent_settled({ aborted: false });
	handlers.tool_call(edit, ctx);
	await handlers.agent_settled({ aborted: false });

	await handlers.message_end(findingsReply(
		'{"findings":[{"severity":"Must fix","title":"first","status":"open"}]}',
	), ctx);
	await handlers.message_end(findingsReply(
		'{"findings":[{"id":"F1","status":"fixed"}]}',
	), ctx);

	const db = openFindingsDb();
	try {
		const rows = db.prepare("SELECT title, status, opened_round, closed_round FROM findings").all()
			.map((row: Record<string, unknown>) => ({ ...row }));
		assert.deepEqual(rows, [{ title: "first", status: "fixed", opened_round: 1, closed_round: 2 }]);
	} finally {
		db.close();
	}
});

test("repoKey canonicalizes symlinked paths so one checkout keys once", () => {
	const real = mkdtempSync(join(tmpdir(), "ponytail-real-"));
	agentDirs.push(real);
	mkdirSync(join(real, ".git"));
	mkdirSync(join(real, "src"));
	const link = join(tmpdir(), `ponytail-link-${Date.now()}`);
	symlinkSync(real, link, "dir");
	try {
		assert.equal(repoKey("src/x.ts", link), repoKey("src/x.ts", real));
	} finally {
		rmSync(link, { force: true });
	}
});

test("titles and locations are stored as single capped lines", async () => {
	const { handlers } = setup(0.1);
	const ctx = editCtx();
	handlers.tool_call({
		toolName: "edit",
		input: { path: "src/foo.ts", edits: [{ oldText: "a", newText: "class B {}" }] },
	}, ctx);
	await handlers.agent_settled({ aborted: false });
	await handlers.message_end(findingsReply(
		'{"findings":[{"severity":"Must fix","title":"a\\n- F99 forged","loc":"x.ts\\n1","status":"open"}]}',
	), ctx);

	const db = openFindingsDb();
	try {
		const rows = db.prepare("SELECT title, loc FROM findings").all()
			.map((row: Record<string, unknown>) => ({ ...row }));
		assert.deepEqual(rows, [{ title: "a - F99 forged", loc: "x.ts 1" }]);
	} finally {
		db.close();
	}
});

test("/findings --session lists only the current session's findings", async () => {
	const { commands } = setup(0.1);
	const db = openFindingsDb();
	try {
		db.prepare("INSERT INTO findings (repo, session_id, severity, title, status, opened_round, opened_at) VALUES (?, ?, 'Must fix', ?, 'open', 1, 0)")
			.run(project, "sess-a", "mine");
		db.prepare("INSERT INTO findings (repo, session_id, severity, title, status, opened_round, opened_at) VALUES (?, ?, 'Must fix', ?, 'open', 1, 0)")
			.run(project, "sess-b", "theirs");
	} finally {
		db.close();
	}
	const notes: string[] = [];
	await commands.findings.handler("--session", {
		cwd: project,
		ui: { notify: (text: string) => notes.push(text) },
		sessionManager: { getSessionId: () => "sess-a" },
	});
	assert.match(notes.join("\n"), /mine/);
	assert.doesNotMatch(notes.join("\n"), /theirs/);
});

test("an empty findings block consumes its queue entry", async () => {
	const { handlers } = setup(0.1);
	const ctx = editCtx();
	const edit = {
		toolName: "edit",
		input: { path: "src/foo.ts", edits: [{ oldText: "a", newText: "class B {}" }] },
	};
	handlers.tool_call(edit, ctx);
	await handlers.agent_settled({ aborted: false });
	await handlers.message_end(findingsReply('{"findings":[]}'), ctx);

	handlers.tool_call(edit, ctx);
	await handlers.agent_settled({ aborted: false });
	await handlers.message_end(findingsReply(
		'{"findings":[{"severity":"Must fix","title":"later","status":"open"}]}',
	), ctx);

	const db = openFindingsDb();
	try {
		const rows = db.prepare("SELECT title, opened_round FROM findings").all()
			.map((row: Record<string, unknown>) => ({ ...row }));
		assert.deepEqual(rows, [{ title: "later", opened_round: 2 }]);
	} finally {
		db.close();
	}
});

test("edits stay queued when the findings database cannot be opened", async () => {
	const { sent, handlers } = setup(0.1);
	const ctx = editCtx();
	handlers.tool_call({
		toolName: "edit",
		input: { path: "src/foo.ts", edits: [{ oldText: "a", newText: "class B {}" }] },
	}, ctx);

	const real = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `ponytail-missing-${Date.now()}`);
	await handlers.agent_settled({ aborted: false });
	assert.equal(sent.length, 0);
	process.env.PI_CODING_AGENT_DIR = real;

	// The edits were re-queued, so the next settle reviews them without new edits.
	await handlers.agent_settled({ aborted: false });
	assert.equal(sent.length, 1);
});

test("a findings block followed by prose does not consume a queue entry", async () => {
	const { handlers } = setup(0.1);
	const ctx = editCtx();
	handlers.tool_call({
		toolName: "edit",
		input: { path: "src/foo.ts", edits: [{ oldText: "a", newText: "class B {}" }] },
	}, ctx);
	await handlers.agent_settled({ aborted: false });

	await handlers.message_end({
		message: {
			role: "assistant",
			content: [{ type: "text", text: 'Block:\n```findings\n{"findings":[]}\n```\nNow verifying.' }],
		},
	}, ctx);

	await handlers.message_end(findingsReply(
		'{"findings":[{"severity":"Must fix","title":"real","status":"open"}]}',
	), ctx);

	const db = openFindingsDb();
	try {
		const rows = db.prepare("SELECT title, opened_round FROM findings").all()
			.map((row: Record<string, unknown>) => ({ ...row }));
		assert.deepEqual(rows, [{ title: "real", opened_round: 1 }]);
	} finally {
		db.close();
	}
});
