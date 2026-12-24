import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Pi runs a call made from a codemode script through the same `tool_call` hooks as a model call,
// under the called tool's own name and with `parentToolCallId` set (pi-coding-agent
// core/agent-session.js `_beforeToolCall`). These tests feed the guards such an event and pin that
// they do not treat it differently. They do not run Pi, so they cannot notice Pi changing how it
// emits nested calls: check that by hand with a codemode script after a Pi upgrade.

const configDir = mkdtempSync(join(tmpdir(), "pi-codemode-nested-"));
const configPath = join(configDir, "config.json");
writeFileSync(configPath, JSON.stringify({ writeAllowlist: [] }));
process.env.PI_GITHUB_WRITE_CONFIRM_CONFIG = configPath;
process.env.PI_GITHUB_WRITE_CONFIRM_NOTIFY = "0";

type Event = { toolName: string; toolCallId: string; parentToolCallId?: string; input: Record<string, unknown> };
type Handler = (event: Event, ctx: Record<string, unknown>) => Promise<{ block: boolean; reason: string } | undefined> | { block: boolean; reason: string } | undefined;

const { default: confirmExtension } = await import(`../../extensions/guard/github-write-confirm.ts?test=${Date.now()}`);
const { default: identityExtension } = await import(`../../extensions/guard/github-identity-guard-required.ts?test=${Date.now()}`);

test.after(() => rmSync(configDir, { recursive: true, force: true }));

const nested = (toolName: string, input: Record<string, unknown>): Event => ({
  toolName,
  toolCallId: "call_1/1",
  parentToolCallId: "call_1",
  input,
});

function handlerOf(extension: (pi: unknown) => void): Handler {
  let handler: Handler | undefined;
  extension({
    on(event: string, callback: Handler) {
      if (event === "tool_call") handler = callback;
    },
  });
  assert.ok(handler);
  return handler;
}

async function confirms(event: Event): Promise<number> {
  let asked = 0;
  const ctx = { hasUI: true, cwd: process.cwd(), ui: { confirm: async () => (asked++, true) } };
  await handlerOf(confirmExtension)(event, ctx);
  return asked;
}

test("github-write-confirm asks for a GitHub write made from a codemode script", async () => {
  assert.equal(await confirms(nested("bash", { command: "gh pr comment 1 --body hi" })), 1);
  assert.equal(await confirms(nested("mcp__github__create_issue", {})), 1);
});

test("github-write-confirm stays quiet for reads made from a codemode script", async () => {
  assert.equal(await confirms(nested("bash", { command: "gh pr view 1" })), 0);
  assert.equal(await confirms(nested("mcp__github__get_issue", {})), 0);
  assert.equal(await confirms(nested("mcp__github__search_issues", {})), 0);
});

test("the identity guard blocks the same nested writes it blocks at top level", async () => {
  const repo = mkdtempSync(join(tmpdir(), "pi-codemode-identity-"));
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  const handler = handlerOf(identityExtension);
  const ctx = { cwd: repo };
  assert.equal((await handler(nested("bash", { command: "git commit -m x" }), ctx))?.block, true);
  assert.match((await handler(nested("mcp__github__add_issue_comment", {}), ctx))?.reason ?? "", /GitHub MCP write blocked/);
  assert.equal(await handler(nested("mcp__github__get_issue", {}), ctx), undefined);
  rmSync(repo, { recursive: true, force: true });
});
