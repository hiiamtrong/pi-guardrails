// After each answered run of the main conversation, asks a small model whether the session's name still fits.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context, contribute, defineFacet, withTicks } from "@earendil-works/pi-roam/v1";
import { inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import {
	type Conversation,
	type ConversationId,
	type EntryId,
	type EntryRecord,
	GenerationTask,
	hook,
} from "@earendil-works/pi-roam/v1/worker";
import {
	type HeldThing,
	SessionHarness,
	SessionSettings,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { Namer } from "./contract.ts";
import { answerOf, firstMessageName, projectOf, promptOf, requestOf, SYSTEM_PROMPT } from "./name.ts";
import { autoNamePlugin } from "./plugin.ts";

const config = () => process.env.SESSION_AUTO_NAME_CONFIG ?? join(homedir(), ".pi", "agent", "session-auto-name.json");

async function ask(prompt: string): Promise<string | undefined> {
	const { endpoint, secret } = JSON.parse(await readFile(config(), "utf8")) as { endpoint?: string; secret?: string };
	if (!endpoint || !secret) return undefined;
	const res = await fetch(`${endpoint}/chat/completions`, {
		method: "POST",
		headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			model: "haiku",
			max_tokens: 250,
			messages: [
				{ role: "system", content: SYSTEM_PROMPT },
				{ role: "user", content: prompt },
			],
		}),
		signal: AbortSignal.timeout(90_000),
	});
	// The body may quote the request: only the status is reported.
	if (!res.ok) throw new Error(`session-auto-name: the endpoint answered ${res.status}`);
	const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
	return body.choices?.[0]?.message?.content;
}

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part) => (part?.type === "text" ? part.text : "")).join(" ")
			: "";

function saidOf(entry: EntryRecord): string {
	const content = entry.model?.[0]?.content;
	if (content === undefined || typeof content === "string") return "";
	return saidParts<{ readonly type: string; readonly text?: string }>(content, entry)[0]?.text ?? "";
}

/** What has been read of a conversation, so each run reads only its new entries. */
type Read = { last: number; requests: string[]; reply: string };

async function catchUp(conversation: Conversation, read: Read, context: Context): Promise<Read> {
	const next = { last: read.last, requests: [...read.requests], reply: read.reply };
	const from = read.last ? { minEntryId: (read.last + 1) as EntryId } : {};
	let cursor: Parameters<Conversation["entries"]>[2];
	do {
		const page = await conversation.entries({ order: "ascending", ...from }, 200, cursor, context);
		for (const entry of page.items) {
			next.last = entry.id;
			if (inputAuthor(entry) !== undefined) {
				const request = requestOf(saidOf(entry));
				if (request) next.requests.push(request);
			} else if (entry.kind === "pi.assistant") {
				next.reply = textOf(entry.model?.[0]?.content).trim() || next.reply;
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return next;
}

/** The session's first message as said: what Pi Roam named it from. */
async function firstSaid(conversation: Conversation, context: Context): Promise<string> {
	const page = await conversation.entries({ order: "ascending" }, 20, undefined, context);
	const entry = page.items.find((item) => inputAuthor(item) !== undefined);
	return entry ? saidOf(entry) : "";
}

async function review(
	held: HeldThing<typeof Namer>,
	first: string,
	read: Read,
	folder: string,
	context: Context,
): Promise<void> {
	const namer = withTicks(held.ref, "use");
	if (namer === undefined || read.requests.length === 0) return;
	const now = await namer.check({ first }, context);
	if (now.manual) return;
	const answer = answerOf(
		(await ask(
			promptOf(
				now.name === firstMessageName(first) ? "none" : now.name,
				now.earlier,
				now.goal,
				read.requests,
				read.reply,
				folder,
			),
		)) ?? "",
	);
	const name = answer.name ?? now.name;
	if (name === now.name && (answer.goal ?? now.goal) === now.goal) return;
	await namer.rename({ first, expected: now.name, name, goal: answer.goal ?? "" }, context);
}

export default defineFacet((host) => {
	contribute(host, autoNamePlugin.id("worker"), (object) => {
		const harness = object.registry(SessionHarness);
		const settings = object.registry(SessionSettings);
		const reads = new Map<ConversationId, Read>();
		let inFlight = false;
		thingHarness(object, Namer, (things) => {
			const held = things.at(-1);
			if (held === undefined) return {};
			const name = async (id: ConversationId) => {
				const conversation = await harness.value?.durable.conversation(id, BACKGROUND_CONTEXT);
				if (conversation === undefined) return;
				const record = await conversation.commit((tx) => tx.conversation(id), BACKGROUND_CONTEXT);
				// A subagent's conversation doesn't name the session.
				if (record === undefined || record.owner !== undefined) return;
				const before = reads.get(id) ?? { last: 0, requests: [], reply: "" };
				const read = await catchUp(conversation, before, BACKGROUND_CONTEXT);
				reads.set(id, read);
				const now = settings.value;
				const location = now?.known ? now.location : null;
				const first = await firstSaid(conversation, BACKGROUND_CONTEXT);
				await review(held, first, read, projectOf(location?.folder ?? ""), BACKGROUND_CONTEXT);
			};
			return {
				hooks: [
					hook(GenerationTask, {
						onRunEnd: (end, api) => {
							if (inFlight || end.kind !== "answered") return;
							inFlight = true;
							// Not awaited: the model takes many seconds, and the run would end that much later.
							name(api.conversationId)
								.catch((error) => console.error(`session-auto-name: ${error}`))
								.finally(() => {
									inFlight = false;
								});
						},
					}),
				],
			};
		});
	});
});
