// The router on the server: its virtual models as rows and definitions. It holds no credential of its own.
import { constant, defineFacet, method, obj } from "@earendil-works/pi-roam/v1";
import {
  DEFAULT_PROMPT_CACHE,
  type ModelId,
  type ModelInfo,
  type ModelsRefreshedAt,
  ModelsRefreshedAt as ModelsRefreshedAtSchema,
  PromptCache,
  type ProviderTypeId,
} from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions, ModelRows, modelRows, setPromptCache } from "@earendil-works/pi-roam/v1/server/providers";
import { type Config, loadConfig, parseConfig } from "./config.ts";
import { RouterKind } from "./contract.ts";
import { routerPlugin } from "./plugin.ts";

const PROVIDER = "auto" as ProviderTypeId;
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const PromptCacheValue = routerPlugin.thingValue(RouterKind, "prompt-cache", {
  version: 1,
  schema: PromptCache,
  empty: DEFAULT_PROMPT_CACHE,
});

/** The virtual models, read from the config at the start and at each "Refresh models". */
const RouterModels = routerPlugin.local("models", {
  version: 1,
  params: {},
  members: { rows: ModelRows, refreshedAt: ModelsRefreshedAtSchema, refresh: method(obj({})) },
});

const nameOf = (id: string) => (id === "router" ? "Auto router" : `Auto router (${id})`);
const rowsOf = (config: Config): ModelInfo[] =>
  [...config.routers.keys()].map((id) => ({
    model: id as ModelId,
    name: nameOf(id),
    reasoning: true,
    contextWindow: config.contextWindow,
    cost: NO_COST,
  }));

/** A broken file must not take the provider away: the turn then says what is wrong with it. */
function configOrDefault(): Config {
  try {
    return loadConfig();
  } catch (error) {
    console.error(error);
    return parseConfig("{}");
  }
}

export default defineFacet((host, self) => {
  host.serve(RouterModels, (_params, object) => {
    const rows = object.writable<ModelInfo[]>(rowsOf(configOrDefault()));
    const refreshedAt = object.writable<ModelsRefreshedAt>({ kind: "never" });
    return {
      rows: modelRows(object, object.derive([rows], ([now]) => now)),
      refreshedAt: object.derive([refreshedAt], ([now]) => now),
      refresh: async () => {
        // Thrown to the person who asked, unlike at the start.
        rows.set(rowsOf(loadConfig()));
        refreshedAt.set({ kind: "refreshed", at: Date.now() as never });
        return null;
      },
    };
  });
  thingServer(host, RouterKind, {
    values: [PromptCacheValue],
    implement: ({ thing, self: object }) => {
      const models = object.get(RouterModels, {});
      const promptCache = PromptCacheValue.at(object, thing);
      return {
        info: constant({
          providerType: PROVIDER,
          providerName: "Auto router",
          method: "api_key" as const,
          status: "signedIn" as const,
          catalog: { kind: "listed" as const },
        }),
        models: object.list("models", models.rows).value,
        // Not a credential: the worker drops it and asks the chosen provider for its own.
        authorize: async () => ({ auth: { apiKey: "auto-router" } }),
        signInAgain: async () => {
          throw new Error("auto-router: nothing to sign in to; it uses your other providers");
        },
        modelsRefreshedAt: object.derive([models.refreshedAt], ([at]) => at),
        refreshModels: (_args, ctx) => models.refresh({}, ctx),
        promptCache: promptCache.value,
        setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
      };
    },
  });
  self.contribute(ModelDefinitions, [
    {
      kind: RouterKind.name,
      definition: async (_thing, model) => {
        const config = configOrDefault();
        if (!config.routers.has(model)) return undefined;
        return {
          id: model,
          name: nameOf(model),
          api: "auto-router",
          provider: PROVIDER,
          baseUrl: "http://localhost:0",
          reasoning: true,
          thinkingLevelMap: { xhigh: "xhigh", max: "max" },
          input: ["text", "image"],
          cost: NO_COST,
          contextWindow: config.contextWindow,
          maxTokens: 64_000,
        };
      },
    },
  ]);
});
