// The router is a model provider like any other: sessions pick `auto/router` in the model picker.
import { obj } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { routerPlugin } from "./plugin.ts";

export const RouterKind = routerPlugin.thing("router", {
  implements: ModelProvider,
  version: 1,
  ticks: {},
  input: obj({}),
  seed: { name: "Auto router", input: {} },
});

/** A line in the transcript about a routing choice: people see it, the model doesn't. `to`: the model
 * the next request goes to, for a switch. */
export const RouterNotice = routerPlugin.entry<{ text: string; level: "info" | "warning"; to?: string }>("notice");
