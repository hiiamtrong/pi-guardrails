---
name: "configure-pi-lazy-tools"
description: "Reduce Pi prompt baseline with native deferred tool loading while preserving headless and subagent tool profiles."
version: 1
created: "2026-09-03"
updated: "2026-09-03"
---
## When to Use
Use when Pi's initial prompt is dominated by tool schemas, or when many global extensions eagerly expose tools that are rarely used.

## Procedure
1. Measure a fresh no-session prompt baseline before changing configuration.
2. Create one loader tool that searches `pi.getAllTools()` and activates matches additively with `pi.setActiveTools([...active, ...added])`. Support exact tool names as a reliable escape from fuzzy matching.
3. Initially expose only the loader in interactive TUI sessions. Keep activation additive for native deferred loading and prompt-cache stability.
4. Gate pruning to `ctx.mode === "tui"`. Never replace active tools in JSON, print, RPC, or subagent sessions because runners may supply strict allowlists.
5. Run the final prune once in `before_agent_start`, after packages such as context-mode finish async tool registration.
6. Package the extension as a local Pi package and place it last in `settings.json` so its lifecycle handler runs after eager tool providers.
7. Provide user recovery commands to inspect status, reset to the loader-only set, or activate every registered tool.
8. Verify with unit tests, primary LSP, a headless strict-allowlist E2E, and a deferred activation E2E that reports first-prompt tokens.

## Pitfalls
- Pruning in `session_start` alone misses tools registered asynchronously in `before_agent_start`.
- Pruning headless sessions can strand reviewers and subagents with no file-reading tools.
- Removing active tools in the same call as adding tools disables native deferred loading and may invalidate prompt cache.
- A loader-only profile adds one model/tool round-trip the first time a capability is needed.
- Local package ordering matters; an auto-discovered extension may run before package-provided registration hooks.

## Verification
1. Fresh interactive-equivalent E2E starts with only the loader and materially reduces prompt tokens.
2. The loader activates an exact tool name, that tool runs on the next request, and the final response succeeds.
3. A headless run with `--tools read` still calls `read` without invoking the loader.
4. Unit tests cover exact-name ranking, description matching, generic-query rejection, result limits, and mode gating.
5. Primary LSP reports no diagnostics and a scoped reviewer reports no blockers.