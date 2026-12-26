// The router on the page: its Settings, its notices in the transcript, its commands in the composer's `/` list,
// the model it runs on beside the composer's model picker.
import { Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { rankLabel } from "@earendil-works/pi-roam/v1/mentions";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
  type ConversationView,
  ErrorLine,
  NeurologyIcon,
  RowList,
  type ThingSettingsProps,
  thingPage,
  useAction,
  useHeld,
  useMessages,
  useThings,
  useWatch,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow, PromptCacheSettings } from "@earendil-works/pi-roam/v1/web/providers";
import { type ComposerButtonProps, composerPart, entryRenderer, type TextSourceProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useMemo } from "react";
import { RouterKind, RouterNotice } from "./contract.ts";
import { messages } from "./messages.ts";
import { routerPlugin } from "./plugin.ts";
import { runningModel } from "./running-model.ts";

const READ = ["info", "models", "modelsRefreshedAt", "promptCache"] as const;

export default defineFacet((_host, self) => {
  thingPage(self, RouterKind, {
    title: messages.message("kindTitle"),
    icon: NeurologyIcon,
    views: [],
    settings: { component: RouterSettings, read: READ },
  });
  entryRenderer(self, RouterNotice, ({ entry }) => (
    <Text data-auto-router-notice={entry.data.level}>
      <small>
        {entry.data.level === "warning" ? "⚠ " : ""}
        {entry.data.text}
      </small>
    </Text>
  ));
  composerPart(self, {
    slot: "suggestions",
    part: routerPlugin.id("commands"),
    trigger: { character: "/", position: "start" },
    completes: { kind: "text", title: messages.message("commands"), source: Commands },
  });
  composerPart(self, { slot: "footer", part: routerPlugin.id("running"), component: Running });
  self.contribute(Translations, messages.translations);
});

function Running({ where: { session, conversation } }: ComposerButtonProps) {
  return session === undefined || conversation === undefined ? null : (
    <RunningModel conversation={conversation} session={session} />
  );
}

const NO_READ = [] as const;

function RunningModel({ session, conversation }: { readonly session: SessionId; readonly conversation: ConversationKey }) {
  const { t } = useMessages(messages);
  const things = useThings(session, { kind: RouterKind });
  const routers = useMemo(
    () => new Set<string>(things.kind === "ready" ? things.rows.map(({ thing }) => thing) : []),
    [things],
  );
  // The page's own hold of the conversation, not a second one.
  const hold = useHeld(AgentConversation, { session, conversation }, NO_READ);
  const view = useWatch(hold.kind === "ready" ? hold.held.can.read?.view : undefined);
  // The feed sends Durable's view without a schema.
  const model = runningModel(view as ConversationView | null | undefined, routers);
  if (model === undefined) return null;
  return (
    <Text data-auto-router-running={model} title={t("running", model)}>
      <small>{model.slice(model.indexOf("/") + 1)}</small>
    </Text>
  );
}

function Commands({ query, report, where }: TextSourceProps) {
  const { t } = useMessages(messages);
  const quota = t("quotaHint");
  const upgrade = t("upgradeHint");
  const inSession = where.session !== undefined;
  useEffect(() => {
    const all = [
      { name: "quota", hint: quota },
      { name: "router-upgrade", hint: upgrade },
    ];
    const items = all.flatMap(({ name, hint }) => {
      const score = rankLabel(query, name);
      return inSession && score > 0 ? [{ key: name, label: name, hint, score, insert: `/${name}` }] : [];
    });
    report({ query, items, done: true });
  }, [query, report, quota, upgrade, inSession]);
  return null;
}

function RouterSettings({ thing, held, readOnly }: ThingSettingsProps<typeof RouterKind, typeof READ>) {
  const { info, models, modelsRefreshedAt, promptCache } = held.data;
  const manage = readOnly ? undefined : held.can.manage;
  const refreshing = useAction(held.can.manage);
  return (
    <Stack align="stretch" gap="small">
      <RowList>
        <ModelsRow models={models.rows} providerName={info.providerName} />
        <ModelsRefreshedRow
          refresh={
            manage === undefined
              ? undefined
              : { run: () => void refreshing.run((ctx) => manage.refreshModels({}, ctx)), pending: refreshing.pending }
          }
          refreshedAt={modelsRefreshedAt}
        />
      </RowList>
      <ErrorLine text={refreshing.error} />
      <PromptCacheSettings promptCache={promptCache} provider={thing} set={manage?.setPromptCache} />
    </Stack>
  );
}
