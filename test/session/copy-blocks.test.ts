import assert from "node:assert/strict";
import test from "node:test";
import ext from "../../extensions/session/copy-blocks.ts";

function load(branch: unknown[] = [], copy: (t: string) => Promise<void> = async () => {}) {
	const h: Record<string, any> = {};
	const entries: any[] = [];
	ext(
		{
			on: (n: string, f: any) => (h[n] = f),
			appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
			registerEntryRenderer: (_: string, f: any) => (h.renderer = f),
			registerCommand: (_: string, o: any) => (h.cmd = o),
		},
		copy,
	);
	const notes: string[] = [];
	const ctx = { sessionManager: { getBranch: () => [...branch, ...entries] }, ui: { notify: (m: string) => notes.push(m) } };
	return { h, entries, notes, ctx };
}
const reply = (text: string) => ({ message: { role: "assistant", content: [{ type: "text", text }] } });
const replied = (...blocks: string[]) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text: blocks.map((b) => "```\n" + b + "\n```").join("\n") }] } });

test("prose that mentions ``` or <copy> mid-line opens no block; real ones at line start do", () => {
	const { h, entries } = load();
	h.message_end(reply("a ``` b `<copy>`\n```\nA\n```\n<copy>\nB\n</copy>\nand ``` again"));
	assert.equal(entries.length, 0, "nothing is appended before the run settles");
	h.agent_settled({});
	assert.deepEqual(entries[0].data.blocks, ["A", "B"]);
	h.agent_settled({});
	assert.equal(entries.length, 1, "settling twice does not duplicate the row");
});

test("user messages and block-less replies add nothing", () => {
	const { h, entries } = load();
	h.message_end({ message: { role: "user", content: "```\nx\n```" } });
	h.message_end(reply("no blocks here"));
	h.agent_settled({});
	assert.equal(entries.length, 0);
});

test("/copyblock reads the last reply, so it survives /reload with no saved entry", async () => {
	const { h, notes, ctx } = load([replied("A")]);
	await h.cmd.handler("9", ctx);
	assert.equal(notes[0], "No block 9 (have 1)");
	const empty = load();
	await empty.h.cmd.handler("", empty.ctx);
	assert.equal(empty.notes[0], "No block 1 (have 0)");
});

test("/copyblock copies the chosen block, and reports a rejecting clipboard instead of throwing", async () => {
	const copied: string[] = [];
	const ok = load([replied("A", "B")], async (t) => void copied.push(t));
	await ok.h.cmd.handler("2", ok.ctx);
	assert.deepEqual(copied, ["B"]);
	assert.equal(ok.notes[0], "Copied block 2 of 2");

	const bad = load([replied("A")], async () => {
		throw new Error("Clipboard unavailable");
	});
	await bad.h.cmd.handler("1", bad.ctx);
	assert.deepEqual(bad.notes, ["Error: Clipboard unavailable"]);
});

test("click copies the row's block, ignores clicks outside the rows, and resets the row when the clipboard rejects", async () => {
	const copied: string[] = [];
	let fail = false;
	const { h } = load([], async (t) => {
		if (fail) throw new Error("boom");
		copied.push(t);
	});
	const comp = h.renderer({ data: { blocks: ["A", "B"] } }, {}, { fg: (_: string, s: string) => s });
	const click = (y: number) => comp.handleMouse({ type: "click", button: "left", y });
	assert.equal(comp.render(80).length, 2);
	assert.equal(click(5), undefined);
	assert.deepEqual(click(1), { handled: true });
	assert.deepEqual(copied, ["B"]);
	assert.match(comp.render(80)[1], /^✓ Copied/);

	fail = true;
	click(0);
	await new Promise((r) => setTimeout(r));
	assert.match(comp.render(80)[0], /^\[ Copy \]/);
});

test("empty input: empty content, empty fences and whitespace-only blocks add nothing", () => {
	const { h, entries } = load();
	h.message_end({ message: { role: "assistant", content: "" } });
	h.message_end({ message: { role: "assistant", content: [] } });
	h.message_end(reply("```\n```\n<copy>\n  \n</copy>"));
	h.agent_settled({});
	assert.equal(entries.length, 0);
});

test("missing input: non-text parts and a saved entry without data are tolerated", async () => {
	const { h, entries } = load();
	h.message_end({ message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }, { type: "text", text: "```\nA\n```" }] } });
	h.message_end({ message: { role: "assistant", content: "```\nS\n```" } });
	h.agent_settled({});
	assert.deepEqual(entries[0].data.blocks, ["S"], "a string content is read as text too");

	// a reply whose only part is a tool call has no text to scan
	const noText = load([{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } }]);
	await noText.h.cmd.handler("1", noText.ctx);
	assert.equal(noText.notes[0], "No block 1 (have 0)");
});

test("zero and negative numbers: /copyblock 0 falls back to block 1, a negative number is refused", async () => {
	const copied: string[] = [];
	const { h, notes, ctx } = load([replied("A", "B")], async (t) => void copied.push(t));
	await h.cmd.handler("0", ctx);
	assert.deepEqual(copied, ["A"]);
	await h.cmd.handler("-1", ctx);
	assert.equal(notes[1], "No block -1 (have 2)");
	assert.deepEqual(copied, ["A"], "nothing more was copied");
});

test("a session that already had replies before the extension loaded still copies", async () => {
	const copied: string[] = [];
	const { h, entries, ctx } = load([replied("old")], async (t) => void copied.push(t));
	assert.equal(entries.length, 0, "no entry was ever appended for this reply");
	await h.cmd.handler("1", ctx);
	assert.deepEqual(copied, ["old"]);
});

test("a click above the first row (negative y) is ignored", () => {
	const { h } = load([], async () => assert.fail("must not copy"));
	const comp = h.renderer({ data: { blocks: ["A"] } }, {}, { fg: (_: string, s: string) => s });
	assert.equal(comp.handleMouse({ type: "click", button: "left", y: -1 }), undefined);
});

test("repeated items: identical blocks each get a row, and a later reply replaces earlier pending blocks", () => {
	const { h, entries } = load();
	h.message_end(reply("```\nsame\n```\n```\nsame\n```"));
	h.agent_settled({});
	assert.deepEqual(entries[0].data.blocks, ["same", "same"]);

	h.message_end(reply("```\nfirst\n```"));
	h.message_end(reply("```\nsecond\n```"));
	h.message_end(reply("plain text, no block"));
	h.agent_settled({});
	assert.deepEqual(entries[1].data.blocks, ["second"], "the last reply with blocks wins, and a later block-less reply does not clear it");
});
