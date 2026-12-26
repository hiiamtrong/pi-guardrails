// A real server and session worker, a faux model, and a local stand-in for the naming endpoint.
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	editor,
	idOf,
	obj,
	type PiRoamPrincipal,
	plugin,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ModelProvider, type ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, TEST_MODEL_PROVIDER, testServer, within } from "@earendil-works/pi-roam/v1/testing";

/** Pi Roam's test model provider under a name a third party may use. */
const Faux = plugin("acme.faux").thing("faux", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	ticks: {},
	input: obj({}),
});

test("renames from the first-message name, keeps a hand-set name", async (t) => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "autoname-")));
	const prompts: string[] = [];
	const answers = [
		"GOAL: the flaky login test\nTITLE: Fix flaky login test",
		"GOAL: the flaky login test\nTITLE: KEEP",
		"TITLE: Should not apply",
	];
	const endpoint = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			prompts.push(JSON.parse(body).messages[1].content);
			res.end(JSON.stringify({ choices: [{ message: { content: answers.shift() ?? "TITLE: KEEP" } }] }));
		});
	});
	await new Promise<void>((done) => endpoint.listen(0, "127.0.0.1", done));
	const address = endpoint.address() as { port: number };
	process.env.SESSION_AUTO_NAME_CONFIG = join(dir, "config.json");
	await writeFile(
		process.env.SESSION_AUTO_NAME_CONFIG,
		JSON.stringify({ endpoint: `http://127.0.0.1:${address.port}`, secret: "test" }),
	);
	const faux = join(dir, "faux");
	await cp(TEST_MODEL_PROVIDER, faux, { recursive: true });
	for (const file of ["contract.ts", "worker.ts", "server.ts", "plugin.json", "plugin.ts"]) {
		const text = await readFile(join(faux, file), "utf8").catch(() => undefined);
		if (text === undefined) continue;
		await writeFile(
			join(faux, file),
			text.replaceAll("pi.test-model-provider", "acme.faux").replace('"title"', '"version": "0.1.0", "title"'),
		);
	}
	// A copy without node_modules, whose Pi Roam would read as plugins inside this one.
	const copy = join(dir, "autoname");
	await cp(fileURLToPath(new URL("../", import.meta.url)), copy, {
		recursive: true,
		filter: (path) => !path.includes("node_modules"),
	});
	const server = await testServer({ plugins: [faux, copy] }, context);
	t.after(async () => {
		await server.close(context);
		endpoint.close();
		await rm(dir, { recursive: true, force: true });
	});
	const me = await owner(server, context);
	const by = { kind: "person", person: me.person } as const;
	const session = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		const { workspace } = await makeWorkspace(
			things,
			Project,
			{ workspace: pi, name: "Home", input: { folder: ids.folder(dir) }, by },
			ctx,
		);
		const provider = await makeThing(things, Faux, { workspace, name: "Faux", input: {}, by }, ctx);
		const model = {
			provider: provider.thing as unknown as ProviderId,
			model: ids.model("faux-1"),
			thinking: "off" as const,
		};
		const made = await makeWorkspace(things, SessionWorkspace, { workspace, name: "S", input: { model }, by }, ctx);
		return made.workspace;
	}, context);

	const client = await server.client(me, context);
	await client.root(async (ctx: Ctx<PiRoamPrincipal>) => {
		const id = sessionOf(session);
		const things = await ctx.get(ThingsList, { workspace: id, kind: AgentKind.name, from: "" });
		const [row] = (await until(things.list, (l) => l.rows.length > 0, within("agent", ctx))).rows;
		const agent = await ctx.get(AgentKind.contract, { workspace: id, thing: idOf(AgentKind, row!)! });
		const main = (await until(agent.main, (key) => key !== null, within("main", ctx)))!;
		const feed = await ctx.get(AgentConversation, { session: id, conversation: main });
		const workspace = await ctx.get(Workspace, { workspace: session });
		const send = (text: string) =>
			withTicks(feed, "send")!.submit({ parts: [text], whenBusy: "followUp", requestId: uuidv7() }, ctx);
		const named = (name: string) => until(workspace.info, (info) => info.name === name, within(name, ctx));
		const asked = async (count: number) => {
			while (prompts.length < count) await new Promise((done) => setTimeout(done, 50));
		};

		// A session made with a given name has no stand-in: give it the name its first message would.
		await withTicks(workspace, "rename")!.setName({ name: "please fix the login test" }, ctx);
		await send("please fix the login test");
		await named("Fix flaky login test");
		await send("go on");
		await asked(2);
		assert.match(
			prompts[1]!,
			/^Current title: Fix flaky login test\n\nEarlier titles: Fix flaky login test\n\nStored session goal: the flaky login test/,
		);

		await withTicks(workspace, "rename")!.setName({ name: "Mine" }, ctx);
		await send("and again");
		await new Promise((done) => setTimeout(done, 3000));
		assert.equal(workspace.info.value.name, "Mine");
		assert.equal(prompts.length, 2);
	}, context);
});
