import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { agentRoot, realpathOrResolve } from "../../packages/claude-memory/memory.ts";
import { editsOf } from "../shared/edits.ts";
import { askNoul, MAX_STATE_CHARS } from "../shared/jev.ts";

type ExtensionAPI = {
	on: (
		event: "tool_call" | "agent_settled" | "message_end" | "session_start",
		handler: (event: unknown, ctx?: unknown) => unknown,
	) => void;
	sendUserMessage: (
		text: string,
		options?: { deliverAs?: "followUp"; expandPromptTemplates?: boolean },
	) => void;
	registerCommand: (
		name: string,
		options: { description: string; handler: (args: string, ctx: unknown) => Promise<void> },
	) => void;
};

type ToolCallEvent = {
	toolName?: unknown;
	input?: { path?: unknown; content?: unknown; edits?: unknown };
};
type MessageEndEvent = {
	message?: { role?: unknown; content?: unknown };
};
type Edit = { path: string; before?: string; after: string };

const CODE_FILE =
	/\.(?:c|cc|cpp|cs|cxx|go|h|hpp|hxx|java|js|jsx|mjs|php|py|rb|rs|sh|sql|swift|ts|tsx)$/i;
// Probe scripts and dependency trees are not the change under review: the review
// pipeline writes its probes into reports/reviews and /tmp.
const SCRATCH_DIR =
	/(?:^|\/)(?:node_modules|\.git|backups|coverage|evidence|reports\/reviews|tmp|vendor)\//;
const RECAP =
	"End your reply with a two or three line recap of the answer you gave before this review, so the user does not have to scroll up to read it again.";
const TRIVIAL =
	"Each edit in `edits` only changes wording, names, formatting, or literal values between `before` and `after`, without adding or changing any logic, condition, operator, or control flow, and without flipping a boolean or default flag or lowering a security setting such as a hash cost, key size, token expiry, or permission";

// Not `cwd`: a session opened in one repo still edits code in another checkout, and
// that work needs the same review. The home directory is skipped because it can be a
// dotfiles repo, which would make every scratch file under it look tracked.
function insideGitTree(path: string): boolean {
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		if (dir !== homedir() && existsSync(`${dir}/.git`)) return true;
		if (dirname(dir) === dir) return false;
	}
}

// The pi config holds extensions the user maintains, but it is not a repository of
// its own and sits under the home directory that insideGitTree skips.
function insidePiAgent(path: string): boolean {
	return path.startsWith(`${agentRoot()}/`);
}

export function isReviewTarget(path: string, cwd: string): boolean {
	const absolute = resolve(cwd, path);
	return !SCRATCH_DIR.test(absolute) && (insidePiAgent(absolute) || insideGitTree(absolute));
}

export function isReviewableEdit(
	event: ToolCallEvent,
	cwd?: string,
): string | undefined {
	if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
	const path = event.input?.path;
	if (typeof path !== "string" || !CODE_FILE.test(path)) return undefined;
	if (cwd && !isReviewTarget(path, cwd)) return undefined;
	return path;
}

function toEdits(path: string, event: ToolCallEvent): Edit[] {
	const { content } = event.input ?? {};
	if (typeof content === "string") return [{ path, after: content }];
	return editsOf(event.input).map((edit) => ({
		path,
		before: String(edit.oldText ?? ""),
		after: String(edit.newText ?? ""),
	}));
}

export async function isTrivial(edits: Edit[]): Promise<boolean> {
	if (JSON.stringify(edits).length > MAX_STATE_CHARS) return false;
	try {
		const { trivial } = await askNoul({ edits }, { trivial: TRIVIAL });
		return trivial >= 0.8;
	} catch {
		return false;
	}
}

const DB_FILE = "ponytail-findings.sqlite3";
const STATUS_KEY = "ponytail-findings";
const FINDINGS_FENCE = /^```findings[^\n]*\n([\s\S]*?)^```/m;
const FINDINGS_INSTRUCTION =
	"After the recap, add one fenced block tagged `findings` holding only JSON, no prose inside: " +
	'{"findings":[{"id":"F3","status":"fixed"},{"status":"open","severity":"Should fix","title":"short title","loc":"path/to/file.ts:12"}]}. ' +
	'Keep every finding listed above exactly once with the same id: status "fixed" when this change resolves it, "still-open" when it does not, "wontfix" when it is declined. ' +
	'New findings omit id and use severity "Must fix", "Should fix" or "Nice to have". ' +
	'If there is nothing to report, output {"findings": []}.';

// A listed finding carries its id; a new finding must carry severity and title.
type FindingItem =
	| { id: string; status: string; loc?: string }
	| { id?: undefined; status: string; severity: string; title: string; loc?: string };

type FindingRow = {
	repo?: string;
	id: number;
	severity: string;
	title: string;
	loc: string | null;
	status: string;
	opened_round: number;
	closed_round: number | null;
};

// Walk up from a directory looking for the repository root, skipping the home
// directory the same way insideGitTree does, so edits under agentRoot (which sits
// under home and is not its own repository) key under agentRoot instead of home.
function repoRootOf(start: string): string | undefined {
	for (let dir = realpathOrResolve(start); ; dir = dirname(dir)) {
		if (dir !== homedir() && existsSync(join(dir, ".git"))) return dir;
		if (dir === dirname(dir)) return undefined;
	}
}

export function repoKey(path: string, cwd?: string): string {
	const absolute = resolve(cwd ?? process.cwd(), path);
	return (
		repoRootOf(dirname(absolute)) ??
		(insidePiAgent(absolute) ? agentRoot() : absolute)
	);
}

// The repository of a session directory, with the same pi-agent fallback as repoKey,
// so findings stored for hand-edited extensions under the agent directory stay listable.
function repoKeyForCwd(cwd: string): string | undefined {
	const absolute = resolve(cwd);
	return repoRootOf(absolute) ?? (insidePiAgent(absolute) || absolute === agentRoot() ? agentRoot() : undefined);
}

export function openFindingsDb(): DatabaseSync {
	const db = new DatabaseSync(join(agentRoot(), DB_FILE));
	db.exec(`
		PRAGMA busy_timeout = 5000;
		PRAGMA journal_mode = WAL;
		CREATE TABLE IF NOT EXISTS findings (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			repo TEXT NOT NULL,
			session_id TEXT NOT NULL,
			severity TEXT NOT NULL,
			title TEXT NOT NULL,
			loc TEXT,
			status TEXT NOT NULL,
			opened_round INTEGER NOT NULL,
			closed_round INTEGER,
			opened_at INTEGER NOT NULL,
			closed_at INTEGER
		);
		CREATE TABLE IF NOT EXISTS rounds (repo TEXT PRIMARY KEY, round INTEGER NOT NULL);
	`);
	return db;
}

function nextRound(db: DatabaseSync, repo: string): number {
	return (db.prepare(
		"INSERT INTO rounds (repo, round) VALUES (?, 1) ON CONFLICT(repo) DO UPDATE SET round = round + 1 RETURNING round",
	).get(repo) as { round: number }).round;
}

export function parseFindingsBlock(text: string): FindingItem[] | undefined {
	const match = FINDINGS_FENCE.exec(text);
	if (!match) return undefined;
	// The instruction puts the block last. Prose after it means this message is
	// narrating the format, not reporting the verdict, so it must not match.
	if (text.slice(match.index + match[0].length).trim() !== "") return undefined;
	let data: unknown;
	try {
		data = JSON.parse(match[1]);
	} catch {
		return undefined;
	}
	const items = (data as { findings?: unknown })?.findings;
	if (!Array.isArray(items)) return undefined;
	return items.filter((item): item is FindingItem => {
		if (typeof item !== "object" || item === null) return false;
		const entry = item as Record<string, unknown>;
		if (typeof entry.status !== "string" || !["fixed", "still-open", "wontfix", "open"].includes(entry.status)) return false;
		if (entry.id !== undefined) return typeof entry.id === "string" && /^F\d+$/.test(entry.id);
		return typeof entry.title === "string" && typeof entry.severity === "string"
			&& (entry.loc === undefined || typeof entry.loc === "string");
	});
}

// Titles come from model output: collapse newlines and cap the length so one
// finding cannot forge list bullets or bloat every later review request.
const cleanFinding = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 200);

function setFindingStatus(db: DatabaseSync, repo: string, id: number, status: string, round: number | null): number {
	if (status === "open") {
		return Number(db.prepare("UPDATE findings SET status = 'open', closed_round = NULL, closed_at = NULL WHERE repo = ? AND id = ?")
			.run(repo, id).changes);
	}
	return Number(db.prepare("UPDATE findings SET status = ?, closed_round = ?, closed_at = ? WHERE repo = ? AND id = ?")
		.run(status, round, Date.now(), repo, id).changes);
}

function applyFindings(db: DatabaseSync, repo: string, sessionId: string, round: number, items: FindingItem[]): void {
	// One block applies atomically: a mid-loop failure must not close findings
	// while silently losing the rest.
	db.exec("BEGIN IMMEDIATE");
	try {
		for (const item of items) {
			if (item.id !== undefined) {
				const closing = item.status === "fixed" || item.status === "wontfix";
				setFindingStatus(db, repo, Number(item.id.slice(1)), closing ? item.status : "open", round);
			} else {
				// The reviewer may repeat the same new finding within a block or in a later
				// round. Only open rows suppress, because a closed row with the same title
				// can be a genuinely new finding at the same place.
				const severity = cleanFinding(item.severity);
				const title = cleanFinding(item.title);
				const loc = item.loc === undefined ? null : cleanFinding(item.loc);
				const dup = db.prepare(
					"SELECT 1 FROM findings WHERE repo = ? AND severity = ? AND title = ? AND loc IS ? AND status = 'open'",
				).get(repo, severity, title, loc);
				if (dup) continue;
				db.prepare(
					"INSERT INTO findings (repo, session_id, severity, title, loc, status, opened_round, opened_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)",
				).run(repo, sessionId, severity, title, loc, round, Date.now());
			}
		}
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

function setStatus(ctx: unknown, repo: string): void {
	const ui = (ctx as { ui?: { setStatus?: (key: string, text: string | undefined) => void } } | undefined)?.ui;
	if (!ui?.setStatus) return;
	const db = openFindingsDb();
	try {
		const row = db.prepare("SELECT COUNT(*) AS open FROM findings WHERE repo = ? AND status = 'open'").get(repo) as { open: number };
		ui.setStatus(STATUS_KEY, row.open > 0 ? `findings: ${row.open} open` : undefined);
	} finally {
		db.close();
	}
}

function formatFinding(row: FindingRow): string {
	const rounds = row.status === "open"
		? `round ${row.opened_round}`
		: `round ${row.opened_round}, closed ${row.closed_round ?? "-"}`;
	const where = row.repo ? `${row.repo}: ` : "";
	return `F${row.id} [${row.severity}] ${row.status} (${rounds}) ${where}${row.title}${row.loc ? ` (${row.loc})` : ""}`;
}

export default function (pi: ExtensionAPI): void {
	// Each queued edit keeps the repository of the file it touched, so the review
	// message and the findings block are keyed to the right repository even when
	// one turn edits files in two checkouts.
	const edits: Array<{ edit: Edit; repo: string }> = [];
	// One entry per sent review, in send order: reviewer replies arrive in that
	// order, so the first valid findings block belongs to the first entry.
	const pending: Array<{ repo: string; round: number }> = [];

	pi.on("tool_call", (event, ctx) => {
		const cwd = (ctx as { cwd?: string } | undefined)?.cwd;
		const path = isReviewableEdit(event as ToolCallEvent, cwd);
		if (!path) return;
		for (const edit of toEdits(path, event as ToolCallEvent)) {
			edits.push({ edit, repo: repoKey(path, cwd) });
		}
	});

	pi.on("message_end", (event, ctx) => {
		if (pending.length === 0) return;
		const message = (event as MessageEndEvent).message;
		if (message?.role !== "assistant") return;
		const content = message.content;
		const text = typeof content === "string"
			? content
			: (content as Array<{ type?: unknown; text?: unknown }>)
				.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
				.join("");
		const items = parseFindingsBlock(text);
		if (!items) return;
		const entry = pending.shift();
		if (!entry) return;
		const sessionId = (ctx as { sessionManager?: { getSessionId?: () => string } } | undefined)
			?.sessionManager?.getSessionId?.() ?? "";
		const db = openFindingsDb();
		try {
			applyFindings(db, entry.repo, sessionId, entry.round, items);
		} finally {
			db.close();
		}
		setStatus(ctx, entry.repo);
	});

	// ponytail: agent_end can fire mid-retry/before compaction-resume; agent_settled
	// is pi's documented once-per-run "no further automatic continuation" signal.
	pi.on("agent_settled", async (event) => {
		// An aborted run (Escape) means the user took over; the edits stay queued for the next settle.
		if ((event as { aborted: boolean }).aborted || edits.length === 0) return;
		// The Jev call can outlast idle time, so a new user turn may already be streaming.
		const queued = edits.splice(0);
		if (await isTrivial(queued.map((entry) => entry.edit))) return;
		const repo = queued[0].repo;
		let round: number;
		let listed: string;
		try {
			const db = openFindingsDb();
			try {
				round = nextRound(db, repo);
				const rows = db.prepare(
					"SELECT id, severity, title, loc FROM findings WHERE repo = ? AND status = 'open' ORDER BY id",
				).all(repo) as Array<{ id: number; severity: string; title: string; loc: string | null }>;
				listed = rows.length
					? `Open findings for this repo:\n${rows.map((row) => `- F${row.id} [${row.severity}] ${row.title}${row.loc ? ` (${row.loc})` : ""}`).join("\n")}\n`
					: "";
			} finally {
				db.close();
			}
		} catch {
			// The ledger may be unavailable (locked database, missing agent directory).
			// Keep the edits queued so the next settle retries instead of dropping them.
			edits.unshift(...queued);
			return;
		}
		pending.push({ repo, round });
		pi.sendUserMessage(`/skill:ponytail-review ${RECAP}\n${listed}${FINDINGS_INSTRUCTION}`, {
			deliverAs: "followUp",
			expandPromptTemplates: true,
		});
	});

	pi.on("session_start", (_event, ctx) => {
		const cwd = (ctx as { cwd?: string } | undefined)?.cwd;
		const root = cwd ? repoKeyForCwd(cwd) : undefined;
		if (root) setStatus(ctx, root);
	});

	pi.registerCommand("findings", {
		description: "List ponytail review findings; resolve or reopen them",
		handler: async (args, ctx) => {
			const command = ctx as {
				cwd?: string;
				ui?: { notify: (text: string, level: string) => void };
				sessionManager?: { getSessionId?: () => string };
			};
			const [sub = "", ...rest] = args.trim().split(/\s+/);
			const db = openFindingsDb();
			try {
				if (sub === "resolve" || sub === "reopen") {
					const repo = repoKeyForCwd(command.cwd ?? process.cwd());
					if (!repo) return command.ui?.notify("Not inside a git repository.", "error");
					const ids = rest
						.map((id) => /^F(\d+)$/.exec(id)?.[1])
						.filter((id): id is string => id !== undefined);
					if (!ids.length) return command.ui?.notify("Usage: /findings resolve F2 F3, /findings reopen F2", "error");
					const round = (db.prepare("SELECT round FROM rounds WHERE repo = ?").get(repo) as { round?: number } | undefined)?.round ?? null;
					let changed = 0;
					for (const id of ids) {
						changed += setFindingStatus(db, repo, Number(id), sub === "resolve" ? "fixed" : "open", round);
					}
					command.ui?.notify(`${changed} finding(s) ${sub === "resolve" ? "resolved" : "reopened"}.`, "info");
					return;
				}
				let rows: FindingRow[];
				if (sub === "--all") {
					rows = db.prepare(
						"SELECT repo, id, severity, title, loc, status, opened_round, closed_round FROM findings ORDER BY repo, id",
					).all() as FindingRow[];
				} else {
					const repo = repoKeyForCwd(command.cwd ?? process.cwd());
					if (!repo) return command.ui?.notify("Not inside a git repository. Use /findings --all.", "error");
					let sql = "SELECT id, severity, title, loc, status, opened_round, closed_round FROM findings WHERE repo = ?";
					const params: string[] = [repo];
					if (sub === "--session") {
						sql += " AND session_id = ?";
						params.push(command.sessionManager?.getSessionId?.() ?? "");
					}
					sql += " ORDER BY status = 'open' DESC, id";
					rows = db.prepare(sql).all(...params) as FindingRow[];
				}
				command.ui?.notify(rows.length ? rows.map(formatFinding).join("\n") : "No findings recorded.", "info");
			} finally {
				db.close();
			}
		},
	});
}