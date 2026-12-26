import { routerPlugin } from "./plugin.ts";

export const messages = routerPlugin.messages({
  en: {
    kindTitle: "Auto router",
    running: (model: string) => `Auto router is running ${model}`,
    commands: "Auto router",
    quotaHint: "What is spent of each subscription (on an Auto router model)",
    upgradeHint: "Newer models for the router's tiers (on an Auto router model)",
  },
});
