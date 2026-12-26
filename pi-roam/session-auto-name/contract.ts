import { arr, bool, method, obj, str, viewer } from "@earendil-works/pi-roam/v1";
import { autoNamePlugin } from "./plugin.ts";

const messages = autoNamePlugin.messages({ en: { use: "Rename its own session" } });

/** One namer in Pi, seeded at Root; "Disable here" switches it off for a place. Only agents' workers use it. */
export const Namer = autoNamePlugin.thing("namer", {
	version: 1,
	methods: {
		/** The caller's session: its name, its stored goal, the names set here before, and whether someone else named it. */
		check: method(obj({ first: str() }), obj({ name: str(), goal: str(), earlier: arr(str()), manual: bool() })),
		/** Stores the goal and renames to `name` (`expected`: no rename), only if the session still has `expected`. */
		rename: method(obj({ first: str(), expected: str(), name: str(), goal: str() }), bool()),
	},
	ticks: {
		use: { label: messages.message("use"), gives: ["check", "rename"], atLeast: viewer, for: "agents" },
	},
	seed: { name: "[Plugin] Session names", input: {} },
});
