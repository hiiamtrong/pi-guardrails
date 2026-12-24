type ExtensionAPI = {
	on: (event: string, handler: (event: any) => unknown) => void;
	appendEntry: (customType: string, data: unknown) => void;
	registerCommand: (name: string, options: { description: string; handler: (args: string, ctx: any) => Promise<void> }) => void;
	registerEntryRenderer: (customType: string, renderer: (entry: any, options: unknown, theme: any) => unknown) => void;
};

// Fences and <copy> tags must start a line: prose mentioning them would otherwise open a fake block.
const BLOCK = /^```[^\n]*\n([\s\S]*?)^```|^<copy>([\s\S]*?)^<\/copy>/gm;
const blocksOf = (text: string) => [...text.matchAll(BLOCK)].map((x) => (x[1] ?? x[2]).trim()).filter(Boolean);

// The name is held in a variable so a plain checkout (no pi install) still typechecks; pi provides the package at runtime.
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const piCopy = async (text: string): Promise<void> => (await import(PI_PACKAGE)).copyToClipboard(text);

export default function (pi: ExtensionAPI, copy: (text: string) => Promise<void> = piCopy) {
	let pending: string[] | undefined;

	pi.on("message_end", (event) => {
		const m = event.message;
		if (m.role !== "assistant") return;
		const text: string = typeof m.content === "string" ? m.content : m.content.map((p: any) => (p.type === "text" ? p.text : "")).join("");
		const blocks = blocksOf(text);
		if (blocks.length) pending = blocks;
	});

	// At message_end Pi inserts entries above the still-streaming message, so wait until the run settles to land below it.
	pi.on("agent_settled", () => {
		if (!pending) return;
		// appendEntry (not sendMessage) so the rows never enter the LLM context
		pi.appendEntry("copy-blocks", { blocks: pending });
		pending = undefined;
	});

	// Mouse events only reach components in fullscreen tuiMode, so this is the regular-mode path.
	// Reads the last reply from the session, not memory: in-memory state is lost on /reload, and a session
	// that already had replies before this extension loaded still works.
	pi.registerCommand("copyblock", {
		description: "Copy block N (default 1) of the last assistant reply that had blocks",
		handler: async (args, ctx) => {
			const n = Number.parseInt(args, 10) || 1;
			const branch: any[] = ctx.sessionManager.getBranch();
			// target is ES2022, so no findLast; the branch is one session long, so filtering is cheap.
			const reply = branch.filter((e) => e.type === "message" && e.message?.role === "assistant").pop();
			const content = reply?.message.content ?? [];
			const blocks = blocksOf(typeof content === "string" ? content : content.map((p: any) => (p.type === "text" ? p.text : "")).join(""));
			if (!blocks[n - 1]) return ctx.ui.notify(`No block ${n} (have ${blocks.length})`, "error");
			try {
				await copy(blocks[n - 1]);
				ctx.ui.notify(`Copied block ${n} of ${blocks.length}`, "info");
			} catch (err) {
				ctx.ui.notify(String(err), "error");
			}
		},
	});

	pi.registerEntryRenderer("copy-blocks", (entry, _options, theme) => {
		const blocks: string[] = entry.data.blocks;
		let copied = -1;
		return {
			render: (width: number) =>
				blocks.map((b, i) => {
					const label = i === copied ? "✓ Copied" : "[ Copy ]";
					const lines = b.split("\n");
					const preview = lines[0].replace(/[\x00-\x1f]/g, " ");
					const row = `${label} #${i + 1} (${lines.length} line${lines.length > 1 ? "s" : ""}) ${preview}`;
					return theme.fg(i === copied ? "success" : "accent", [...row].slice(0, width - 1).join(""));
				}),
			// y is local to this component, so row index == block index
			handleMouse: (e: { type: string; button: string; y: number }) => {
				if (e.type !== "click" || e.button !== "left" || !blocks[e.y]) return;
				const i = e.y;
				copied = i;
				copy(blocks[i]).catch(() => (copied = -1));
				return { handled: true };
			},
			invalidate: () => {},
		};
	});
}
