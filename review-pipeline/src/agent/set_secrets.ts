// set_secrets.ts <agent-dir> [--refresh-credentials] [file], run as `rv set_secrets`. Fills
// ~/.pi/agent/review-pipeline/agent-tokens.env from prompts and applies it to the cluster. Nothing is printed and nothing goes into shell
// history: the values are read without echo. --refresh-credentials re-copies the Claude login after `claude` was used on this Mac again
// (the access token expires and is renewed there).
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseEnv } from "node:util";
import { mainAsync, statusOf, Stop } from "../gates/shell.ts";
import { isMain } from "../is_main.ts";

const rows = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);
const valueIn = (path: string, key: string) => rows(path).filter((row) => row.startsWith(`${key}=`)).at(-1)?.slice(key.length + 1) ?? "";

export async function main([here, ...args]: string[]): Promise<number> {
  const env = process.env;
  const refresh = args[0] === "--refresh-credentials";
  if (refresh) args.shift();
  const file = args[0] || `${env.HOME}/.pi/agent/review-pipeline/agent-tokens.env`;
  process.umask(0o077);
  writeFileSync(file, "", { flag: "a" });
  chmodSync(file, 0o600);
  // Through a second file, so a run that is interrupted keeps the tokens it had.
  const put = (key: string, value: string) => {
    writeFileSync(`${file}.tmp`, [...rows(file).filter((row) => !row.startsWith(`${key}=`)), `${key}=${value}`, ""].join("\n"));
    renameSync(`${file}.tmp`, file);
  };

  // A .env kept in the repo may name them THEO_GIT_TOKEN / HARVEY_GIT_TOKEN: take the value from there first.
  const source = env.ENV_SRC || `${here}/../../.env`;
  for (const [key, alias] of [["GH_TOKEN_THEO", "THEO_GIT_TOKEN"], ["GH_TOKEN_HARVEY", "HARVEY_GIT_TOKEN"]]) {
    const seed = valueIn(source, alias);
    if (seed && !valueIn(file, key)) put(key, seed);
  }

  // readline reads the terminal in raw mode and its echo goes nowhere, so a token never appears on screen or in shell history.
  const terminal = createInterface({ input: process.stdin, output: new Writable({ write: (_chunk, _encoding, done) => done() }), terminal: Boolean(process.stdin.isTTY) });
  let interrupted = false;
  terminal.on("SIGINT", () => {
    interrupted = true;
    terminal.close();
  });
  const answers = terminal[Symbol.asyncIterator]();
  const ask = async (key: string, hint: string) => {
    process.stdout.write(valueIn(file, key) ? `${key} đã có trong ${file}, giữ nguyên (Enter để đổi) ` : `${key} (${hint}): `);
    const answer = await answers.next();
    process.stdout.write("\n");
    if (answer.done || interrupted) throw new Stop("", interrupted ? 130 : 1);
    const typed = String(answer.value).trim();
    if (typed) put(key, typed);
  };

  try {
    await ask("GH_TOKEN_THEO", "fine-grained PAT của Sotatek-TheoNguyen2, chỉ đọc");
    await ask("GH_TOKEN_HARVEY", "fine-grained PAT của Sotatek-HarveyTran, chỉ đọc");
    // The login this Mac already has (Keychain on macOS, ~/.claude/.credentials.json elsewhere): the pod then needs no setup-token.
    const keychain = spawnSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const local = `${env.HOME}/.claude/.credentials.json`;
    const login = (keychain.status === 0 ? keychain.stdout : existsSync(local) ? readFileSync(local, "utf8") : "").replace(/\n+$/, "");
    if (login && (refresh || !rows(file).some((row) => row.startsWith("CLAUDE_CREDENTIALS_B64=")))) {
      // base64: the JSON has quotes and braces, which an env file does not survive.
      put("CLAUDE_CREDENTIALS_B64", Buffer.from(login).toString("base64"));
      console.log("đã lấy login của claude từ máy này");
    }
    await ask("CLAUDE_CODE_OAUTH_TOKEN", "output của: claude setup-token (bỏ trống nếu dùng login ở trên)");
    await ask("OPENCODE_API_KEY", "key opencode-go");
  } finally {
    terminal.close();
  }
  return statusOf(spawnSync(`${here}/../rv`, ["secrets"], { stdio: "inherit", env: { ...env, ...parseEnv(readFileSync(file, "utf8")) } }));
}

if (isMain(import.meta)) await mainAsync(main);
