// The test model provider's worker, able to fail: a script's answer `PARTIAL <error>` says "half", then fails with that
// error; anything else is said, or is a tool call. Its classifier answers the first choice. The e2e test puts it into a copy
// of Pi Roam's own test provider.
import { defineFacet, type Provider } from "@earendil-works/pi-roam/v1";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
// @ts-expect-error: the copy has it.
import { FauxModelProvider } from "./contract.ts";

export default defineFacet((_host, self) => {
  thingHarness(self, FauxModelProvider);
  self.contribute(ModelProviderCode, [{ kind: FauxModelProvider.name, load: async () => flaky() }]);
});

function flaky(): Provider {
  const faux = fauxProvider({ provider: "faux" });
  return {
    ...faux.provider,
    classify: async (model, context) => ({
      api: model.api,
      provider: model.provider,
      model: model.id,
      answers: Object.fromEntries(
        Object.entries(context.questions).map(([id, question]) => {
          const choice = question.type === "choice" ? Object.keys(question.criteria)[0]! : "";
          return [id, { type: "choice" as const, choice, probabilities: { [choice]: 1 }, confidence: 1 }];
        }),
      ),
      stopReason: "stop",
      timestamp: Date.now(),
    }),
    streamSimple: (model, context, options) => {
      const script = JSON.parse(options?.env?.FAUX_SCRIPT ?? '["ok"]') as string[];
      const answered = context.messages.filter(({ role }) => role === "assistant").length;
      const step = script[Math.min(answered, script.length - 1)]!;
      const call = /^\u0001call (\S+) (.*)$/s.exec(step);
      if (step.startsWith("PARTIAL "))
        faux.setResponses([fauxAssistantMessage("half", { stopReason: "error", errorMessage: step.slice(8) })]);
      else if (call) faux.setResponses([fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], { stopReason: "toolUse" })]);
      else faux.setResponses([fauxAssistantMessage(step)]);
      return faux.provider.streamSimple(model, context, options);
    },
  };
}
