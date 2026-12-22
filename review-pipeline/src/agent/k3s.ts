import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { byBytes, Stop } from "../gates/shell.ts";

// plugboard starts these from a launchd app with no shell environment, so without K3S_SSH the node is the one the rules already name.
export function k3sNode(env: NodeJS.ProcessEnv, rules: string): string {
  const node = env.K3S_SSH || (existsSync(`${rules}/projects`) ? readdirSync(`${rules}/projects`).sort(byBytes) : [])
    .map((name) => `${rules}/projects/${name}/pipeline.json`)
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile())
    .map((path) => String(JSON.parse(readFileSync(path, "utf8")).k3sHost ?? ""))
    .find((host) => host && host !== "local");
  if (!node) throw new Stop("set K3S_SSH (user@host of the k3s node)", 1);
  return node;
}
