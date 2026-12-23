// run_review.ts <project> <PR>, run as `rv run_review`. One unattended review of a PR, steps 00 to 05, inside the agent pod.
// The project's GitHub token and a model credential come from the environment.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, constants as fsConstants, existsSync, fchmodSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { mainAsync, statusOf, Stop } from "../gates/shell.ts";
import { isMain } from "../is_main.ts";
import { checkout, removePrWorktrees } from "./checkout.ts";

type Project = { repo?: string; reviewer?: string; tokenVar?: string; dir?: string; needs?: string[] };
const PROMPT = (url: string) => `Review ${url} without anyone watching. Call the review_start tool with link=${url} and background=false, then follow its kickoff with review_step through step 05 and stop there. The unattended-run rules appended to your system prompt apply.`;

const json = (path: string): boolean => {
  try {
    JSON.parse(readFileSync(path, "utf8"));
    return true;
  } catch {
    return false;
  }
};

function prune(dir: string, days: number): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) prune(path, days);
    else if (entry.isFile() && Math.floor((Date.now() - statSync(path).mtimeMs) / 86_400_000) > days) rmSync(path);
  }
}

export async function main([name, pr]: string[]): Promise<number> {
  const env = process.env;
  if (!name || !pr) throw new Stop("usage: rv run_review <project> <PR>", 1);
  if (!/^[0-9]+$/.test(pr)) throw new Stop(`ABORT: PR phải là số, nhận được '${pr}'`, 2);
  const config = env.PROJECTS || "/etc/review/projects.json";
  const projects: Record<string, Project> = JSON.parse(readFileSync(config, "utf8"));
  const project = projects[name];
  if (!project?.repo || !project.dir) throw new Stop(`ABORT: không có project '${name}' trong ${config}`, 2);
  const { repo, dir, reviewer = "", tokenVar = "", needs = [] } = project;
  const token = env[tokenVar];
  if (!token) throw new Stop(`ABORT: ${tokenVar} trống: secret agent-secrets thiếu token GitHub chỉ đọc của ${reviewer}`, 3);

  // The pod's router sends every tier to opencode-go (/opt/agent/auto-router.json), so only that key is required; the Claude login
  // is used when a tier names claude-bridge or when MODEL pins one.
  let model = env.MODEL || "router";
  if (model.includes("__")) {
    console.error(`WARN: MODEL chưa được điền (${model}), dùng router`);
    model = "router";
  }
  if (model.includes("claude-bridge") && !env.CLAUDE_CODE_OAUTH_TOKEN && !env.CLAUDE_CREDENTIALS_B64) {
    throw new Stop(`ABORT: ${model} cần CLAUDE_CODE_OAUTH_TOKEN hoặc CLAUDE_CREDENTIALS_B64 trong secret agent-secrets`, 3);
  }
  if (model === "router" || model.split("/")[0] === "opencode-go") {
    if (!env.OPENCODE_API_KEY) throw new Stop(`ABORT: ${model} cần OPENCODE_API_KEY trong secret agent-secrets`, 3);
    // An expired key fails every turn with a bare 401 half an hour in; refuse it now, before a pod is wasted.
    // curl, not fetch: the pod only reaches out through HTTPS_PROXY, which fetch does not read.
    const code = spawnSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "20", "-H", `Authorization: Bearer ${env.OPENCODE_API_KEY}`, "https://opencode.ai/inference/go/openai/v1/models"], { encoding: "utf8" }).stdout ?? "";
    if (code === "401" || code === "403") throw new Stop(`ABORT: OPENCODE_API_KEY bị từ chối (${code}): tạo key mới ở https://opencode.ai/console/account#api-keys rồi chạy rv set_secrets`, 3);
    if (code !== "200") console.error(`WARN: không kiểm được OPENCODE_API_KEY (HTTP ${code}), vẫn chạy`);
  }

  // The login the Mac already has, written once onto the volume (base64, so no quoting can break it): the CLI renews it there from then on.
  const claude = `${env.HOME}/.claude`;
  env.CLAUDE_CONFIG_DIR = claude;
  const login = `${claude}/.credentials.json`;
  if (env.CLAUDE_CREDENTIALS_B64 && !(statSync(login, { throwIfNoEntry: false })?.size)) {
    const decoded = Buffer.from(env.CLAUDE_CREDENTIALS_B64, "base64").toString("utf8");
    try {
      JSON.parse(decoded);
    } catch {
      // Not written: a broken file on the volume would be kept by every later run.
      throw new Stop("ABORT: CLAUDE_CREDENTIALS_B64 không giải mã ra JSON", 3);
    }
    mkdirSync(claude, { recursive: true });
    const fd = openSync(login, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(fd, 0o600);
      ftruncateSync(fd, 0);
      writeFileSync(fd, decoded);
    } finally {
      closeSync(fd);
    }
    console.error(`auth: đã ghi login của claude vào ${login}`);
  }
  // An account file left by an older image makes the CLI refuse the login, so a broken one goes.
  const account = `${claude}/.claude.json`;
  if (statSync(account, { throwIfNoEntry: false })?.size && !json(account)) rmSync(account);

  // The scout subagent is opencode-go in the reviewer's settings.json too.
  if (!env.OPENCODE_API_KEY) console.error("WARN: OPENCODE_API_KEY trống: subagent scout (opencode-go) sẽ lỗi");
  // The Mac's auto-router.json mixes claude-bridge into light and heavy; the pod's copy keeps every tier on opencode, whose plan is separate.
  env.PI_AUTO_ROUTER_CONFIG = "/opt/agent/auto-router.json";

  // A classic token with `repo` can write, so the pod could post even though it must not: the guards only stop its own gh calls.
  const user = spawnSync("gh", ["api", "-i", "user"], { encoding: "utf8" }).stdout ?? "";
  const scopes = /^x-oauth-scopes: (.*?)\r?$/im.exec(user)?.[1] ?? "";
  if (/repo|write/.test(scopes)) console.error(`WARN: token của ${reviewer} có quyền ghi (${scopes}): thay bằng fine-grained chỉ đọc để pod không thể post`);

  // The review gates read the reviewer's token with `gh auth token -u`, which only reads this file. `gh auth login --with-token` is not used: it
  // refuses a token without read:org and gist, which a read-only token for these three repos does not need.
  env.GH_CONFIG_DIR = `${tmpdir()}/gh`;
  mkdirSync(env.GH_CONFIG_DIR, { recursive: true });
  process.umask(0o077);
  writeFileSync(`${env.GH_CONFIG_DIR}/hosts.yml`, `github.com:\n    user: ${reviewer}\n    oauth_token: ${token}\n    git_protocol: https\n    users:\n        ${reviewer}:\n            oauth_token: ${token}\n`);
  const setup = spawnSync("gh", ["auth", "setup-git", "--hostname", "github.com"], { stdio: "inherit" });
  if (setup.status !== 0) return statusOf(setup);
  const readBack = spawnSync("gh", ["auth", "token", "-u", reviewer], { encoding: "utf8" }).stdout ?? "";
  if (readBack.replace(/\n+$/, "") !== token) throw new Stop(`ABORT: không đọc lại được token của ${reviewer} từ ${env.GH_CONFIG_DIR}/hosts.yml`, 3);
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  // pi-claude-bridge: an exported ANTHROPIC_* variable redirects its Claude Code child and every turn then fails.
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_OAUTH_TOKEN"]) delete env[key];

  const rulesOf = (checkoutDir: string) => `${env.HOME}/.pi/agent/review-pipeline/projects/${checkoutDir.replaceAll("/", "-")}`;
  const baseOf = (checkoutDir: string): string => JSON.parse(readFileSync(`${rulesOf(checkoutDir)}/pipeline.json`, "utf8")).baseBranch ?? "develop";
  if (!existsSync(`${rulesOf(dir)}/steps`)) throw new Stop(`ABORT: chưa có rules ở ${rulesOf(dir)}`, 3);
  const base = baseOf(dir);

  checkout(dir, `https://github.com/${repo}.git`, reviewer, base);
  for (const need of needs) {
    const other = projects[need] ?? {};
    checkout(other.dir ?? "", `https://github.com/${other.repo}.git`, other.reviewer ?? "", baseOf(other.dir ?? ""));
  }

  const evidence = `${dir}/reports/reviews/evidence/${pr}`;
  mkdirSync(evidence, { recursive: true });
  process.chdir(dir);
  writeFileSync(`${evidence}/agent.log`, "");
  // coreutils timeout stays: it ends a stuck pi and reports 124.
  const pi = spawn("timeout", [env.RV_AGENT_TIMEOUT || "4800", "pi", "-p", "--model", model, "--append-system-prompt", "/opt/agent/AGENTS.md", PROMPT(`https://github.com/${repo}/pull/${pr}`)], { stdio: ["inherit", "pipe", "pipe"] });
  const tee = (chunk: Buffer) => {
    process.stdout.write(chunk);
    appendFileSync(`${evidence}/agent.log`, chunk);
  };
  pi.stdout.on("data", tee);
  pi.stderr.on("data", tee);
  const rc = await new Promise<number>((done, fail) => {
    pi.on("error", fail);
    pi.on("close", (code, signal) => done(code ?? 128 + (signal ? constants.signals[signal] : 0)));
  });

  // Red gates are the normal outcome the human reads, so the table is recorded whatever its exit code.
  const finished = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const status = spawnSync("sh", ["-c", 'exec "$0" pipeline_status "$1" 2>&1', `${dir}/reports/reviews/tools/rv`, pr], { encoding: "utf8" });
  writeFileSync(`${evidence}/auto-status.txt`, `project=${name} pr=${pr} rc=${rc} finished=${finished}\n${status.stdout ?? ""}`);
  removePrWorktrees(dir, pr);
  prune(`${env.HOME}/.pi/agent/sessions`, 14);
  return rc;
}

if (isMain(import.meta)) await mainAsync(main);
