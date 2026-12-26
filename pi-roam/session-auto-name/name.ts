// The pure part, grown from pi-guardrails' extensions/session/session-auto-name.ts.
export const MAX_NAME_LENGTH = 60;

export const SYSTEM_PROMPT = `You keep the title of a coding-agent session accurate over its whole life.
You get the current title (or "none"), earlier titles, the stored session goal (or "none"), the user's requests (oldest first) and the assistant's last reply.
Answer exactly two lines:
GOAL: <one sentence: what the session as a whole is about>
TITLE: <KEEP, or a new title of max ${MAX_NAME_LENGTH} characters>

GOAL rules:
- It is the product, feature, pull request, ticket or problem the session works on, not the current step.
- Keep the stored goal and only sharpen it. Steps inside the same work (fix, test, review, commit, deploy, a side question, a UI detail) never change it.
- Replace it only when the user clearly moved to unrelated work and stayed there for several requests; one question, or one about how a part should work, never does. If the work widened, cover both.
- When research or questions turn into building something, the goal becomes the thing built.

TITLE rules:
- Name the GOAL, shaped "<subject>: <main work>": the product, PR or ticket first, then the one or two main areas of work. Good: "Shopfront: thanh toán và giỏ hàng", "Review PR #512: retry webhook". A session with no product or ticket is "<action> <specific subject>".
- The work must say what about the subject. Never a bare "improve", "fix", "cải thiện", "sửa" or "phát triển" plus the product name; never a list of features without the product.
- A session that builds a product is named after the product, not after its latest file or screen.
- "Project folder" is only a hint. A folder that names the product gives the subject, written as people say it ("secret-santa-web" is "Secret Santa"). Ignore a general folder (research, tools, work, tmp, a home folder) and one the requests are not about: take the subject from the requests.
- KEEP only if the current title already has this shape and names the goal.
- Take identifiers from the input, never invent one. Skip opaque ids, hashes, file paths and branch names.
- No question, no trailing period, no quotes.

Write GOAL and TITLE in the language the user writes in (Vietnamese requests give a Vietnamese goal and title); keep technical terms and identifiers as written.`;

/** The name Pi Roam gives a session from its first message (plugins/sessions/naming.ts `nameFrom`). */
export function firstMessageName(said: string): string {
	const words = said.replace(/[\s\p{Cc}]+/gu, " ").trim();
	if (words.length <= 100) return words;
	const end = /[\uD800-\uDBFF]/.test(words[99] ?? "") ? 99 : 100;
	return words.slice(0, end).trimEnd();
}

const PATH = /(?:~|\/(?:var|Users|home|tmp|private))\/\S+/g;
/** Inputs a harness or another extension writes under the user's role. */
const NOT_A_REQUEST = /^(Auto router:|End your reply with|\[review-pipeline|\[test-gaps\])/;

/** A request as the model reads it: no file paths; "" for one that is not the user's. */
export function requestOf(said: string): string {
	const text = said.trim();
	return NOT_A_REQUEST.test(text) ? "" : text.replace(PATH, "[file]").replace(/\s+/g, " ");
}

/** The requests the model sees: all the way through while there is no goal yet, then the first and the latest. */
export function sampleOf(requests: readonly string[], goal: string): string[] {
	if (requests.length <= 12) return [...requests];
	const latest = requests.slice(-4);
	if (goal) return [requests[0] as string, ...latest];
	const middle = requests.slice(0, -4);
	const step = middle.length / 8;
	return [...Array.from({ length: 8 }, (_, i) => middle[Math.floor(i * step)] as string), ...latest];
}

export function promptOf(
	current: string,
	earlier: readonly string[],
	goal: string,
	requests: readonly string[],
	reply: string,
	folder = "",
): string {
	const shown = sampleOf(requests, goal).map((text) => `- ${text.slice(0, 300)}`);
	return [
		// A first-message name that is mostly a path says nothing: ask for a title anew.
		`Current title: ${current.search(PATH) >= 0 ? "none" : current}`,
		`Earlier titles: ${earlier.slice(-5).join(" | ") || "none"}`,
		`Stored session goal: ${goal || "none"}`,
		...(folder ? [`Project folder: ${folder}`] : []),
		`Requests (${requests.length} in all, shown oldest first):\n${shown.join("\n")}`,
		...(reply ? [`Assistant's last reply:\n${reply.slice(0, 600)}`] : []),
	].join("\n\n");
}

/** The project's folder name from where the agent works; a worktree counts as its repository. */
export function projectOf(folder: string): string {
	return (
		folder
			.replace(/\/\.?worktrees\/.*$/, "")
			.split("/")
			.filter(Boolean)
			.at(-1) ?? ""
	);
}

/** The goal and title in a model's answer; `undefined` for what it did not give, KEEP, or a title with a path. */
export function answerOf(answer: string): { goal: string | undefined; name: string | undefined } {
	const line = (key: string) =>
		new RegExp(`^\\W*${key}\\W*:\\s*(.+)$`, "im").exec(answer)?.[1]?.replace(/^["'`#*\s]+|["'`*\s.]+$/g, "");
	const goal = line("GOAL")?.slice(0, 300);
	const title = line("TITLE")?.slice(0, MAX_NAME_LENGTH).trim();
	const bad = !title || /^keep\W*$/i.test(title) || title.search(PATH) >= 0 || title.includes("[file]");
	return { goal: goal || undefined, name: bad ? undefined : title };
}
