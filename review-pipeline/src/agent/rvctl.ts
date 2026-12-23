// rvctl.ts <agent-dir> <verb> ..., run as `rv <verb>`:
//   rv sync | secrets | memory-diff | review <project> <PR> [model] | fetch <project> <PR> [--force] | draft | ask | post | status
// Drives the review agent on the k3s node (namespace review-agent): starts reviews, brings their drafts back, and posts one on request.
// Projects come from $REVIEW_PIPELINE_HOME/agent-projects.json (shape: agent/projects.example.json), kept beside the rules and out of the repo.
// Plugboard is set up to call rv with these verbs.
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename } from "node:path";
import { byBytes, lines, mainAsync, quote, statusOf, Stop } from "../gates/shell.ts";
import { isMain } from "../is_main.ts";
import { k3sNode } from "./k3s.ts";

const NS = "review-agent";
const POD_HOME = "/Users/hiiamtrong";
const MAX = 1024 * 1024 * 1024;
const SECRETS = ["GH_TOKEN_THEO", "GH_TOKEN_HARVEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CREDENTIALS_B64", "OPENCODE_API_KEY", "NOTION_TOKEN"];
const USAGE = "usage: rv sync | secrets | memory-diff | review <project> <PR> [model] | fetch <project> <PR> [--force] | draft <url> | ask <url> <question> | post <url> --yes | status";
const SUMS = 'cd "$HOME/.pi/agent" && find memory -type f ! -name .DS_Store -print0 | xargs -0 shasum -a 256 | LC_ALL=C sort -k2';
const URL_FORM = /^https:\/\/github\.com\/.*\/pull\//s;

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const hasContent = (path: string) => (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 0;
const need = (value: string | undefined, name: string): string => {
  if (!value) throw new Stop(`rv: thiếu ${name}`, 1);
  return value;
};

// A command that must succeed: its own stderr already said why it failed, so only the status travels.
function must(command: string, args: string[], options: SpawnSyncOptions = {}) {
  const done = spawnSync(command, args, { maxBuffer: MAX, stdio: ["pipe", "inherit", "inherit"], ...options });
  if (statusOf(done) !== 0) throw new Stop("", statusOf(done));
  return done;
}
const output = (command: string, args: string[], options: SpawnSyncOptions = {}) =>
  String(must(command, args, { stdio: ["pipe", "pipe", "inherit"], ...options }).stdout).replace(/\n+$/, "");

export async function main([here, verb = "", ...args]: string[]): Promise<number> {
  const env = process.env;
  const rules = env.REVIEW_PIPELINE_HOME || `${env.HOME}/.pi/agent/review-pipeline`;
  const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const node = k3sNode(env, rules);

  const cfg = `${rules}/agent-projects.json`;
  const projects = (): [string, Record<string, string>][] =>
    isFile(cfg) ? Object.entries(json(cfg)).filter((entry): entry is [string, Record<string, string>] => typeof entry[1] === "object" && !Array.isArray(entry[1])) : [];
  const project = (name: string, key: string) => projects().find(([n]) => n === name)?.[1][key] ?? "";
  const known = (name: string) => {
    if (!project(name, "repo")) throw new Stop(`không có project '${name}' trong ${cfg}`, 2);
  };
  const numeric = (pr: string) => {
    if (!/^[0-9]+$/.test(pr)) throw new Stop("PR phải là số", 2);
  };
  const ssh = (line: string) => ["-o", "BatchMode=yes", node, line];
  // ssh joins its arguments into one string for the node's shell, so each one is quoted for it.
  const kc = (words: string[]) => ssh(`kubectl -n ${NS} ${words.map(quote).join(" ")}`);
  const files = (words: string[]) => kc(["exec", "-i", "deploy/agent-files", "--", ...words]);
  const tar = (words: string[]) => must("tar", ["--no-xattrs", ...words], { stdio: ["ignore", "pipe", "inherit"], env: { ...env, COPYFILE_DISABLE: "1" } }).stdout;
  const unpackInPod = (stream: string | NodeJS.ArrayBufferView, dir: string) => must("ssh", files(["tar", "-x", "-C", dir]), { input: stream });

  // <project> <PR> or <PR url>
  const target = (): { name: string; pr: string; rest: string[] } => {
    let name: string;
    let pr: string;
    let rest: string[];
    if (URL_FORM.test(args[0] ?? "")) {
      const repo = args[0].split("/").slice(3, 5).join("/");
      pr = args[0].slice(args[0].lastIndexOf("/") + 1);
      name = projects().find(([, value]) => value.repo === repo)?.[0] ?? "";
      rest = args.slice(1);
    } else {
      name = need(args[0], "project");
      pr = need(args[1], "PR");
      rest = args.slice(2);
    }
    if (!name) throw new Stop("không có project nào trong " + cfg + " nhận pull request đó", 2);
    return { name, pr, rest };
  };

  switch (verb) {
    case "sync": {
      must("ssh", files(["mkdir", "-p", ...[".pi/agent/review-pipeline", ".pi/agent/sessions", ".pi/agent/memory", ".claude", "Works"].map((dir) => `${POD_HOME}/${dir}`)]));
      unpackInPod(tar(["-C", rules, "--exclude=__pycache__", "--exclude=*.pyc", "-c", "projects"]), `${POD_HOME}/.pi/agent/review-pipeline`);
      // Mac to pod only: what the agent writes there stays in the pod until memory-diff shows it to you.
      unpackInPod(tar(["-C", `${env.HOME}/.pi/agent`, "-c", "memory"]), `${POD_HOME}/.pi/agent`);
      // In the pod the tests run through its service account, not ssh.
      must("ssh", files(["sh", "-c", 'for f in "$HOME"/.pi/agent/review-pipeline/projects/*/pipeline.json; do jq ".k3sHost = \\"local\\"" "$f" > "$f.tmp" && mv "$f.tmp" "$f"; done']));
      // The handbook and skills are untracked in the review checkouts, so only a copy from here gets them into the pod.
      for (const [name, { dir = "" }] of projects()) {
        const keep = ["AGENTS.local.md", "AGENTS.md", "CLAUDE.md", ".claude", "reports/reviews/_template.md"]
          .filter((file) => existsSync(`${dir}/${file}`) && spawnSync("git", ["-C", dir, "ls-files", "--error-unmatch", file], { stdio: "ignore" }).status !== 0);
        if (keep.length) {
          must("ssh", files(["mkdir", "-p", dir]));
          unpackInPod(tar(["-C", dir, "-c", ...keep]), dir);
        }
        console.log(`sync: ${name} (${keep.join(" ") || "không có file handbook riêng"})`);
      }
      // The agent cannot reach docker or k3s ctr (no ssh, no host access), so a test image that kubelet's image GC dropped is put back from here.
      for (const image of (json(cfg)["k3s-images"] ?? []) as string[]) {
        const line = `k3s ctr images ls -q | grep -qx docker.io/library/${image} || { docker image inspect ${image} >/dev/null 2>&1 && docker save ${image} | k3s ctr images import - >/dev/null && echo "sync: nhập lại image ${image} vào k3s"; }`;
        if (spawnSync("ssh", ssh(line), { stdio: "inherit" }).status !== 0) console.error(`sync: thiếu image ${image} trên node, build lại bằng review-pipeline/rv build_image <profile> <checkout>`);
      }
      must("ssh", ssh(`cat > /tmp/agent-projects.json && kubectl -n ${NS} create configmap projects --from-file=projects.json=/tmp/agent-projects.json --dry-run=client -o yaml | kubectl apply -f - && rm /tmp/agent-projects.json`), { input: readFileSync(cfg) });
      return 0;
    }
    case "secrets": {
      // Read from the environment and sent on stdin, so a token never shows in a process list or in shell history.
      // A merge patch adds or replaces the keys it carries and leaves the others alone. `kubectl apply` would delete the keys this call
      // omits, and updating one token has silently removed another (twice). An empty value is left out for the same reason.
      // Reject unsupported project configuration before making a remote write.
      const projectTokens = projects().map(([, project]) => project.tokenVar).filter(Boolean);
      const unsupported = projectTokens.find((key) => !SECRETS.includes(key));
      if (unsupported) throw new Stop(`secrets: tokenVar không được hỗ trợ: ${unsupported}`, 2);
      must("ssh", ssh(`kubectl -n ${NS} get secret agent-secrets >/dev/null 2>&1 || kubectl -n ${NS} create secret generic agent-secrets >/dev/null`));
      const stringData = Object.fromEntries(SECRETS.filter((key) => env[key]).map((key) => [key, env[key]]));
      must("ssh", ssh(`kubectl -n ${NS} patch secret agent-secrets --type=merge --patch-file /dev/stdin`), { input: JSON.stringify({ stringData }) });
      const missing = SECRETS.filter((key) => key !== "CLAUDE_CODE_OAUTH_TOKEN" && !env[key]);
      if (missing.length) console.error(`secrets: bỏ qua (trống, key cũ giữ nguyên): ${missing.join(" ")}`);
      const unchecked = ["OPENCODE_API_KEY", ...projectTokens].filter((key) => !env[key]);
      if (unchecked.length) {
        // Names only: the values stay on the node.
        const held = lines(output("ssh", kc(["get", "secret", "agent-secrets", "-o", 'go-template={{range $k, $v := .data}}{{if $v}}{{$k}}{{"\\n"}}{{end}}{{end}}'])));
        const absent = [...new Set(unchecked)].filter((key) => !held.includes(key));
        if (absent.length) throw new Stop(`secrets: cluster chưa có ${absent.join(" ")}, Job cần key đó sẽ ABORT`, 2);
      }
      return 0;
    }
    case "draft": {
      // Prints the draft the agent wrote, fetching it first if the checkout lacks it.
      const { name, pr } = target();
      known(name);
      numeric(pr);
      const dir = project(name, "dir");
      const local = `${dir}/reports/reviews/${pr}.md`;
      if (!isFile(local)) {
        mkdirSync(`${dir}/reports/reviews`, { recursive: true });
        const got = spawnSync("ssh", files(["sh", "-c", `cat '${dir}/reports/reviews/${pr}.md'`]), { maxBuffer: MAX, stdio: ["ignore", "pipe", "ignore"] });
        // Written only on success: an empty file left behind would stop every later fetch.
        if (got.status === 0) {
          writeFileSync(local, got.stdout);
          console.error(`draft: đã lấy ${local} từ cluster`);
        }
      }
      if (!hasContent(local)) throw new Stop(`không có bản nháp cho #${pr} (chưa review xong hoặc sai project)`, 2);
      process.stdout.write(readFileSync(local));
      return 0;
    }
    case "ask": {
      // Answers a question about that review with the draft and its evidence in front of the model.
      const { name, pr, rest } = target();
      const question = rest[0];
      if (!question) throw new Stop('cần câu hỏi: rv ask <url> "<câu hỏi>"', 2);
      known(name);
      const dir = project(name, "dir");
      const local = `${dir}/reports/reviews/${pr}.md`;
      if (!hasContent(local)) throw new Stop("chưa có bản nháp trên máy: chạy rv draft <url> trước", 2);
      // Same checkout, same rules, same model routing as a review: it answers as the reviewer that wrote that draft, not as a new session.
      const prompt = `You wrote the review draft ${local} for pull request #${pr}. Answer the question about it from that draft and the evidence in reports/reviews/evidence/${pr}/: short, concrete, cite file:line when you make a claim. Reply in Vietnamese.`;
      const done = spawnSync("pi", ["-p", "--model", env.MODEL || "router", "--append-system-prompt", prompt, question], {
        cwd: dir, stdio: "inherit", timeout: Number(env.ASK_TIMEOUT || 240) * 1000,
      });
      return (done.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ? 124 : statusOf(done);
    }
    case "post": {
      const { name, pr } = target();
      known(name);
      numeric(pr);
      const dir = project(name, "dir");
      const draft = `${dir}/reports/reviews/${pr}.md`;
      if (!isFile(draft)) throw new Stop(`chưa có bản nháp trên máy: chạy rv fetch ${name} ${pr} trước`, 2);
      if (!isFile(`${dir}/reports/reviews/tools/rv`)) throw new Stop(`chưa có tools trong ${dir}: chạy /review-pr ở đó một lần`, 2);
      // One post per pull request at a time: a double click must not send two reviews before the first one shows up on GitHub.
      const LOCKS = "/tmp/rv/post";
      const postDir = env.POST_DIR || LOCKS;
      mkdirSync(postDir, { recursive: true });
      mkdirSync(LOCKS, { recursive: true });
      const lock = `${LOCKS}/${pr}.lock`;
      try {
        mkdirSync(lock);
      } catch {
        throw new Stop(`PR #${pr} đang được post ở lần khác, chờ rồi thử lại (nếu chắc không còn lần nào: rmdir ${lock})`, 2);
      }
      const release = () => rmdirSync(lock);
      const stop = () => {
        release();
        process.exit(1);
      };
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      for (const signal of signals) process.on(signal, stop);
      // spawnSync holds back signal handlers: give a pending one its turn before anything is sent.
      const interrupted = () => new Promise((done) => setTimeout(done, 0));
      try {
        // Step 06, cut down to what a button can check: the pull request is still open on the head the draft reviewed and I have not
        // reviewed that head yet. The full guard (watchPaths, description, file list) stays a manual step: it needs inputs only the draft's author had.
        const loaded = output("bash", ["-c", 'set -a; . "$1" >&2; env -0', "_", "reports/reviews/tools/.pipeline-env"], { cwd: dir, env: { ...env, POST_DIR: postDir } });
        const inside: NodeJS.ProcessEnv = Object.fromEntries(loaded.split("\0").filter(Boolean).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
        const reviewer = inside.REVIEWER ?? "";
        const repo = inside.REPO ?? "";
        const token = spawnSync("gh", ["auth", "token", "-h", "github.com", "-u", reviewer], { cwd: dir, env: inside, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
        if (token.status !== 0) throw new Stop(`không lấy được token của ${reviewer}`, 2);
        inside.GH_TOKEN = token.stdout.trim();
        const gh = (words: string[]) => output("gh", ["api", ...words], { cwd: dir, env: inside });
        const read = spawnSync("gh", ["api", `repos/${repo}/pulls/${pr}`, "--jq", ".head.sha"], { cwd: dir, env: inside, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
        if (read.status !== 0) throw new Stop("không đọc được PR", 2);
        const head = read.stdout.trim();
        const state = gh([`repos/${repo}/pulls/${pr}`, "--jq", ".state"]);
        if (state !== "open") throw new Stop(`PR #${pr} đang ${state}, không post`, 2);
        const text = readFileSync(draft, "utf8");
        const reviewed = /^.*Reviewed head: `([0-9a-f]{40})`/m.exec(text)?.[1];
        if (!reviewed) throw new Stop("bản nháp không ghi Reviewed head", 2);
        if (head !== reviewed) throw new Stop(`head đã đổi (draft ${reviewed}, PR ${head}): fetch lại rồi review vòng mới`, 2);
        // Dismissed counts too: dismissing a review does not undo it, and it is what a second click would duplicate.
        const mine = gh(["--paginate", `repos/${repo}/pulls/${pr}/reviews?per_page=100`, "--jq", `[.[] | select(.user.login == ${JSON.stringify(reviewer)} and .commit_id == "${head}")] | length`]);
        // one count per page
        if (!lines(mine).every((count) => count === "0") || !mine) throw new Stop(`đã có review của ${reviewer} trên head này, không post trùng`, 2);
        const payload = `${postDir}/${pr}.review.json`;
        const built = spawnSync(`${dir}/reports/reviews/tools/rv`, ["build_payload", pr], { cwd: dir, env: inside, stdio: ["ignore", "ignore", "inherit"] });
        if (built.status !== 0) throw new Stop("", 2);
        // What is shown and checked comes from the file that gets sent, not from a second reading of the draft.
        const payloadBytes = readFileSync(payload);
        const review = JSON.parse(payloadBytes.toString("utf8")) as { commit_id?: string; event?: string };
        if (review.commit_id !== head) throw new Stop(`payload ghi commit ${review.commit_id}, khác head đã kiểm ${head}: không post`, 2);
        const event = review.event ?? "";
        const hash = createHash("sha256").update(payloadBytes).digest("hex");
        // Only the exact payload displayed by a dry-run for this head may be sent.
        const preview = `${postDir}/${pr}.preview`;
        const seen = isFile(preview) ? readFileSync(preview, "utf8") : "";
        const approval = JSON.stringify([repo, pr, head, hash]);
        if (args.includes("--yes") && seen !== approval) throw new Stop("chưa có dry-run phù hợp với payload và head hiện tại: chạy lại post không có --yes để xem rồi mới gửi", 2);
        writeFileSync(`${postDir}/${pr}.approved.sha256`, `${hash}  ${payload}\n`);
        writeFileSync(`${postDir}/${pr}.seen`, must(`${dir}/reports/reviews/tools/rv`, ["seen_from_table", draft], { cwd: dir, env: inside, stdio: ["ignore", "pipe", "inherit"] }).stdout);
        // --yes can sit in any position: the Plugboard button sends it right after the URL, a shell user after the PR number.
        if (!args.includes("--yes")) {
          rmSync(preview, { force: true });
          const display = `post: dry-run (thêm --yes để gửi), payload ${payloadBytes.length} bytes, event ${event}, head ${head}\n${payloadBytes.toString("utf8")}\n`;
          // A closed pipe also emits "error": without a listener it would kill the process before the lock is released.
          await new Promise<void>((done, fail) => {
            process.stdout.once("error", fail);
            process.stdout.write(display, (error) => (error ? fail(error) : done()));
          });
          writeFileSync(preview, approval);
          return 0;
        }
        await interrupted();
        const sent = spawnSync("gh", ["api", `repos/${repo}/pulls/${pr}/reviews`, "-X", "POST", "--input", payload], { cwd: dir, env: inside, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
        if (sent.status !== 0) throw new Stop("post lỗi", 2);
        const id = String(JSON.parse(sent.stdout).id ?? "");
        mkdirSync(`${dir}/reports/reviews/evidence/${pr}`, { recursive: true });
        const marker = `posted ${new Date().toISOString().replace(/\.\d+Z$/, "Z")} event=${event} review=${id} head=${head}\n`;
        writeFileSync(`${dir}/reports/reviews/evidence/${pr}/post.txt`, marker);
        // rv agent_state reads the pod: without this line the badge would keep saying "draft" after a post made here.
        const marked = spawnSync("ssh", files(["sh", "-c", `mkdir -p '${dir}/reports/reviews/evidence/${pr}' && cat > '${dir}/reports/reviews/evidence/${pr}/post.txt'`]), { input: marker, stdio: ["pipe", "inherit", "inherit"] });
        if (marked.status !== 0) console.error("post: không ghi được dấu post lên cluster, badge sẽ còn 'draft'");
        console.log(`post: ${repo}#${pr} ${event} review=${id || "?"}`);
        return 0;
      } finally {
        release();
        for (const signal of signals) process.off(signal, stop);
      }
    }
    case "memory-diff": {
      // Files the agent added to, or changed in, its memory since the last sync (sync lets this machine win, so these are the agent's own notes).
      const local = lines(String(spawnSync("sh", ["-c", SUMS], { maxBuffer: MAX, stdio: ["ignore", "pipe", "inherit"] }).stdout));
      const pod = lines(output("ssh", files(["sh", "-c", SUMS]), { stdio: ["ignore", "pipe", "inherit"] }));
      const path = (line: string) => line.slice(line.indexOf(" ") + 1);
      const differing = [
        ...local.filter((line) => !pod.includes(line)).map((line) => [path(line), 0, `Mac only: ${line}`] as const),
        ...pod.filter((line) => line && !local.includes(line)).map((line) => [path(line), 1, `pod:      ${line}`] as const),
      ].sort((a, b) => byBytes(a[0], b[0]) || a[1] - b[1]);
      console.log(differing.map(([, , line]) => line).join("\n") || "memory của pod khớp máy này");
      return 0;
    }
    case "review": {
      const name = need(args[0], "project");
      const pr = need(args[1], "PR");
      known(name);
      numeric(pr);
      const jobs = JSON.parse(output("ssh", kc(["get", "jobs", "-l", `rv/project=${name},rv/pr=${pr}`, "-o", "json"])));
      if (jobs.items.some((job: { status?: { active?: number } }) => (job.status?.active ?? 0) > 0)) {
        throw new Stop(`PR #${pr} của ${name} đang có Job chạy; đợi nó xong hoặc xoá Job đó trước`, 2);
      }
      const job = `rv-${name.replace(/[^a-z0-9]/g, "-").slice(0, 20).replace(/-*$/, "")}-${pr}-${Math.floor(Date.now() / 1000)}`;
      const values: Record<string, string> = { JOB: job, PROJECT: name, PR: pr, TOKEN_VAR: project(name, "tokenVar"), MODEL: args[2] || "router" };
      const manifest = readFileSync(`${here}/job.yaml`, "utf8").replace(/__(JOB|PROJECT|PR|TOKEN_VAR|MODEL)__/g, (_, key) => values[key]);
      must("ssh", kc(["create", "-f", "-"]), { input: manifest });
      console.log(`log: K3S_SSH=${node} ssh $K3S_SSH kubectl -n ${NS} logs -f job/${job}`);
      return 0;
    }
    case "fetch": {
      const name = need(args[0], "project");
      const pr = need(args[1], "PR");
      known(name);
      numeric(pr);
      const dir = project(name, "dir");
      if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Stop(`không có checkout ${dir} trên máy này`, 2);
      const stage = mkdtempSync(`${tmpdir()}/rv-fetch.`);
      try {
        // Exact draft names only: 10*.md would also pull 100.md and 1048.md.
        const stream = must("ssh", files(["sh", "-c", `cd '${dir}' && { find reports/reviews -maxdepth 1 -type f \\( -name '${pr}.md' -o -name '${pr}-r*.md' \\); [ ! -d reports/reviews/evidence/${pr} ] || echo reports/reviews/evidence/${pr}; } | tar -c -T -`]), { stdio: ["ignore", "pipe", "inherit"] }).stdout;
        must("tar", ["-x", "-C", stage], { input: stream });
        if (!existsSync(`${stage}/reports`)) throw new Stop(`fetch: cluster không có bản nháp hay evidence của #${pr}`, 2);
        // Reject links on either side, including destination directories, before copying any evidence.
        const conflicts: string[] = [];
        const inspect = (relative: string) => {
          const source = lstatSync(`${stage}/${relative}`);
          const destination = lstatSync(`${dir}/${relative}`, { throwIfNoEntry: false });
          if ((!source.isDirectory() && !source.isFile()) || destination?.isSymbolicLink()) {
            throw new Stop(`fetch: không chấp nhận link hoặc file đặc biệt: ${relative}`, 2);
          }
          if (source.isDirectory()) {
            if (destination && !destination.isDirectory()) throw new Stop(`fetch: không phải thư mục: ${relative}`, 2);
            for (const name of readdirSync(`${stage}/${relative}`)) inspect(`${relative}/${name}`);
          } else if (destination) {
            if (!destination.isFile()) throw new Stop(`fetch: không phải file thường: ${relative}`, 2);
            conflicts.push(relative);
          }
        };
        inspect("reports");
        if (conflicts.length && args[2] !== "--force") throw new Stop(`fetch: đã có ${conflicts.length} file trên máy này (ví dụ ${conflicts[0]}); thêm --force để ghi đè`, 2);
        must("cp", ["-R", `${stage}/reports/.`, `${dir}/reports/`]);
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
      // Step 06 reads the PR's tree (pipeline_status, post guard), and the pod deletes its worktree when it finishes.
      const config = `${rules}/projects/${dir.replaceAll("/", "-")}/pipeline.json`;
      const prefix = (isFile(config) && json(config).worktreePrefix) || `${basename(dir).replace(/(?!^)-review$/, "")}-pr-`;
      const wt = `${dir.replace(/\/$/, "")}/.worktrees/${prefix}${pr}`;
      if (statSync(wt, { throwIfNoEntry: false })?.isDirectory()) console.log(`fetch: worktree ${wt} đã có`);
      // A failed checkout does not undo the fetch: git has said why.
      else if (spawnSync("git", ["-C", dir, "fetch", "-q", "origin", `+pull/${pr}/head:refs/remotes/pr/${pr}`], { stdio: "inherit" }).status === 0
        && spawnSync("git", ["-C", dir, "worktree", "add", "-q", "--detach", wt, `refs/remotes/pr/${pr}`], { stdio: "inherit" }).status === 0) {
        console.log(`fetch: worktree ${wt} ở head của PR`);
      }
      console.log(`fetch: bản nháp và evidence của #${pr} đã vào ${dir}/reports/reviews`);
      return 0;
    }
    case "status":
      must("ssh", kc(["get", "jobs", "-o", "wide"]));
      return 0;
    default:
      throw new Stop(USAGE, 2);
  }
}

if (isMain(import.meta)) await mainAsync(main);
