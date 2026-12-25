// The router on the page: its Settings, its notices in the transcript, its commands in the composer's `/` list.
import { Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { rankLabel } from "@earendil-works/pi-roam/v1/mentions";
import {
  ErrorLine,
  NeurologyIcon,
  RowList,
  type ThingSettingsProps,
  thingPage,
  useAction,
  useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { ModelsRefreshedRow, ModelsRow, PromptCacheSettings } from "@earendil-works/pi-roam/v1/web/providers";
import { composerPart, entryRenderer, type TextSourceProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect } from "react";
import { RouterKind, RouterNotice } from "./contract.ts";
import { messages } from "./messages.ts";
import { routerPlugin } from "./plugin.ts";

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
  self.contribute(Translations, messages.translations);
});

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
