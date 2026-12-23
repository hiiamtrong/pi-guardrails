// build_agent_image.ts <agent-dir> [pi-guardrails dir], run as `rv build_agent_image`. Builds rv-agent:dev on the k3s node and imports
// it into k3s (no registry there). Unlike `rv build_image` this ships the working tree, uncommitted changes included, so the image is
// what you tested. The Pi files come from ~/.pi/agent and ~/.agents; credentials (auth.json, mcp-env.json) and run state (sessions,
// logs, backups) stay out. Needs K3S_SSH (user@host of the k3s node).
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { mainAsync, Stop } from "../gates/shell.ts";
import { isMain } from "../is_main.ts";
import { BATCH, must, pipe } from "./remote.ts";

// Named one by one: whatever else is in ~/.pi/agent, credentials (auth.json, mcp-env.json) and run state among it, stays out of the image.
const PI_FILES = ["settings.json", "AGENTS.md", "trust.json", "models.json", "auto-router.json", "claude-bridge.json", "claude-bridge-models.json", "github-write-confirm.json", "session-auto-name.json", "hermes-memory-config.json", "keybindings.json", "mcp-adapter.json", "mcp-cache.json", "mcp-npx-cache.json", "prompts", "skills", "agents", "extensions", "memory", "whoami", "pi-subagents", "pi-web-access"];
const EXCLUDED = ["node_modules", ".git", ".worktrees", "__pycache__", ".*_cache", "bench"];
const DIR = "/root/rv-build/agent";

export async function main([here, named]: string[]): Promise<number> {
  const env = process.env;
  const guardrails = named || `${here}/../..`;
  const node = env.K3S_SSH;
  if (!node) throw new Stop("set K3S_SSH (user@host of the k3s node)", 1);
  const stage = mkdtempSync(`${env.TMPDIR || tmpdir()}/rv-agent-image.`);
  try {
    for (const dir of ["pi-guardrails", "pi-home/.pi/agent", "agent", "proxy"]) mkdirSync(`${stage}/${dir}`, { recursive: true });
    // Without this macOS tar adds ._ files and attributes that the node cannot use.
    const packing = { ...env, COPYFILE_DISABLE: "1" };
    pipe(["tar", "--no-xattrs", "-C", guardrails, ...EXCLUDED.map((name) => `--exclude=${name}`), "-c", "."], ["tar", "-C", `${stage}/pi-guardrails`, "-x"], packing);
    const agent = `${env.HOME}/.pi/agent`;
    // cp, not fs.cpSync: a symlink among these files must arrive as the link it is.
    for (const name of PI_FILES) if (existsSync(`${agent}/${name}`)) must("cp", ["-R", `${agent}/${name}`, `${stage}/pi-home/.pi/agent/`]);
    must("cp", ["-R", `${env.HOME}/.agents`, `${stage}/pi-home/.agents`]);
    for (const name of ["AGENTS.md", "job.yaml", "auto-router.json"]) copyFileSync(`${here}/${name}`, `${stage}/agent/${name}`);
    copyFileSync(`${here}/Dockerfile`, `${stage}/Dockerfile`);
    // The egress proxy is small and changes with the allowlist, so it is built in the same round trip.
    copyFileSync(`${here}/proxy.Dockerfile`, `${stage}/proxy/Dockerfile`);
    copyFileSync(`${here}/squid.conf`, `${stage}/proxy/squid.conf`);
    must("ssh", [...BATCH, node, `rm -rf ${DIR} && mkdir -p ${DIR}`]);
    // .env files hold tokens and the agent that reads untrusted PRs runs on this image: left out here, whatever copied them in.
    pipe(["tar", "--no-xattrs", "-C", stage, "--exclude=.env*", "-c", "."], ["ssh", ...BATCH, node, `tar -x -C ${DIR}`], packing);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  must("ssh", [...BATCH, node, `cd ${DIR} && nohup sh -c 'docker build -t rv-agent:dev . && docker save rv-agent:dev | k3s ctr images import - && cd proxy && docker build -t rv-egress-proxy:dev . && docker save rv-egress-proxy:dev | k3s ctr images import - && echo BUILD-OK' > ${DIR}/build.log 2>&1 < /dev/null &`]);
  console.log(`đang build trên node, log: ${node}:${DIR}/build.log (xong khi có dòng BUILD-OK)`);
  return 0;
}

if (isMain(import.meta)) await mainAsync(main);
