// What the two image builds share: commands run on the k3s node, and one command piped into another.
import { spawnSync } from "node:child_process";
import { quote, Stop, statusOf } from "../gates/shell.ts";

export const BATCH = ["-o", "BatchMode=yes"];

export function must(command: string, args: string[], input?: Buffer, env?: NodeJS.ProcessEnv): void {
  const done = spawnSync(command, args, { input, env, stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"] });
  if (done.status !== 0) throw new Stop(`ABORT: ${command} exit ${statusOf(done)}`, statusOf(done));
}

// pipefail: a source that fails (a ref that does not exist) must not leave the node building from what little arrived.
export function pipe(from: string[], to: string[], env?: NodeJS.ProcessEnv): void {
  const line = (argv: string[]) => argv.map(quote).join(" ");
  must("bash", ["-c", `set -o pipefail; ${line(from)} | ${line(to)}`], undefined, env);
}
