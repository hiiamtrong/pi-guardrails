import { arr, defineFacet, map, str, Workspace, withTicks } from "@earendil-works/pi-roam/v1";
import { ServerRuntime, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Namer } from "./contract.ts";
import { firstMessageName } from "./name.ts";
import { autoNamePlugin } from "./plugin.ts";

/** Each session's names set here, oldest first. */
const Names = autoNamePlugin.thingValue(Namer, "names", { version: 1, schema: map(arr(str())), empty: {} });

/** Each session's goal as the model last put it. */
const Goals = autoNamePlugin.thingValue(Namer, "goals", { version: 1, schema: map(str()), empty: {} });

export default defineFacet((host) => {
	thingServer(host, Namer, {
		values: [Names, Goals],
		implement: ({ thing, caller, self }) => {
			const names = Names.at(self, thing);
			const goals = Goals.at(self, thing);
			const runtime = self.registry(ServerRuntime);
			/** The caller's own session only, renamed as the server (as Pi Roam's first-message naming does). */
			const session = () => {
				if (caller.kind !== "agent") throw new Error("Session names are for agents.");
				return caller.session;
			};
			const read = (first: string, ctx: Parameters<Parameters<typeof runtime.value.host.root>[0]>[0]) =>
				runtime.value.host.root(async (server) => {
					const id = session();
					const ref = await server.get(Workspace, { workspace: id });
					try {
						const name = ref.info.value.name;
						const earlier = names.value.value[id] ?? [];
						const last = earlier.at(-1);
						return {
							name,
							goal: goals.value.value[id] ?? "",
							earlier,
							manual: name !== (last ?? firstMessageName(first)),
						};
					} finally {
						ref.release();
					}
				}, ctx);
			return {
				check: ({ first }, ctx) => read(first, ctx),
				rename: async ({ first, expected, name, goal }, ctx) => {
					const now = await read(first, ctx);
					// The model call takes seconds: a name typed meanwhile wins.
					if (now.manual || now.name !== expected) return false;
					const id = session();
					if (goal) await goals.update((all) => ({ ...all, [id]: goal }), ctx);
					if (name === expected) return false;
					await runtime.value.host.root(async (server) => {
						const ref = await server.get(Workspace, { workspace: id });
						try {
							await withTicks(ref, "rename")!.setName({ name }, server);
						} finally {
							ref.release();
						}
					}, ctx);
					await names.update((all) => ({ ...all, [id]: [...(all[id] ?? []), name] }), ctx);
					return true;
				},
			};
		},
	});
});
