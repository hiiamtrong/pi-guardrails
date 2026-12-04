import assert from "node:assert/strict";
import test from "node:test";
import ext from "../extensions/copy-blocks.ts";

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
const saved = (...blocks: string[]) => ({ type: "custom", customType: "copy-blocks", data: { blocks } });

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

test("/copyblock reads the saved entry, so it survives /reload", async () => {
	const { h, notes, ctx } = load([saved("A")]);
	await h.cmd.handler("9", ctx);
	assert.equal(notes[0], "No block 9 (have 1)");
	const empty = load();
	await empty.h.cmd.handler("", empty.ctx);
	assert.equal(empty.notes[0], "No block 1 (have 0)");
});

test("/copyblock copies the chosen block, and reports a rejecting clipboard instead of throwing", async () => {
	const copied: string[] = [];
	const ok = load([saved("A", "B")], async (t) => void copied.push(t));
	await ok.h.cmd.handler("2", ok.ctx);
	assert.deepEqual(copied, ["B"]);
	assert.equal(ok.notes[0], "Copied block 2 of 2");

	const bad = load([saved("A")], async () => {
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
