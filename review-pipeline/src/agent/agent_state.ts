// `rv agent_state`: what the k3s review agent knows about each pull request, as JSON on stdout:
//   {"<owner/repo>": {"<PR>": {"state": "reviewing"|"draft"|"posted", "at": <epoch seconds>,
//                              "event": "APPROVE", "gates": ["00 intake PASS", ...], "summary": ["...", ...]}}}
// "reviewing" is a Job still running, "draft" a draft on the volume that nobody posted, "posted" a step 06 that passed; event, gates and
// summary come from the newest draft, so plugboard can show what that draft will post without a second round trip.
// Read-only: it lists files in the pod and Jobs on the node, and writes nothing. PROJECTS names another agent-projects.json.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { lines, mainAsync, quote } from "../gates/shell.ts";
import { isMain } from "../is_main.ts";
import { k3sNode } from "./k3s.ts";

type State = { state: string; at: number; event?: string; gates?: string[]; summary?: string[] };
const JOB_ROWS = 'jsonpath={range .items[*]}{.metadata.labels.rv/project}{" "}{.metadata.labels.rv/pr}{" "}{.status.active}{"\\n"}{end}';

export async function main(): Promise<number> {
  const env = process.env;
  const rules = env.REVIEW_PIPELINE_HOME || `${env.HOME}/.pi/agent/review-pipeline`;
  const node = k3sNode(env, rules);
  const config: unknown = JSON.parse(readFileSync(env.PROJECTS || `${env.HOME}/.pi/agent/review-pipeline/agent-projects.json`, "utf8"));
  const entries = Object.entries(config as Record<string, { repo: string; dir: string }>).filter(([, value]) => value && typeof value === "object" && !Array.isArray(value));
  if (!entries.length) {
    console.log("{}");
    return 0;
  }
  // A node that cannot be reached leaves the column empty instead of failing the whole board.
  const ssh = (words: string[], input = "") =>
    lines(spawnSync("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", node, `kubectl -n review-agent ${words.map(quote).join(" ")}`], { input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"] }).stdout ?? "");

  const pairs = JSON.stringify(entries.map(([, value]) => [value.repo, value.dir]));
  const scan = readFileSync(new URL("./pod_scan.ts", import.meta.url), "utf8");
  const listing = ssh(["exec", "-i", "deploy/agent-files", "--", "node", "--experimental-strip-types", "--no-warnings", "--input-type=module-typescript", "-", pairs], scan);

  const projects: Record<string, Record<string, State>> = {};
  // The newest evidence wins, whichever kind it is: a draft written after the post is the round that is waiting for you now.
  for (const line of listing) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // kubectl writes its own notices to the same stream.
    }
    const { repo, pr, kind, at, event, gates, summary } = entry;
    const prs = (projects[repo] ??= {});
    const seen = prs[pr]?.at ?? -1;
    if (kind === "posted" && at >= seen) prs[pr] = { state: "posted", at };
    else if (kind === "draft" && at > seen) prs[pr] = { state: "draft", at, event, gates, summary };
  }

  // A Job is labelled with the project name, the listing with owner/repo: both must end up on the same key.
  const repoOf = new Map(entries.map(([name, value]) => [name, value.repo]));
  for (const row of ssh(["get", "jobs", "-l", "app=rv-agent", "-o", JOB_ROWS])) {
    const [name, pr, active] = row.trim().split(/\s+/);
    // A Job still running is the newest word on the pull request.
    if (active && active !== "0" && /^[0-9]+$/.test(pr)) (projects[repoOf.get(name) ?? name] ??= {})[pr] = { state: "reviewing", at: 0 };
  }

  console.log(JSON.stringify(Object.fromEntries(Object.entries(projects).filter(([, prs]) => Object.keys(prs).length))));
  return 0;
}

if (isMain(import.meta)) await mainAsync(main);
