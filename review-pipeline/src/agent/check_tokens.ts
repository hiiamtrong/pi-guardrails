// check_tokens.ts <agent-dir> [file], run as `rv check_tokens`. What each token can do, without printing any of them: the login it
// resolves to, its scopes, and one read of a private repo. Reads the tokens file (default ~/.pi/agent/review-pipeline/agent-tokens.env),
// or the repo .env where the keys are still called THEO_GIT_TOKEN / HARVEY_GIT_TOKEN.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { mainAsync, Stop } from "../gates/shell.ts";
import { isMain } from "../is_main.ts";

const PRIVATE_REPOS = [["GH_TOKEN_THEO", "swaglive/swag-server"], ["GH_TOKEN_HARVEY", "swaglive/swag-op-console-server"]];

export async function main([here, named]: string[]): Promise<number> {
  let file = named || `${process.env.HOME}/.pi/agent/review-pipeline/agent-tokens.env`;
  if (!existsSync(file)) file = `${here}/../../.env`;
  if (!existsSync(file)) throw new Stop("không có file token: chạy rv set_secrets trước", 2);
  // THEO_GIT_TOKEN is the same value under an older name.
  const text = readFileSync(file, "utf8").replace(/^THEO_GIT_TOKEN=/gm, "GH_TOKEN_THEO=").replace(/^HARVEY_GIT_TOKEN=/gm, "GH_TOKEN_HARVEY=");
  const env: NodeJS.ProcessEnv = { ...process.env, ...parseEnv(text) };

  for (const [name, repo] of PRIVATE_REPOS) {
    process.stdout.write(`${name.padEnd(14)} `);
    const token = env[name];
    if (!token) {
      console.log("trống, chưa nạp");
      continue;
    }
    const api = (...args: string[]) => spawnSync("gh", ["api", ...args], { encoding: "utf8", env: { ...env, GH_TOKEN: token } });
    const first = (done: ReturnType<typeof api>) => `${done.stdout}${done.stderr}`.split("\n")[0];
    const who = first(api("user", "-q", ".login"));
    const scopes = /^x-oauth-scopes: (.*?)\r?$/im.exec(api("-i", "user").stdout)?.[1];
    const head = first(api(`repos/${repo}/pulls?state=open&per_page=1`, "-q", '.[0].number // "không có PR mở"'));
    console.log(`login=${who} scopes=[${scopes || "fine-grained hoặc không có"}] đọc ${repo}: ${head}`);
  }
  const length = (name: string) => (env[name] ? `có (${[...env[name]].length} ký tự)` : "");
  console.log(`CLAUDE_CODE_OAUTH_TOKEN ${length("CLAUDE_CODE_OAUTH_TOKEN") || "trống (claude setup-token)"}`);
  console.log(`${"OPENCODE_API_KEY".padEnd(14)} ${length("OPENCODE_API_KEY") || "trống"}`);
  return 0;
}

if (isMain(import.meta)) await mainAsync(main);
