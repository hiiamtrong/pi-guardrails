// The whole way on an unpatched Pi Roam: a real server, a session's worker process, the router, a faux sign-in.
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  arr, type Ctx, BACKGROUND_CONTEXT as context, editor, idOf, obj, opt, plugin, str, type PiRoamPrincipal, type SessionId, sessionOf, ThingsList, until, uuidv7,
  Workspace, withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ModelProvider, type ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { makeThing, makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
  callAnswer, ids, modelProviderCases, owner as machineOwner, type PagePerson, person, TEST_MODEL_PROVIDER, type TestServer,
  testServer, within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { RouterKind, RouterNotice } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
/** The copy of Pi Roam's test provider that can fail (`fixtures/faux-worker.ts`). */
const Faux = plugin("acme.faux").thing("faux", {
  implements: ModelProvider, version: 1, make: { atLeast: editor, for: "people" }, ticks: {},
  input: obj({ script: opt(arr(str({ max: 10_000 }))) }),
});
let dir: string;
let t: TestServer;
let owner: PagePerson;

const configure = (...light: string[]) =>
  writeFile(
    process.env.PI_ROAM_AUTO_ROUTER_CONFIG!,
    JSON.stringify({
      // The faux classifier always answers the first choice: light.
      classifiers: ["nowhere/none", "faux/faux-classifier"],
      router: { tiers: { light: ["nowhere/none", ...light], standard: ["faux/wrong"], heavy: ["faux/wrong"] } },
    }),
  );
const start = () => testServer({ plugins: [join(dir, "faux"), ROOT] }, context);
const routerOf = (server: TestServer): Promise<ProviderId> =>
  server.host.root(
    async (ctx) =>
      (await until((await ctx.get(OneThing, { kind: RouterKind.name })).thing, (id) => id !== "", within("the router", ctx))) as unknown as ProviderId,
    context,
  );

before(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "router-e2e-")));
  await cp(TEST_MODEL_PROVIDER, join(dir, "faux"), { recursive: true });
  await cp(join(ROOT, "test/fixtures/faux-worker.ts"), join(dir, "faux/worker.ts"));
  // `pi.` names are the shipped plugins' only.
  for (const file of ["contract.ts", "plugin.json"]) {
    const text = await readFile(join(dir, "faux", file), "utf8");
    await writeFile(join(dir, "faux", file), text.replaceAll("pi.test-model-provider", "acme.faux").replace('"title"', '"version": "0.1.0", "title"'));
  }
  process.env.PI_ROAM_AUTO_ROUTER_CONFIG = join(dir, "config.json");
  process.env.PI_ROAM_AUTO_ROUTER_STATE = join(dir, "state");
  await configure("faux/faux-1");
  t = await start();
  owner = await machineOwner(t, context);
});
after(async () => {
  await t?.close(context);
  await rm(dir, { recursive: true, force: true });
});

async function session(...scripts: string[][]): Promise<SessionId> {
  const by = { kind: "person", person: owner.person } as const;
  const router = await routerOf(t);
  const home = await t.host.root(async (ctx) => {
    const things = await ctx.get(Things, {});
    const workspace = await things.pi({}, ctx);
    return (await makeWorkspace(things, Project, { workspace, name: "Home", input: { folder: ids.folder(dir) }, by }, ctx)).workspace;
  }, context);
  const providers: string[] = [];
  for (const script of scripts) {
    const made = t.host.root(async (ctx) => makeThing(await ctx.get(Things, {}), Faux, { workspace: home, name: "Faux", input: { script }, by }, ctx), context);
    providers.push((await made).thing);
  }
  if (scripts.length > 1) await configure(...providers.map((provider) => `${provider}/faux-1`));
  return t.host.root(async (ctx) => {
    const input = { model: { provider: router, model: ids.model("router"), thinking: "off" as const } };
    const made = await makeWorkspace(await ctx.get(Things, {}), SessionWorkspace, { workspace: home, name: "S", input, by }, ctx);
    return sessionOf(made.workspace);
  }, context);
}

/** Sends `text` and answers the assistant messages once `count` of them are there. */
type Row = { model: string; stop: string; said: string; error: string | undefined };
async function ask(id: SessionId, text: string, count: number): Promise<Row[]> {
  return (await t.client(owner, context)).root(async (ctx: Ctx<PiRoamPrincipal>) => {
    const things = await ctx.get(ThingsList, { workspace: id, kind: AgentKind.name, from: "" });
    const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent", ctx))).rows;
    const agent = await ctx.get(AgentKind.contract, { workspace: id, thing: idOf(AgentKind, row!)! });
    const main = (await until(agent.main, (key) => key !== null, within("main", ctx)))!;
    const feed = await ctx.get(AgentConversation, { session: id, conversation: main });
    await withTicks(feed, "send")!.submit({ parts: [text], whenBusy: "followUp", requestId: uuidv7() }, ctx);
    const read = withTicks(feed, "read")!;
    const answers = (view: ConversationView | null) => view?.entries.filter((entry) => entry.kind === "pi.assistant") ?? [];
    await until(read.view, (view) => answers(view as ConversationView | null).length >= count, within("the answers", ctx));
    const { items } = await read.entries({ limit: 50, order: "ascending" }, ctx);
    return (items as EntryRecord[]).flatMap((entry): Row[] => {
      if (entry.kind === RouterNotice.kind) return [{ model: "notice", stop: "", said: (entry.data as { text: string }).text, error: undefined }];
      const message = entry.kind === "pi.assistant" ? entry.model?.[0] : undefined;
      if (message?.role !== "assistant") return [];
      const said = message.content.map((part) => (part.type === "text" ? part.text : part.type)).join("");
      return [{ model: message.model, stop: message.stopReason, said, error: message.errorMessage }];
    });
  }, context);
}

const answersOf = (rows: Row[]) => rows.filter(({ model }) => model !== "notice");
const noticesOf = (rows: Row[]) => rows.filter(({ model }) => model === "notice").map(({ said }) => said);

test("a tool round, the next turn after a config edit, /quota; each switch noted before its answer", async () => {
  const id = await session([callAnswer("codemode", { code: "return 1" }), "first done", "second done"]);
  const first = await ask(id, "do it", 2);
  assert.deepEqual(first.map(({ model, said }) => [model, said]), [
    ["notice", "Auto router: faux/faux-1 (light tier or model availability)"],
    ["faux-1", "toolCall"],
    ["faux-1", "first done"],
  ]);
  await configure("faux/faux-thinking");
  const second = await ask(id, "again", 3);
  assert.deepEqual([answersOf(second)[2]!.model, answersOf(second)[2]!.said], ["faux-thinking", "second done"]);
  assert.equal(noticesOf(second)[1], "Auto router: faux/faux-1 → faux/faux-thinking (light tier or model availability)");
  const quota = answersOf(await ask(id, "/quota", 4))[3]!;
  assert.deepEqual([quota.model, quota.said], ["router", "quota: no subscription source"]);
  await configure("faux/faux-1");
});

test("a chat model sorts the message when no classifier model answers", async () => {
  await writeFile(
    process.env.PI_ROAM_AUTO_ROUTER_CONFIG!,
    JSON.stringify({ classifiers: ["nowhere/none", "faux/faux-1"], router: { tiers: { light: ["faux/wrong"], standard: ["faux/faux-1"], heavy: ["faux/faux-thinking"] } } }),
  );
  // The faux provider says its script's first line to the sorting request and to the message itself.
  const [answer] = answersOf(await ask(await session(["heavy 95"]), "hard work", 1));
  assert.equal(answer!.model, "faux-thinking");
  await configure("faux/faux-1");
});

test("a plan that runs out mid-answer: Pi goes on by itself on the other sign-in", async () => {
  const id = await session(["PARTIAL usage limit reached"], ["answered elsewhere"]);
  const rows = await ask(id, "do it", 2);
  assert.deepEqual(answersOf(rows).map(({ stop, said }) => [stop, said]), [["error", "half"], ["stop", "answered elsewhere"]]);
  assert.match(noticesOf(rows).at(-1)!, / → .*\/faux-1 \(rate limit or quota\)$/);
  await configure("faux/faux-1");
});

test("a session with no provider it may use gets a clear error", async () => {
  const [answer] = answersOf(await ask(await session(), "hi", 1));
  assert.equal(answer!.stop, "error");
  assert.match(answer!.error ?? "", /no model of "router" is usable here/);
});

modelProviderCases("the auto router", async (c: TestContext) => {
  const server = await start();
  c.after(() => server.close(context));
  const maker = await machineOwner(server, context);
  const reader = await person(server, { name: "Reader" }, context);
  const outsider = await person(server, { name: "Outsider" }, context);
  const provider = await routerOf(server);
  const { pi, made } = await server.host.root(async (ctx) => {
    const things = await ctx.get(Things, {});
    const pi = await things.pi({}, ctx);
    const by = { kind: "person", person: maker.person } as const;
    const made = await makeWorkspace(things, SessionWorkspace, { workspace: pi, name: "S", input: { model: null }, by }, ctx);
    return { pi, made: made.workspace };
  }, context);
  await (await server.client(maker, context)).root(async (ctx: Ctx<PiRoamPrincipal>) => {
    const share = withTicks(await ctx.get(Workspace, { workspace: pi }), "share")!;
    await share.setRole({ party: { kind: "person", person: reader.person }, role: "viewer" }, ctx);
  }, context);
  return {
    host: server.host, Kind: RouterKind, workspace: made, provider, maker, reader, outsider,
    agent: { kind: "worker", session: sessionOf(made) },
  };
});
