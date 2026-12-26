# Auto router

A port of `extensions/session/auto-router.ts`. It adds a model provider, "Auto router", whose virtual models send each
turn to a real model of the providers you are already signed in to. It runs on an unpatched Pi Roam 1.10.

- A classifier (Jev by default) rates each new message `light`, `standard` or `heavy`. Tool calls and retries of that
  message keep its model. A lower tier needs a probability of 0.8. Without a classifier the tier stays (`standard` at first).
- A quota, overload or refused-model error before the answer starts moves the same request to the next model. The model,
  or the whole sign-in for a spent plan, rests for the time the extension used; rests are shared by all sessions.
- When a plan runs out after the answer started, the run goes on once by itself on another model, at most once a minute
  per model. A subagent's run doesn't: its owner gets the failure.
- A new message leaves a plan at 85% used and skips one at 95%, unless every plan is there. Usage is read in the background.
- Each switch adds a line to the transcript, `Auto router: a/x → b/y (rate limit or quota)`. The model doesn't see it.
  The composer shows the real model beside the model picker.
- `/quota` and `/router-upgrade` (then `/router-upgrade confirm`) are answered without a model. They work while the
  session is on an Auto router model, and stay in the conversation.
- A message with an image goes to `vision`, then to any tier model that takes images. Compaction uses `light`.
- The router uses only providers the session's agents may Use, with a fresh credential per request from Pi Roam. It stores none.

## Config

`~/.config/pi/auto-router.json` (or `PI_ROAM_AUTO_ROUTER_CONFIG`), the extension's format; see `config.example.json`.
Every top-level block except `classifiers`, `plans` and `contextWindow` is one virtual model.

- A ref is `<provider type or provider id>/<model id>`. `claude-bridge` is read as `anthropic`. Refs you aren't signed in to are skipped.
- `contextWindow` (default 200000) is what Pi compacts by. Keep it at or below the smallest window in your tiers.
- Edits apply to the next request. After adding or removing a block, or changing `contextWindow`, press "Refresh models" in the provider's Settings.
- Rests are files in `~/.cache/pi-roam-auto-router` (`PI_ROAM_AUTO_ROUTER_STATE`); delete the folder to clear them.

`classifiers` are tried in order until one answers: classifier models (Jev, 3 seconds each) and ordinary chat models
(10 seconds each, one small request on their plan). A chat model whose plan is resting is passed over, and
one that timed out is skipped for 10 minutes. When none answers,
the tier stays and the transcript says why, once. The example goes from Jev on OpenRouter, which refuses requests that
reach it through Hong Kong, to Claude Haiku, then to Radius's free `recursive/flint`, which is slow.

Each classifier's provider that is asked receives up to 16,000 characters of the message and 4,000 of each of the two before it.

## Differences from the extension

- Providers with a custom address, headers or models in Pi Roam (compatible endpoints included) can't be routed to:
  their requests need a revision the plugin API doesn't give out.
- When an image turn fails, the next model tried also takes images; the extension fell back to any model.
- Rests and usage belong to a sign-in in Pi Roam. Signing in again there with another account keeps them until they end.
- `/router-upgrade` asks for a second message instead of a dialog.

## Test

With `node_modules` pointing at an installed Pi Roam's (a symlink; remove it afterwards), Node 26.15 or newer:

```sh
node --import @earendil-works/pi-roam/v1/testing/register --test test/*.test.ts
```
