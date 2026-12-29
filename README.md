# Pi GitHub Guards

A Pi package with fourteen workflow and security extensions:

- **`comment-guard`** reviews new code comments, suppressions, and Python future annotations before they are written.
- **`ponytail-review-on-settle`** runs `/skill:ponytail-review` after a turn that edited code in a git working tree, unless the edits were trivial or landed in scratch/report directories, and keeps a per-repository ledger of the findings so later reviews do not repeat them.
- **`test-gaps-on-settle`** asks the agent to cover missing happy-path and abnormal cases after it writes or edits a test file.
- **`github-write-confirm`** permits GitHub reads and requires confirmation for GitHub remote writes.
- **`github-identity-guard-required`** blocks agent-initiated Git/GitHub writes until Git Identity Guard is installed in the current repository.
- **`pr-review-archive`** archives human PR review evidence in a local SQLite database.
- **`review-pipeline`** adds `/review-pr <GitHub PR link>`, which opens a live web UI for the PR review pipeline of the repo whose review checkout you are in, and tracks the step the agent is on.
- **`compact-continue`** resumes the run once after Pi compacts the context at the end of a run, so the task is not left waiting for you.
- **`copy-blocks`** adds a `[ Copy ]` row under an assistant message for each ``` block or `<copy>` block, and `/copyblock [N]`. Clicking a row needs `"tuiMode": "fullscreen"` in `~/.pi/agent/settings.json` (restart Pi). Fences and `<copy>` tags count only at the start of a line.
- **`session-auto-name`** names each session after its work, keeps the name current as the work changes, and renames the Orca tab to match.
- **`worktree-bootstrap`** configures a personal, per-repository `post-checkout` bootstrap hook that copies selected ignored files into new Git worktrees.
- **`whoami`** gives the agent a `whoami` tool that returns who you are in the current project (role, client, context) from Markdown files you write under `~/.pi/agent/whoami/`, and `/whoami-init` to create them.
- **`secret-guard`** replaces credentials with `<redacted:...>` in what you paste, in tool results, and in the payload sent to the provider.
- **`lazy-skills`** hides skill descriptions from the system prompt to save context, and adds a `skill_search` tool that finds skills by capability keywords. It keeps `skill_search` active under `lazy-tools`.

To skip comment review for some projects, list their folders in `~/.pi/agent/comment-guard.json` (set `PI_COMMENT_GUARD_CONFIG` for another path):

```json
{
  "projectAllowlist": [
    "~/Works/Personal/example-project"
  ]
}
```

A file inside a listed folder is written without any comment, suppression, or `from __future__` review, whichever folder Pi was started in. Git worktrees of a listed repository are covered too. Entries must be absolute or start with `~/`. The file is read on every write, so no reload is needed. A missing or invalid file keeps the review on.

The GitHub write and identity gates fail closed when the required condition cannot be verified.

## GitHub write confirmation

- Allows known read-only `gh` commands and GET-only `gh api` calls, including static string argv passed to supported `ctx_execute` subprocess APIs.
- Confirms `gh` mutations, dynamic subprocess argv, GitHub API POST/PUT/PATCH/DELETE calls, `git push`, and GitHub MCP mutation tools such as review-thread resolution. For Python subprocess calls, a dynamic endpoint is allowed without confirmation only in the fixed form `['gh', 'api', '--method', 'GET', '--paginate', '--', url]` (optionally with `'--slurp'` before `'--'`). The `--` is required so a dynamic endpoint cannot be parsed as a `gh` option. One form without the terminator is also allowed: `['gh', 'api', '--paginate', url]` where `url` is the target of `for label, url in [...]:` over a literal list of `repos/...` paths, the name appears nowhere else, and the code uses no `exec`, `eval`, `globals`, `locals`, `vars`, dunder name or `import *`. Other dynamic argv still requires confirmation.
- Defaults to confirmation when an action cannot be proven read-only.
- Redacts GitHub tokens from the confirmation preview.
- Reads a command the way a shell runs it. Text is not a command: heredoc bodies (unless a shell or interpreter reads them), quoted strings, `# comments`, `echo '... git push ...'` and `which gh` never trigger it, and neither does `git push --dry-run`. Indirect forms do: `eval`, `echo '...' | sh`, `sh <<< '...'`, `python -c`/`node -e`/`perl -e`/`ruby -e` and heredocs fed to an interpreter, `$(which git) push`, simple `name=word` variables, line continuations, `timeout`/`stdbuf`/`setsid` wrappers, and `<(...)`.
- Every GitHub call in a command must be a read, so `gh pr view 1; curl -X POST https://api.github.com/...` is confirmed. `gh pr checkout` and `gh repo clone` only change the local checkout and are allowed. A GraphQL `query` (not `mutation`) sent with `curl` is a read.
- Script code (`ctx_execute`, `python -c`) counts as a GitHub call only when it runs `gh`, uses an SDK (Octokit, PyGithub), or makes an HTTP request to github.com. A GET with no body, method override or positional data argument is a read; `import subprocess as sp` and `from subprocess import run` are resolved. An HTTP client the check cannot read (`urllib3`, `http.client`, `pycurl`, `got`, `superagent`, `HTTParty`...) next to a GitHub URL or host always asks. With `requests`, `httpx`, `aiohttp`, `urllib.request`, `axios` or `node-fetch` imported (also under an alias, or as `from requests import post`), any `post`, `put`, `patch`, `delete` or `request` call next to a GitHub URL asks too.
- GitHub MCP calls are matched by the adapter's `server`/`tool` too (`mcp` with `server: github`, `...__mcp__github`, `gh_*` tool names).

### Write allowlist

By default every GitHub write requires confirmation. To bypass confirmation for an explicitly targeted trusted repository, create `~/.pi/agent/github-write-confirm.json`:

```json
{
  "writeAllowlist": [
    "hiiamtrong/example-repo"
  ]
}
```

The allowlist is case-insensitive. The write must identify its repository explicitly, for example `gh repo edit hiiamtrong/example-repo ...`, `gh --repo hiiamtrong/example-repo ...`, a GitHub URL given as an argument (`gh pr edit https://github.com/owner/repo/pull/3`), or MCP `owner`/`repo` input. A URL inside text you wrote (`--body`, `--title`, `-m`, `-d`, `-f body=...`) does not count. Unknown targets, including `git push origin`, remain confirmation-gated.

The prompt is skipped only when **every** write in the call names an allowlisted repository. A chained write to another repository, a `git push`, or script code that calls GitHub still asks, even if one part of the command targets an allowlisted repo.

## Git Identity Guard requirement

`github-identity-guard-required` checks Bash, `ctx_execute`, and batched commands for Git commits/pushes and GitHub writes. It also covers the other commands that create commits with your configured author: `git merge`, `rebase`, `cherry-pick`, `revert` and `am`. Dry runs and non-committing forms (`--dry-run`, `--abort`, `--quit`, `--no-commit`, `--ff-only`) are not guarded. `git pull`, `git tag -a` and `git commit-tree`, and git run on another host (`ssh host 'git push'`), are not guarded. If the working repository lacks a configured Git Identity Guard runner, it blocks the command; it never installs a guard implicitly. A GitHub write (`gh`, an HTTP client, a GitHub request in interpreter code) must also be bound to `identity.guard.user` by name, because the keyring's active `gh` account is shared by every process on the machine and can change between the check and the write. Start the command with `export GH_TOKEN="$(gh auth token -h github.com -u <identity.guard.user>)";` (as the first statement, never reassigned or unset in the same command, and once per command in a batch), or export `GH_TOKEN` in the pi environment (the only option for interpreter code). The guard reads that account's token and has the runner verify it, so a command that pins its own token is no longer judged by the keyring. A write without either is blocked. A write that sends its own `-H "Authorization: ..."` is blocked too, because gh signs with that header instead of the pinned token, and so is one whose `--body` merely quotes such a header, since the guard reads the whole command. Interpreter code that reassigns `GH_TOKEN` after the call, or a reassignment hidden inside a quoted string (`bash -c 'GH_TOKEN=... gh api'`), is not parsed: only the environment seen before the call is verified. A command whose payload or trailing comment merely contains text like `body=GH_TOKEN=y` is refused too, because the guard cannot tell that text from a real assignment. `git push` is still checked against the keyring account.

Install [Git Identity Guard](https://github.com/hiiamtrong/git-identity-guard) in each repository before committing or pushing:

```bash
git clone --depth 1 https://github.com/hiiamtrong/git-identity-guard.git ~/.local/share/git-identity-guard
~/.local/share/git-identity-guard/scripts/git-identity-guard install \
  --user <github-login> \
  --email <verified-git-email> \
  --name <git-author-name>
```

Git Identity Guard installs local `pre-commit` and `pre-push` hooks. This Pi extension is an additional agent-side gate, not a replacement for remote branch protection or CI enforcement.

## Session names

`session-auto-name` asks a small model after every turn whether the session title still fits, and renames the session when it does not. It records each name in the session file, lists them with `/session-names`, and never touches a name you set with `/session-name`.

It first calls an OpenAI-compatible endpoint from `~/.pi/agent/session-auto-name.json` (set `SESSION_AUTO_NAME_CONFIG` for another path), then falls back to `claude-bridge/claude-haiku-5-5`, then to the session's own model. Keep the file private, since it holds a secret:

```json
{
  "endpoint": "https://example.com/v1",
  "secret": "<bearer token>"
}
```

## Idle sleep

A session left open keeps its helper processes: the claude bridge's `claude --output-format` and the language servers a tool started are children of pi, and nothing stops them. `idle-sleep` stops them once the session has been idle, and pi starts them again on the next thing that needs them, so the only visible effects are a notice naming how many were released and a `💤 idle Nm, sleeping since HH:MM` status line that stays until the session sees activity again (it shows even when there was nothing to release).

Idle means no `input`, `agent_start`, `turn_start`, `tool_call` or `agent_end` for `PI_IDLE_SLEEP_MINUTES` (default 30; an unreadable value means the default, and a value of 0 or less disables the extension). A helper gets `SIGTERM`, then `SIGKILL` five seconds later. Only an allowlist of commands is touched: the claude bridge helper and the language servers, never MCP servers, whose lifecycle belongs to the adapter, and never a child whose command merely mentions one of those names, such as `sh -c "which gopls"`.

`PI_IDLE_EXIT_MINUTES` (unset by default, so off) goes one step further: after that many idle minutes the session shuts pi down with `ctx.shutdown()` and prints `pi: idle Nm, exited. Resume with: pi --session "<file>"` as the process ends. The conversation stays in its session file, so only what lives in memory is lost: running children and the prompt cache. It is skipped, and checked again after the same interval, while pi has a child that is not a releasable helper (a dev server, an MCP server). A session with no session file is never shut down. A value that is not a positive number means off, and `PI_IDLE_SLEEP_MINUTES=0` disables this too, since both live in the same extension.

## Codemode

Pi's `codemode` tool (enabled with `"defaultTools": ["+codemode"]` in `~/.pi/agent/settings.json`, or `pi --tools +codemode`) lets one script call many tools. Nothing here needs configuring for it: every call a script makes reaches the `tool_call` hooks under the called tool's own name, with `parentToolCallId` set, so `github-write-confirm` and `github-identity-guard-required` treat it like a call the model made. The script itself is not scanned, because the sandbox has no file system or network and reaches the outside through those tools, with one exception: `models.classify()` and `models.generateImages()` use the session's credentials and do not pass through `tool_call` hooks. `test/guard/codemode-nested-calls.test.ts` feeds both guards such an event; it does not run Pi, so after a Pi upgrade run this and expect `Blocked GitHub command is a write ... No interactive confirmation is available` (the repo does not exist, so nothing can be posted even if the guard fails):

```sh
pi -p --no-session -ne -e builtin:codemode -e ./extensions/guard/github-write-confirm.ts --tools bash,codemode 'Call the codemode tool once with this script and report what it returned or the error it raised: `const r = await tools.bash({ command: "gh pr comment 1 -R nonexistent-owner-zz/none-zz -b test" }); return r;`'
```

## Bundled packages

`packages/` holds three standalone Pi extensions that keep their own `package.json`:

- **`claude-memory`** is registered by this package. It stores durable memory topics for Pi (see its README).
- **`lazy-tools`** loads tool schemas on demand. It is not registered here: add `./packages/lazy-tools/index.ts` to `pi.extensions` to enable it. Test with `npm run test:lazy-tools` (needs Bun). To choose which tools are active when a session starts, create `~/.pi/agent/lazy-tools.json` (set `PI_LAZY_TOOLS_CONFIG` for another path) with `{ "defaultTools": ["read", "bash", "edit", "write", "skill_search"] }`. The list replaces the built-in one, `lazy_tool_search` is always added, and names that are not registered are skipped.
- **`mcp-bridge`** connects MCP servers as Pi tools. It is not registered here and needs `npm install` inside `packages/mcp-bridge` first.

## Install

Install globally as a Pi package:

```bash
pi install git:github.com/hiiamtrong/pi-guardrails
```

Or install from a checkout:

```bash
ln -sf "$PWD/extensions/guard/comment-guard.ts" ~/.pi/agent/extensions/comment-guard.ts
ln -sf "$PWD/extensions/guard/github-write-confirm.ts" ~/.pi/agent/extensions/github-write-confirm.ts
ln -sf "$PWD/extensions/guard/github-identity-guard-required.ts" ~/.pi/agent/extensions/github-identity-guard-required.ts
ln -sf "$PWD/extensions/session/pr-review-archive.ts" ~/.pi/agent/extensions/pr-review-archive.ts
ln -sf "$PWD/extensions/worktree/worktree-bootstrap.ts" ~/.pi/agent/extensions/worktree-bootstrap.ts
ln -sf "$PWD/extensions/session/ponytail-review-on-settle.ts" ~/.pi/agent/extensions/ponytail-review-on-settle.ts
ln -sf "$PWD/extensions/session/test-gaps-on-settle.ts" ~/.pi/agent/extensions/test-gaps-on-settle.ts
ln -sf "$PWD/extensions/review-pipeline/review-pipeline.ts" ~/.pi/agent/extensions/review-pipeline.ts   # dev only: delete this link once the package that ships the extension is installed, or it loads twice
ln -sf "$PWD/extensions/session/whoami.ts" ~/.pi/agent/extensions/whoami.ts
cp config/github-write-confirm.example.json ~/.pi/agent/github-write-confirm.json
```

Reload Pi with `/reload` or restart it after installation.

## Comment review

`comment-guard` reviews comments in code files before accepting them. It also reviews type/linter suppression comments and `from __future__ import annotations`, and blocks the write if no reviewer can run.

Only new or changed comments are reviewed. For an `edit` the comments already in `oldText` are skipped, and for a `write` the comments already in the file on disk are skipped, so changing code next to an old comment does not send that comment back. A suppression is skipped only when the whole line is unchanged. `edits` sent as a JSON string are read like an array. The Pi reviewer's verdict is the start of its output, or else the first line that is only the verdict (`APPROVE`, `**REJECT**`, `Verdict: APPROVE`), so a reviewer that explains first still counts and a rule it quotes (`- APPROVE only when ...`) does not.

When a TypeSafe key is configured (see [Jev decisions](#jev-decisions)), Jev scores each change on three questions: does every comment document a non-obvious reason (`documentsWhy`), does one restate the code (`restatesCode`), and does it add an unexplained suppression (`unverifiedSuppression`). It rejects when `restatesCode` or `unverifiedSuppression` is ≥ 0.8 or `documentsWhy` is ≤ 0.2, and approves when `documentsWhy` ≥ 0.6, `restatesCode` ≤ 0.4, and `unverifiedSuppression` ≤ 0.2. Everything in between, and any Jev failure, falls back to the read-only Pi reviewer.

## Ponytail review on settle

`ponytail-review-on-settle` sends `/skill:ponytail-review` once a turn settles after editing code files. Only code edits inside a git working tree count, and any repository counts, so work done in a second checkout or another repo is still reviewed while probe scripts in `reports/reviews/`, `evidence/`, `/tmp`, `node_modules`, `vendor`, and directories outside version control are not. The home directory is never treated as a repository, even when it is a dotfiles repo, so scratch files directly under it are not reviewed. The exception is the Pi agent directory (`~/.pi/agent`, or `PI_CODING_AGENT_DIR` when set), which is not a repository of its own but holds extensions that are edited by hand, so code there is reviewed. The review reply ends with a short recap of the answer given before it, so the answer is readable without scrolling up. With Jev configured, it first sends each edit's `before`/`after` text and skips the review when Jev is at least 0.8 confident the edits only change wording, names, formatting, or literal values without adding or changing any logic, condition, operator, or control flow, and without flipping a boolean or default flag or lowering a security setting (hash cost, key size, token expiry, permission). Jev failures and changes over 60,000 characters always get reviewed.

The review keeps a findings ledger so a finding is not reported twice and a fix is verified by the next review. The review request lists the repository's open findings, and the reviewer replies with a fenced `findings` block of JSON that carries every listed finding exactly once with its outcome (`fixed`, `still-open`, or `wontfix`) plus any new findings with a severity of `Must fix`, `Should fix`, or `Nice to have`. Findings are stored in `~/.pi/agent/ponytail-findings.sqlite3` (or `PI_CODING_AGENT_DIR`), keyed by repository, and rows are never deleted. `/findings` lists them for the current repository (open first), with `--all` for every repository and `--session` for the current session only; `/findings resolve F2 F3` and `/findings reopen F2` correct the status by hand. The status bar shows `findings: N open` for the repository of the current session.

## Test gaps on settle

`test-gaps-on-settle` runs after any turn in which the agent writes or edits a test file, whether you asked for tests or the agent added them on its own. You do not need to invoke it.

1. It finds the code under test from the test file: relative imports for JS/TS, imported modules under the repository root or `src/` for Python, and `foo.go` for `foo_test.go`. From each source file it keeps only the top-level declarations the test names, statements that use them (such as `app.get(...)` route handlers), the `export default` when the test imports it, and the declarations those use; if the test names nothing in the file, the whole file is kept. Large files otherwise drown the decision in unrelated code and report other functions' error paths as gaps.
2. It builds candidate cases: every `throw`/`raise`/`errors.New`/`fmt.Errorf` message in that code, plus a fixed checklist (happy path, empty input, null/None, values at and just past a limit, zero or negative numbers, malformed input, failing dependencies, duplicates).
3. Jev keeps the checklist cases relevant to the code (≥ 0.5); error paths are always kept.
4. Jev scores whether the tests contain an **assertion** that checks the outcome for each case, so a test that calls the code but ignores the result does not count. Cases scoring ≤ 0.4 are reported.

The report arrives as a `[test-gaps]` follow-up message listing the missing cases, so the agent adds those tests or states in one line why a case cannot happen. Each case is reported at most once per test file within 30 days, so a case the agent rejects is not raised again, even after `/reload` or in another session. Reported cases are kept in `~/.pi/agent/test-gaps-reported.json`; delete it to start over.

Example: you ask "write tests for `parseAge` in `src/age.ts`" and the agent writes only `parseAge("30")`. When the turn ends, the extension reports the untested `"age is required"` / `"age is unrealistic"` errors, empty and malformed input, and values at and past the 150 limit.

Recognized test files: `*.test.*`, `*.spec.*` (JS/TS), `test_*.py`, `*_test.py`, and `*_test.go`. Test files whose code under test cannot be resolved, or whose trimmed source and tests exceed 60,000 characters, are skipped silently, as is the whole check when Jev fails.

## Review pipeline

`/review-pr <GitHub PR link> [--takeover | --restart] [--bg]` starts or resumes a PR review in the review checkout you are in, and opens a local page (127.0.0.1) that shows which pipeline step the agent is on, what it is doing, and each gate's verdict.

The package ships the engine in `review-pipeline/` (runner, live UI, gates, post guard). Rules are separate, laid out like Pi memory under the agent directory, so nothing is stored in the repo:

```
~/.pi/agent/review-pipeline/
├── global/                       rules shared by every repo
└── projects/-canonical-repository-path/   rules of one repo (same key as ~/.pi/agent/memory/projects)
    └── .project.json             {"root": "<repo path>"}   written by /review-pr when missing
```

A rules folder holds `steps/NN-*.md` (what the agent reads at `start`), `steps/NN-*.rules.md`, `reference/` and `draft_template.md`. **The project folder is looked up first, then global**, so a project overrides a global file and falls back to it for the rest. The command needs `steps/` in at least one of them. `REVIEW_PIPELINE_HOME` replaces `~/.pi/agent/review-pipeline`.

A rules folder can also hold:

- **`pipeline.json`**: the project's policy, merged over the global one. `worktreePrefix` (default `<repo name>-pr-`; the worktree is `<review checkout>/.worktrees/<prefix><PR>`), `gates` (steps with a machine gate, from `00` to `07`; default all, `00` is always on, a step without a gate is recorded as passed with an INFO line and checked by the reviewer), `impactSections` (how many `## ` sections `evidence/<PR>/impact-map.txt` must have, default 8; gate 02 also fails a map whose `# Impact map <base>..<head>` header names another head than the PR's current one, and only warns when the base differs, since a stacked PR has another base) `draftCheck` (a script in `tools` that replaces the default draft gate) `authorPattern` (an extended regular expression the PR author must match at gate 00; without it the author is not checked), `baseBranch` (the branch PRs target, default `develop`), `triggers` (the words step 04 looks for, see below), `watchPaths` (an extended regular expression over file paths; the post guard refuses to post when the base branch moved and touched one of them, since the draft was verified against the old base; without it the guard refuses to post once the base branch has moved, so every repo declares one) and `k3sHost` (`user@host` of the k3s node, reached over Tailscale; with it the tests run on the node, see below). A typo or a wrong type stops `/review-pr` with a message.
- **Draft gate switches in `draft_template.md`**: two comment lines turn on stricter checks in `rv check_draft`, and a template without them keeps the looser behavior. `<!-- body budget: N words -->` makes `body-length` fail when the review body is longer than N words. `<!-- inline: required -->` (on a line of its own) makes `inline` fail when the draft has a Yes point, the event is `REQUEST_CHANGES` or the body cites `file:line`, and no inline comment block exists. The way out is a filled `**Không inline vì:** <reason>` line (a PR-level finding, or the lines already carry a reviewer's comment); the gate then reports MANUAL with that reason. One block is enough to pass: the gate does not count blocks against findings.
- **`tools/`**: overrides for engine scripts, same layout as the engine (`tools/impact_map.py`, `tools/check_draft_x.py`). The command rebuilds `reports/reviews/tools/` on every run from the engine, then global overrides, then project overrides, as links: it builds a new folder beside the old one and swaps a link, so a review in progress never sees it missing. Every review of a checkout reads this one folder, so a build identical to the current one keeps it, and a different one (engine, rules or `pipeline.json` changed) is refused while another open review uses it: finish that review (`review_step` action=end) or quit its Pi session. It also writes `tools/.pipeline-env` (the variables below), which the scripts load when the agent runs them by hand. Every script is run as `tools/rv <name> [args]`; a project's own `tools/<name>.sh` or `tools/<name>.py` runs instead of the built-in `<name>`. A real `tools` folder that the command did not create is never touched: move its files into the project's `tools/` first.

Besides the rules, the review checkout needs:

- **A handbook** at the checkout root, `AGENTS.local.md` or `AGENTS.md`. The gates refuse to run without one.
- **`identity.guard.user`** in the checkout's local git config: the GitHub login the gates read as the reviewer (its token, its reviews, its comments).
- **An `origin` remote**: `owner/name` is taken from it, so the gates read that repo. A PR link for another repo is refused.

The command builds `reports/reviews/tools` (rules and scripts address the tools by that path), exports `REPO`, `RV` (the checkout), `HANDBOOK`, `REVIEWER`, `RULES` (the existing rules folders, project first) and the policy (`WT_PREFIX`, `GATES`, `IMPACT_SECTIONS`, `DRAFT_CHECK`, `AUTHOR_PATTERN`, `BASE_BRANCH`, `K3S_SSH`, `TRIGGERS`, `WATCH_PATHS`) to every pipeline call, shows the step list as a widget in Pi, then hands the agent a kickoff prompt. A real `reports/reviews/tools` directory is never overwritten: move it away first.

- It registers a `review_step` tool the agent calls at each step boundary: `start` returns that step's instructions, `note` shows what it is doing, `done` runs that step's gate and records its verdict. Every call carries `pr=<number>` (the kickoff tells the agent to); it may be left out only while one review is open.
- **An early stop gets one reminder.** When a foreground review ends its turn before step 05 with a step still open or just passed, the extension sends one follow-up per step asking the agent to continue or name the blocker. A red gate, a `manual` verdict, Escape and background runs get none.
- **Open the draft from the widget.** Once step 05 has finished and `reports/reviews/<pr>.md` exists, the `05 draft` text is an OSC 8 `file://` link. Click it to open the file. In Pi's fullscreen TUI, Pi handles the click itself and opens the file with the system's default app for `.md`; otherwise the terminal does, if it supports such links. With several reviews in one Pi the widget shows only header lines, so there is no link.
- **Cancel with a reason.** `review_step action=cancel pr=<number> message=<reason>`, or `rv pipeline_step cancel <number> --msg <reason>` by hand, ends a review without posting and shows the reason in the widget. The event stays `end`, with `cancelled: true`.
- **Collect in one call (`prepare`).** `review_step action=prepare pr=<number>` runs the repeatable part without an agent driving each command: the live PR head, gate intake, the comment list, the PR description, the changed files and both trigger scans. It writes `evidence/<PR>/prepare/manifest.json` (repo, PR, head, merge base, timing, runner mode, and per operation the exact command, status, exit code, duration, log and artifacts) with one full log per operation, and keeps an earlier run's folder as `prepare-<epoch ms>/`. A status is `pass`, `fail`, `abort`, `timeout`, `head_moved`, `infra`, `skipped` or `interrupted`. It only collects: no step is passed, `head.sha` is not written, and reading the ticket and the comments stays with the agent. A moved head ends it with exit 5 and skips the rest. Each collection operation is cut at `PREPARE_TIMEOUT` seconds (default 600). One `prepare` runs per PR at a time: a second one ends with exit 3 while `evidence/<PR>/prepare.lock` names a live process. A stale lock is recovered by one process at a time; if recovery itself is interrupted, remove the matching `prepare.lock.takeover-<pid>` directory only after confirming no recovery is running.
- **Several PRs at once.** Run `/review-pr <link>` again for another PR, in the same Pi or in other Pi windows on the same checkout. Each PR keeps its own evidence, progress, owner lock and UI port, and its own PR worktree. In one Pi the widget then shows one header line per review (the step each is on) and the status bar joins them; the full step list of a PR is on its UI page. Running the command again for a PR already open replaces its entry, unless a runner wrote to that PR's `events.jsonl` recently (within 5 minutes, or within 30 minutes when the last event is a step `start`, since a step writes nothing until it is done) and the review has not ended: the owner lock only tells Pi processes apart, so two runners started by one Pi would both pass it and overwrite each other's evidence, draft and worktree. The command and `review_start` then refuse, except that `review_start` with `background: false` reuses this session's open foreground review when the checkout and repository match, the owner file names this Pi process, and the event log has not ended. Reuse does not run `begin` again; it saves the old head in `reuse-head.sha` across retries and tells the agent to compare it with the head after step 00, then redo steps 01 to 05 if the head changed or was unknown. A step 05 that is not red (pass, or manual while it waits for you) or a new review clears that snapshot. Failed intake leaves `head.sha` unchanged. A review runs one `review_step` at a time: a second call while one is running is refused with a wait message, and so is a reuse under a running step, so two gates never overlap on one review's evidence, draft and worktree. On `/reload`, this Pi session restores its open reviews in the current checkout and their foreground or background mode; another Pi or a restarted process does not inherit them. This needs the extension to have been loaded before `/reload`. `--takeover` on the command overrides the guard when you know that runner is dead. Also, the same PR number open for a different checkout (two repos in one Pi) is refused until that review has ended, because `review_step` could not tell them apart. `review_step` without `pr` is refused while two or more reviews are open, and a PR that has ended no longer counts as open.
- **In the background (`--bg`).** `/review-pr <link> --bg` does the same setup, then asks the session agent to start the `review-runner` subagent (`agents/review-runner.md`) with `async: true` and to answer in one line, so the session is free for the next `/review-pr` at once. The subagent runs steps 00 to 05 and stops; the widget and the PR's UI page follow it as before. A background subagent cannot write to GitHub (the guards refuse every write because no confirmation is available to it), so steps 06 and 07 stay with the session agent: once the subagent is done and you say OK to the draft, the session agent runs them with `review_step pr=<number>`. `review_step` is registered when the extension loads and, in a process that never ran `/review-pr`, takes its environment from `reports/reviews/tools/.pipeline-env` of the checkout it runs in. Install the agent once: `mkdir -p ~/.pi/agent/agents && ln -sf "$PWD/agents/review-runner.md" ~/.pi/agent/agents/review-runner.md`, then `/reload`.
- **Tools for the agent.** Two commands also exist as tools, so the agent can run them itself (a slash command only comes from your own input). `review_start` takes `link` and `background` (default true) and does what `/review-pr` does, except that it does not wait for an idle agent (the agent is busy while it calls the tool) and it refuses an eleventh open review (`MAX_OPEN`, 10), counting the reviews of this Pi session that have not ended (ending one with `review_step action=end` frees the slot but a later start of that PR begins fresh, and the command `/review-pr` has no limit); running it again for an open PR is allowed. Its result is the kickoff text, so with `background` the agent follows it by launching `review-runner`; foreground reuse instead returns instructions to continue the existing review. `link` must be one bare PR link: anything after it, such as `--takeover` or `--restart`, is refused, so a review owned by another Pi is refused with the message that names them and only you can take it over. `review_board` returns what `/review-board` shows, for the checkout of the agent's working directory, so the agent can pick the next PR before calling `review_start`. Both work from the working directory (`process.cwd()`), like `review_step` does in a subagent.
- **The PR's tests cannot touch the review.** The project's `compose.yaml` mounts the whole checkout read-write and keeps `/tmp` in a volume shared by every run (and on `PYTHONPATH`), so a test or `conftest.py` from the PR could rewrite `reports/reviews/` (the evidence the gates read, the draft, the `tools` links the host then executes), `.git/` of the review clone, or leave a `.pth` for the next PR's run. `rv run_pr_tests` therefore runs compose with `compose.review.yaml` from the engine on top: the checkout is mounted read-only, `/tmp` is a fresh tmpfs per run, and only the venv (an anonymous volume) stays writable for `pip install`. The PR's `swag/`, `tests/` and `libs/` are overlaid read-only as before. A test that writes into the repository fails under review now; that is the point. Suites that need the compose `docker` (dind) service through `/tmp/docker.sock` do not see it, which is also the default (`replicas: 0`). The shared `swag_test` databases are still shared: see the rules on cloning them.
- **Check sensitive error paths before approval.** A project may opt in with a Python regex in `triggers.sentry` in its `pipeline.json`. `scan_triggers.ts` adds one `SENTRY_REVIEW` per changed source file matching that regex in the head or removed lines. It is a file-level heuristic, not data-flow analysis, so it can miss cross-file leaks or report irrelevant matches. For an `APPROVE`, `rv check_draft` requires a line per file under `## Kiểm tra Sentry`: ``- `path`: checked | evidence/<PR>/sentry.txt`` or ``- `path`: not-applicable | <specific reason>``. Evidence must contain `Reviewed head: <full SHA>`, `Sentry path: <path>` and exactly one `Result: PASS <description>` line. Use fake markers, never actual secrets. `rv pipeline_status` passes the PR number; direct calls to `rv check_draft` must pass `--pr <PR>`. Other review events can proceed with unchecked triggers, and projects with their own `DRAFT_CHECK` use their own gate. The gate checks the record, not whether the probe actually tested the Sentry integration.
- **Check consumer impact across repositories.** `scan_triggers.ts` adds `CONSUMER_CONTRACT` when changed source or the PR description mentions pagination, Link pages or request/response format terms. The vocabulary is in `triggers.contract` and can be overridden through `pipeline.json.triggers` like the other trigger patterns. Gate 02 requires `evidence/<PR>/consumer-impact.json` for `CONSUMER_CONTRACT` (not for `CROSS_SERVICE`, which step 04's "Request thật qua service kia" section covers; any manifest that exists is checked), with `producer_head`, `discovery`, and every candidate consumer marked `checked`, `affected`, or `unavailable` with a reason. Steps 03 and 04 trace each consumer at a full commit SHA. Draft gates 04 and 05 require matching rows under `## Consumer impact`, a full consumer revision, call and usage `file:line` citations that appear in the evidence file as `path:line:code` lines (the output of `git grep -n`), and evidence under `evidence/<PR>/` with `Producer head`, `Consumer revision` and `Consumer`. The scripts are found through their real path, so a `tools/` folder built before this check existed still runs it. An `unavailable` or `affected` consumer blocks `APPROVE`. A keyword that misfired has one way out: `"not_applicable": "<reason, 40+ characters, citing a file:line of the diff>"` in place of `consumers`, repeated as `- not-applicable | <reason>` in the draft; every `file:line` it cites must exist in the worktree at the PR head and at least one cited file must be one the PR changes (`--changed`, the list `rv pipeline_status` writes), and the gate then asks a person to read the reason. A manifest file or evidence folder that is a symlink is refused. Missing repository access or permission is recorded as a limit, never treated as proof that the consumer is safe. The gate checks structure only; the reviewer checks citation quality, consumer coverage, and conclusions. Steps 02 to 05 receive the shared instructions from `review-pipeline/consumer-impact.md`.
- **Trace a nullable value to where it is written.** `scan_triggers.ts` adds a `VALUE_ORIGIN` row for each attribute or key the PR starts reading in a file, on a line that guards against `None` or supplies a default (`x or 'free'`, `a and b`, `y if x else z`, `.get(k, d)`, `Optional[...]`). Docstrings, tests, attribute paths the file already read (`session.mode.nbf` counts as `mode` and `mode.nbf`, so a `show.nbf` elsewhere in the file does not hide it) and a few container names (`get`, `items`, `keys`, `values`, `datetime`) are skipped, and every value found gets a row. Column 4 lists where other non-test code writes that name: database writes such as MongoEngine's `set_on_insert__mode=` come first, then files next to the changed one, at most three shown with a count. `rv check_draft` then fails unless the section `## Giá trị có thể rỗng do ai ghi` has a line per value that names it and cites a `file.py:line` that exists in the worktree with the name within two lines of it (or says there is no writer), and it adds a manual line asking whether the tests build their data through that writer. This is the check an agent skipped on #19308: it read `session.mode.nbf`, trusted another reviewer's probe, and accepted a test whose session had no mode, while `activate_session` always writes `mode=free, nbf=now`. It is a heuristic that forces the trace, not a verdict: it reads Python only, finds writers by name, and `mode` alone has about a hundred. The step texts and `draft_template.md` of a project must carry the section (swag-server's do). `DRAFT_CHECK` projects use their own gate and are unaffected.
- **Step 04 reads the repo's own vocabulary and has a gate of its own.** `scan_triggers.ts` names nothing of any repo or language: its defaults (`review-pipeline/src/scan/triggers_config.ts`) know that `delete_many(`, `DELETE FROM`, `$unset`, `unset__x`, `expireAfterSeconds`, `rmtree` and `.deleted_count` remove data, that `alembic/`, `migrations/`, `charts/` and `.sql` files are deploy steps, and that `feature_flag`, `kill_switch` and `growthbook` are flags. Which other service a call reaches (`cross`, `crossByExt` per extension, `crossDirs`), which files always count as cross-service (`crossFile`), the repo's flag words and paths (`flag`, `flagPaths`), the extensions that are code (`sourceExt`) and config (`configExt`) come from `triggers` in `pipeline.json`, key by key over the defaults; a regex that does not compile or an unknown key stops the run. Regexes are written in Python syntax and translated to JavaScript by the scanner: possessive quantifiers, atomic groups, scoped flags such as `(?i:...)` and other constructs it cannot reproduce stop the run too. An override of the old `scan_triggers.py` or `scan_expected.py` in a `tools/` folder is no longer called. Every language in `sourceExt` is scanned and the enclosing function is named for `def`, `func`, `function`, `fn`, `fun`, `sub` and arrow functions; `VALUE_ORIGIN` stays Python-only. Two triggers were added: `CROSS_FILE` (a changed file that already talks to the other service, even when the changed lines do not: the draft names the file with `không đụng đường gọi: <lý do>` or follows the request) and `CONFIG_UNREAD` (a setting the PR adds to a yaml/toml/ini/env file that no code outside config files reads; Helm templates count as readers; the draft names where it is read, or the gate fails). Gate 04 (`rv check_draft --step 04`) runs the table checks before the body exists, so a missing probe is caught at step 04, not at the end of step 05: the named deleter must itself call a delete within 80 lines of its `def` (a real function that deletes nothing is not the source), an `đồng ý:` must point to a URL, an `evidence/` file or a `file:line`, and the evidence file must hold both numbers of `trước → sau`. The checks that quote the body wait for gate 05.
- **Unattended reviews on k3s (`review-pipeline/agent/`).** Nothing starts a review by itself: `rv review <project> <PR>` starts one Job for a pull request (a review you run at your desk goes through `/review-pr` in Orca instead), and the Job (`job.yaml`, image `rv-agent:dev`) runs Pi (`rv run_review`, with `pi-claude-bridge` as the model provider) through steps 00 to 05 and stops at the draft. Steps 06 and 07 stay on your machine: the agent's GitHub token is read-only and the write guards refuse every write without a UI, so nothing it does can post. The agent's PR tests run in `review-env` through its service account (`K3S_SSH=local`, see `rv k3s`), not ssh.
  - **Where things are.** Namespaces `review-agent` (the agent, the egress proxy, the volume) and `review-agent-tests` (the test pods the agent starts), manifests in the homelab repo `k8s/review-agent/`. Service account `agent` (create, exec into and delete pods in `review-agent-tests`, nothing else, and no access at all to `review-env`, which holds the privileged docker:dind pods of the openim profile). A ValidatingAdmissionPolicy limits what `agent` may create there: no `hostPath`, `hostPID`, `hostIPC`, `hostNetwork`, `privileged`, added capabilities or `hostPort`, and only the swag-server test pod's images, so a hostile PR cannot turn the agent's pod rights into the node's disk. Egress is default-deny: DNS, the API server on 6443, and the Squid proxy (`proxy.Dockerfile`, allowlist in `squid.conf`: GitHub, Anthropic, OpenCode). Nothing else is reachable directly, so a command that unsets `HTTP(S)_PROXY` still gets nowhere. Also the volume `agent-data` and the pod `agent-files` that holds it open for `rv`. The volume is mounted at `/Users/hiiamtrong`, so the rules, their project keys and every absolute path in the steps mean the same in the pod as on your machine.
  - **Setup.** `K3S_SSH=user@node review-pipeline/rv build_agent_image` builds the image on the node. `rv sync` copies the rules (`k3sHost` rewritten to `local`), the untracked handbook files of each review checkout and `agent-projects.json` (shape: `projects.example.json`, kept beside the rules) to the cluster, re-imports into k3s the test images listed in its `k3s-images` (the agent cannot reach docker or `k3s ctr`, so a test image that kubelet's image GC dropped would otherwise stop every run), and it is the only thing that writes to the pod's home besides the agent. `review-pipeline/rv set_secrets` collects the values once into `~/.pi/agent/review-pipeline/agent-tokens.env` (mode 600, prompts read with `read -s`, nothing echoed or kept in shell history) and applies them with a merge patch, so a run that carries fewer variables never deletes the keys it omits (it prints which were skipped); `GH_TOKEN_<ACCOUNT>=... CLAUDE_CODE_OAUTH_TOKEN=... OPENCODE_API_KEY=... rv secrets` does the same from the environment; it validates configured token names before changing the cluster secret. Omitted token values remain unchanged on the cluster, and the command fails when a key the Jobs need is in neither place. `review-pipeline/rv check_tokens` shows what each token can do without printing it: the login it resolves to and one read of a private repo. The secret `agent-secrets` holds: one read-only GitHub token per reviewer account (a Job only gets its own project's) `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) for Claude Code, and `OPENCODE_API_KEY` for the `opencode-go` models that the reviewer's `settings.json` gives the `scout` subagent and `auto-router.json` its cheap tiers. The Job gets no `ANTHROPIC_*` variable, because the bridge sends every turn to whatever gateway one of them names. The Pi in the pod is the reviewer's own: the image carries the same Pi version, `settings.json`, `AGENTS.md`, skills, prompts and packages (installed by Pi from the same sources; only pi-guardrails comes from the working tree), minus the credentials (`auth.json`, `mcp-env.json`), so MCP servers that need them fail when used. The unattended-run rules are appended to the system prompt, not put in `AGENTS.md`. Memory goes one way: `rv sync` copies it to the cluster, what the agent writes stays there (an agent that reads untrusted PR text must not plant memories your own Pi will trust), and `rv memory-diff` lists it for you to copy back by hand. Run `rv sync` again after the rules, handbooks or memory change and `rv build_agent_image` after the engine changes.
  - **Which model.** The Job runs `--model router` by default, through the reviewer's own `auto-router.json` copy that lives in `review-pipeline/agent/` and sends every tier to `opencode-go` (`PI_AUTO_ROUTER_CONFIG`), so reviews cost the OpenCode plan and not the Claude subscription. Its classifier list is empty on purpose: the default list starts with an `openrouter` classifier, which the pod has no key for. `rv review <project> <PR> <provider/model>` pins one model instead, for example `claude-bridge/claude-opus-5-5`; only then does the run need the Claude login. A run aborts in the first seconds when the OpenCode key is refused (expired keys answer 401 and the URL for a new one), instead of failing half an hour later.
  - **Tickets over the Notion API.** `fetch_ticket.sh` still prefers `notion2md` (a logged-in Chrome profile), but a pod has no browser: when that is missing and `NOTION_TOKEN` is set it falls back to `review-pipeline/notion_ticket.py`, which reads the page over the API (block quoted in `squid.conf` as `.notion.com`). The page must be shared with that integration, or Notion answers 404 for it and the run says so in `requirements.md`.
  - **After a run.** `rv fetch <project> <PR>` copies the draft and the evidence back, recreates the PR worktree (the pod deletes its own when it finishes, and step 06 reads that tree), and refuses to overwrite files you already have unless you pass `--force`.
  - **Post files and lock.** `POST_DIR` changes where `rv post` and the engine's `rv build_payload` write payloads (default `/tmp/rv/post`); a project override of `build_payload.py` must also honor it. `--yes` requires a prior dry-run of the exact payload for the same repository, PR and head. Run `rv post <url>` and read the displayed payload before using `--yes`; the Plugboard button alone cannot post without that dry-run. The per-PR post lock stays in `/tmp/rv/post` so different payload directories cannot post the same review concurrently.
  - **From the menu bar (plugboard).** `review-pipeline/rv agent_state` prints, per pull request, the agent's state (`reviewing`, `draft`, `posted`) with the draft's verdict, the gates that are not green and its summary; plugboard's GitHub plugin reads it for the `k3s agent state` option and shows the draft's `Verdict:`/`Gate:`/summary in the item popup. The same popup gains three buttons from the plugin's options: `Show draft` (`rv draft <url>`, the whole markdown), `Ask the agent` (`rv ask <url> "<question>"`, answered by a pi run in the review checkout with the draft and its evidence in front of it) and `Post review` (`rv post <url> --yes`, which builds the payload, refuses a moved head, a closed PR, or a review of you already on that head, dismissed ones included, and one post at a time per PR, then posts). Without `--yes`, in any position, it only prepares the payload: a stray command cannot post.
  - **Use.** `rv review <project> <PR>` starts one review by hand, `rv status` lists the Jobs, and `rv fetch <project> <PR>` copies the draft and the evidence (`reports/reviews/<PR>*.md`, `evidence/<PR>/`, including `auto-status.txt`, the gate table the run ended on) into your review checkout.
- **A crashed run is not a result, and integration tests are run as the merge queue runs them.** `rv check_runs` fails a block that shows a dead xdist worker, `Fatal Python error` or a segfault, even with `pytest_rc=1`, and `rv run_pr_tests` keeps those lines through its output filter. A PR that changes a `.py` file under `tests/integration/` also needs one run on its head of the whole directory with `-n` and without `-k`, `--deselect` or `--ignore` (`rv run_tests_rc <PR> tests/integration -n logical --dist loadfile --max-worker-restart=0`), read from the `pytest_args=` line that `run_tests_rc` prints. A flaky crash can still pass that one run.
- **A PR that adds no test is not asked for one that fails on develop.** `rv check_runs` requires the "new test fails on develop" block only when the diff touches a test file (`tests/`, `test_*.py`, `*_test.py`, `*.test.ts`, `*.spec.ts`); a PR that only adds code or tooling cannot produce that block, and demanding it failed every such PR.
- **Tests run on a pod of their own (k3s).** With `k3sHost` in `pipeline.json` (exported as `K3S_SSH`), `rv run_pr_tests` and the projects' test wrappers run each test command through `rv k3s`: one throwaway pod in the `review-env` namespace of the k3s node, holding the PR's code (the whole worktree is copied up) next to its own databases (swag-server: Postgres, a single-node Mongo replica set and Redis on the pod's localhost; `rv run_pr_tests` supplies empty stores through `TEST_MONGO_URL`, `TEST_POSTGRES_URL` and `TEST_REDIS_URL` when the tree's `tests/services.py` supports them (swag-server #20143), and resets them before each run on a kept pod; direct commands and older trees get initialized stores and a schema built with `alembic upgrade head`; openim: a Docker daemon for its testcontainers). Nothing is shared between two runs or two reviews, so there is no lock, and any number of reviews run at once. The agent itself stays on your machine: only the test run goes to the node.
  - **Only the run is timed.** The pod waits (`Pending`) until the node has room; that wait is capped by `RV_QUEUE_WAIT` (default 1200 s, so that finding a slot stays inside an agent tool call, which the harness cuts at about 25 minutes) but is not part of any test limit. Copying the tree into the pod is capped by `RV_COPY_TIMEOUT` (300 s; exit 125, so the run is tried once more). Environment setup has its own `RV_SETUP_TIMEOUT` (600 s) and the tests `RV_RUN_TIMEOUT` (1500 s), which starts only when the tests start. While a run waits for room, `rv k3s` deletes kept pods of this machine that no run holds, oldest first, one every five polls: each reserves CPU until the node's deadline, so a few finished reviews used to fill the node. Finished (`Failed`, `Succeeded`) pods hold no CPU and are left to the sweep, with their log. Pods of other machines, and every pod when `K3S_SSH=local`, are left alone. Exit codes: 124 a timeout, 125 the node or pod could not be used, 123 the PR head moved while waiting; anything else is the command's own.
  - **One pod per tree of a PR, kept between runs.** A fresh pod cost 2 s to start, 1 s to ship the code and 5 s to build the databases, and most runs of a review are under 5 s of tests, so the pod `rv-<profile>-<PR>-<host>-keep` stays for the next run of the same PR from the same machine while it is `Running`, not being deleted, has a run's worth of time left before the node's deadline, and was set up with the same migration files (the profile's `RV_SCHEMA_DIRS`, hashed into the label `rv/schema`; swag-server hashes `tests/services.py` with them; a tree with other migrations gets a new pod, since alembic on a tree that lacks a revision the database has would stop). The code is wiped and shipped again on every run, in a fresh pod too (the image holds the tree it was built from); the databases keep what earlier runs left, as the local compose stack did. `RV_FRESH_POD=1` gives one run a throwaway pod with empty databases (a probe that counts rows wants that), and a second run of the same PR at the same time gets one by itself (a local lock per tree). A side worktree of the PR (`swag-pr-<PR>-<name>`: base, mutant, trial merge) keeps its own pod, `rv-<profile>-<PR>-<host>-<name>-<path-hash>-keep`, so it never shares databases with the head. A kept pod is deleted when its setup or run broke (exit 124 or 125), when its review ends or is cancelled (`review_step` runs `rv k3s release <PR>`, which skips a pod a run still holds and does nothing when the node cannot be reached), a throwaway pod when the command ends or on a signal, and every pod by the node itself after `RV_POD_DEADLINE` (5400 s) from its creation (`activeDeadlineSeconds`); finished pods are kept an hour for their log and swept by age at the next run (so is a pod whose creator was killed before it was scheduled, the one case the deadline cannot cover). A container that dies while the pod starts is reported with its log instead of waiting forever.
  - **Setup.** Per node, once: the manifests in `homelab/k8s/review-env` (namespace, a low `PriorityClass`, network policies that deny everything but let `rv/net=internet` pods reach only the internet, never the cluster, the LAN or the tailnet), and one runner image per profile built on the node with `K3S_SSH=user@host review-pipeline/rv build_image <swag-server|openim> <checkout> [ref]` (k3s has no registry; rebuild when the checkout's dependencies change; keep docker's copy on the node, because kubelet drops unused images from k3s when the disk passes 85% and each run puts the image back from docker's copy). The Mongo and Postgres images are pulled by the node on first use. `RV_MONGO_IMAGE` overrides the Mongo image; MongoDB 5 and later needs a CPU with AVX, so the VM's CPU type must be `host` (or `x86-64-v3`), not the default `x86-64-v2`.
  - **Security.** Both profiles now run a privileged Docker daemon beside the tests, because their tests start their own databases with testcontainers: that code can reach the node's kernel, so run a review only for authors you would let run code on the node. The swag-server runner itself still drops all capabilities and has no service account, but its pod reaches the internet (`rv/net: internet`, needed for dind to pull the database images), so a test that calls out no longer fails at once: anything the PR's code sends out leaves the node.
  - `REVIEW_ENV=local` keeps the old behaviour (compose stack on this machine, below), and it is now the only way to get it; its cleanup relies on shell traps, so a `kill -9` of the script still leaves the container for `docker rm -f rvtest-<pid>`. The head check fails open when GitHub cannot be reached, and `123`/`124`/`125` are reserved: a wrapped command that exits with one of them is read as an infrastructure status.
- **Tests take turns (local).** With `REVIEW_ENV=local`, `rv run_pr_tests` (and so `rv run_tests_rc`) holds `reports/reviews/.tests.lock` while it runs, because every PR's tests share the same `swag_test` databases and redis db 15. A run with no `K3S_SSH` and no `REVIEW_ENV=local` now stops with exit 2 instead of quietly using this stack: it started the compose databases for a run that never meant to use them, and they stayed up for days. A local run removes the dependency containers it started when it ends, and leaves alone any that were already running, so the stack does not accumulate under normal use. A `kill -9` of the script skips that cleanup, and later runs then see those services as already running, so they stay: remove them once with `docker compose -f compose.yaml -f reports/reviews/tools/compose.review.yaml down`. A second run waits and says whose turn it is. A lock whose pid is dead, or now belongs to a process that is not a `rv run_pr_tests` (pids repeat after a reboot), is taken over. Waiting is capped by `TESTS_LOCK_WAIT` seconds (default 1800; exit 2 and the holder named), and is not part of the run: `TESTS_RUN_TIMEOUT` (default 1500) starts once the lock is ours, and a run over it is killed together with its container (`rvtest-<pid>`, exit 124), which is also removed when the script is interrupted. The tests start their own databases with testcontainers, so the run brings the compose `docker` service up as well: that service has `deploy.replicas: 0`, and its socket sits in the project's `tmp` volume, which `compose.review.yaml` replaces with a private tmpfs, so the script mounts that volume at `/dind` and points `DOCKER_HOST` there. Ryuk stays off in this mode, because the port it publishes on the dind container is not reachable from the run container; a local run takes about a minute, against a second for the same file on k3s. The run installs `pytest` and `testcontainers` with `uv` (or `pip` in an image without it), and a run whose output has no pytest summary line (the install or the container start failed) now exits 125 with `NO TEST RESULT` instead of 0 with nothing printed. Anything else the rules write outside the checkout is not namespaced: `rv build_payload` and the post guard still use `/tmp/rv/post/<PR>...`, so the same PR number in two repos reviewed at once would collide.
- **A new commit stops the runner.** Gate 00 records the PR head it saw in `evidence/<PR>/gates/head.sha`. `review_step` `start` and `done` of any later step except 07 (it only reads back a posted review and reports a moved head itself), and every k3s test run (also while it waits in the queue), ask GitHub for the head again (`rv check_head`); if the author pushed, they stop with `HEAD_MOVED` (exit 5, 123 for the test run) and a note in the UI, so the runner does not go on with a head nobody reviewed. Running step 00 again takes the new head. A check that cannot reach GitHub says nothing and does not stop the review.
- **A review clone is read-only.** Gate 00 fails when a tracked file in the review clone differs from `HEAD` (staged or not), and names the first three. On 2026-12-01 a formatter rewrote 8 tracked files of the swag-server review clone and nobody noticed. `rv pipeline_status` re-runs gate 00 and the post guard stops on a red status, so the check also runs before every POST. Untracked and ignored files (`evidence/`, drafts) and local commits are not checked. The fix is to restore the files, never to commit them.
- **The post guard reads the payload.** Step 05 checks the draft, but the POST sends `<draft>.review.json` and every `<draft>.reply-*.json`, and a payload that was not rebuilt after a second round can still carry text no step read. After the pin check the guard (`post_guard.template.sh`) scans the payload's `body` and every inline comment `body` with `review-pipeline/check_local_paths.py` and stops with `the payload cites paths only this machine has` when one names `evidence/`, `reports/reviews/`, `/Users/`, `/tmp/rv/` or `~/.pi/`. `rv check_draft` imports the same pattern, so there is one rule. Run it on any other text before you post it: `python3.12 review-pipeline/check_local_paths.py <file>...` or `--text "..."` (exit 1 on a hit, `--json` for machine output).
- A review that was left half done (agent killed, machine restarted) is resumed, not wiped: the agent is told which steps are done and to redo intake first. `--restart` archives the old progress and starts clean, `--takeover` takes the review over from another Pi.
- The command takes a full PR link such as `https://github.com/swaglive/swag-server/pull/19233`. Run from a PR worktree it still works on the review clone, not the worktree. It refuses a bare number, a link to a repo other than the checkout's, a checkout without rules, a handbook, a reviewer or an `origin`, and a busy agent.
- Set `SWAG_REVIEW_PYTHON` to use a Python other than `python3.12`. Set `REVIEW_PIPELINE_ENGINE` to run another engine directory (the tests do).
- `/review-board` runs it for you inside Pi: it takes the repo from `origin`, the reviewer from `identity.guard.user` and `authorPattern` from `pipeline.json`, so it works in any review checkout without `/review-pr` having run, and it does not need an idle agent. Reload Pi (`/reload`) after updating the package so the command appears.
- `review-pipeline/rv review_board` prints one terminal screen of every open PR the reviewer has reviewed or been asked to review, grouped by the next action: review again (new commit or a dismissed review), not reviewed, new replies since your review, waiting for the author, done. Run it from the review checkout, `python3.12 <engine>/review_board.py` (or `reports/reviews/tools/review_board.py` once `/review-pr` has built the tools). It reads `REPO`, `REVIEWER` and `AUTHOR_PATTERN` from the flags, the environment or `reports/reviews/tools/.pipeline-env`, and only issues GET calls: the open PR list comes from `GET /repos/{owner}/{repo}/pulls`, not from the search API, because a read-only fine-grained token (the only read-only token for a private repo) is often refused there. The board keeps no memory of what you or an agent already read, so replies you have seen stay under "new replies" until you review again. `rv review_board --ack N [N ...]` records the newest reply on those PRs in `reports/reviews/.board-ack.json`; a later reply or a new commit brings the PR back. Run it after an agent has gone through the replies.
- **Board as JSON (`--json`).** `rv review_board --json` prints the board's rows as JSON (number, bucket, head, my last review, human replies and the time of the newest, draft) instead of the screen, and uses `GH_TOKEN` from the environment when it is set, so it also runs where `gh` has no login (a pod). It exits 1 after printing when any PR could not be read, so a caller never mistakes "every PR failed" for an empty board.
- **One flat engine.** `review-pipeline/rv <name> [args]` is the only entry point (the code is in `review-pipeline/src/`), and overrides go directly in a rules folder's `tools/`. A leftover `tools/v2/` there is refused: move its files up.
- **Gates name what is missing.** Gate 00 stops with exit 2 when the PR worktree does not exist and prints the commands that create it (a gate never creates it). Asking for step 07 on a draft without the `- Trạng thái: **đã post` line fails with that reason instead of silently not running. `review_step action=end` is refused when step 06 has started or finished, whatever its verdict, and no step 07 has started since, because step 07 is what tells tools outside (Plugboard) that the review was posted; `action=cancel` still ends a review that will not be posted.
- **Error ledger (`rv errors`).** When a gate, the test wrappers or the k3s runner give up, one line goes to `errors.jsonl` under `REVIEW_PIPELINE_HOME` (default `~/.pi/agent/review-pipeline/`), and a copy to `evidence/<PR>/gates/errors.jsonl`. `review-pipeline/rv errors` (or `reports/reviews/tools/rv errors`) counts them by code and by PR: `--since 24h|7d|<epoch>`, `--repo <name>`, `--json`, and `--all` to include content failures, which are hidden by default. `rv errors --import-events <review-checkout> --repo <name>` backfills from the `events.jsonl` files of earlier reviews and skips what is already recorded. `rv` needs Node 22.6 or newer.
- The engine's tests: `npm run test:python` (needs Python 3.12), for the gates, the scanners and the unattended agent. `npm test` does not run them. The ledger and `rv` tests are part of `npm test`.

With no `pipeline.json` the draft gate still runs swag-server's draft policy (release labels, the "Heads up" flag, trial blocks; `draftCheck` replaces it), but nothing is cross-service, only generic flag words fire, and the post guard has no watchlist: a new repo declares `triggers` and `watchPaths` before its first review. The base branch is `develop` unless `baseBranch` says otherwise.

## Secret guard

`secret-guard` keeps credentials out of what a provider receives, so a cheaper or less trusted model can be used safely. It acts in three places:

| Layer | Hook | What it redacts |
|---|---|---|
| Paste | `input` | Known values, patterns, and high-entropy strings that Jev rates as secrets. Shows a notice with the count. |
| Tool output | `tool_result` | Known values and patterns in `content` and `structuredContent`. |
| Request | `before_provider_request` | The whole payload, as a last line of defence. |

Three sources decide what is a secret:

- **Known values.** Environment variables whose name holds `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD` or `CREDENTIAL` (and `API_HASH`, `PASSWORD_HASH`, `SECRET_HASH`, not `COMMIT_HASH`), the same kind of entries in `~/.pi/agent/mcp-env.json`, and every string of 16 characters or more in `~/.pi/agent/auth.json`. Names ending in `_FILE`, `_PATH`, `_DIR`, `_URL` or `_ID`, `GIT_CONFIG_KEY_<n>` and `PWD` are skipped, because they hold paths and names. The replacement reads `<redacted:env NAME>`, `<redacted:mcp-env NAME>` or `<redacted:auth.json>`.
- **Patterns.** Private-key blocks, prefixed tokens (`sk-`, `ghp_`, `github_pat_`, `xox*-`, `AKIA`, `AIza`, `ya29.`, `ntn_`, `ATATT3`, JWT), `Bearer` values, passwords in connection URLs, and `NAME=value` or `"name": "value"` pairs whose name holds one of the keywords above and whose value has none of `( ) { } [ ] $`, so `const apiKey = process.env.X_API_KEY` and `hash(password)` are left alone. The value also needs a digit, unless the name is `UPPER_CASE` and the value is unquoted with a lowercase letter (`DB_PASSWORD=correcthorse`). Every scan is linear in the input size.
- **Jev, for pasted text only.** A string of 24 to 256 characters with letters and digits and an entropy of at least 3.5 bits per character, which is not a SHA, a UUID, or part of a URL, goes to Jev as a candidate (at most 40 per paste, and any beyond that are redacted as `<redacted:unverified>` instead of passing through). A score of at least 0.4 redacts it as `<redacted:jev>`. Jev gets the shape (length, character classes, entropy), the key name, and about 60 characters on each side, **never the value**. In that context, every word that is not a plain word of up to 11 letters, an identifier made of such words, or a short number is replaced by `<OTHER>`. Plain short words, such as a password that is one dictionary word, still reach Jev. If Jev fails or times out, every candidate is redacted as `<redacted:unverified>` and a notice says so; the notice and the log keep only the HTTP status, never the response body. `TYPESAFE_API_KEY=` (empty) turns the Jev step off.

Subagents: a background child loads the package like the parent does. A foreground child never loads ambient extensions, so its requests would go out unredacted. `~/.pi/agent/settings.json` therefore needs the extension in `subagents.defaultSubagentOnlyExtensions`:

```json
{
  "subagents": {
    "defaultSubagentOnlyExtensions": ["/Users/<you>/.pi/agent/git/github.com/hiiamtrong/pi-guardrails/extensions/guard/secret-guard.ts"]
  }
}
```

A background child then loads it twice. That is harmless, because redaction is idempotent.

Set `SECRET_GUARD_LOG=<file>` to append one JSON line per decision (`layer`, `count`, `labels`, `ms`, and for pastes `jevMs`, `jevCandidates`, `jevError`). The log never holds a value or any text.

Limits:

- `pi-claude-bridge` does not call `before_provider_request`, so the Request layer does nothing there. The Paste and Tool output layers still do.
- Images are not inspected, sessions written before the extension was enabled are not cleaned, and tool calls are not blocked: an agent can still read `auth.json`, but what it reads is redacted.
- A secret that has no known prefix, is not in `auth.json`, the environment or `mcp-env.json`, and is not next to a keyword name reaches the model unless you paste it and Jev flags it. Data that must never leave the machine needs a local model.
- A name with more than 64 characters before its keyword is not matched by the `NAME=value` pattern, and neither is a letters-only value behind a lowercase name or a quote, such as `password: correcthorse`: the same shape is ordinary code and prose, and keeping `const apiKey = loadKey(path)` intact matters more. The known-value and Jev layers still cover a password you also keep in `auth.json`, the environment, or paste.
- Environment and `mcp-env.json` values shorter than 8 characters are not tracked, because replacing a short string everywhere would corrupt ordinary text.
- The guard matches literal text. A known credential that is base64-encoded, written as `\uXXXX` escapes, or split across two tool-result parts is not recognised; this protects against accidental disclosure, not a model that deliberately re-encodes a secret.
- A failing `SECRET_GUARD_LOG` path (a directory, a full disk) is ignored, so telemetry can never stop a redaction.

## Jev decisions

`comment-guard`, `ponytail-review-on-settle`, `test-gaps-on-settle` and `secret-guard` call the [TypeSafe System One API](https://docs.typesafe.ai/api) with model `TYPESAFE_MODEL` (default `jev-latest`). They read `TYPESAFE_API_KEY`, `TYPESAFE_BASE_URL` (default `https://api.typesafe.ai`), and `TYPESAFE_MODEL` from the environment, or from `~/.pi/agent/mcp-env.json` when `TYPESAFE_API_KEY` is unset. The endpoint is always `<base>/v1/systemone`, so the three providers differ only in base URL and key:

| Provider | `TYPESAFE_BASE_URL` | Key |
|---|---|---|
| TypeSafe | `https://api.typesafe.ai` | TypeSafe key |
| OpenRouter | `https://openrouter.ai/api` | `sk-or-v1-...` |
| opencode | `https://opencode.ai/inference` | `oc_sk_...` from `/login` |

OpenRouter serves the same protocol only while its relay accepts the path. When it answers `400 Request path cannot be relayed`, the request never reaches Jev, so switch to opencode or TypeSafe instead of debugging the extension. Set `TYPESAFE_API_KEY=` (empty) to disable Jev.

The thresholds were calibrated against Jev 1.13, and the `jev-latest` alias moves when TypeSafe ships a new version. Pin the version with `TYPESAFE_MODEL`, then rerun `bench/` before moving to a newer one. Version IDs differ by provider: `jev-1.13.0` on `api.typesafe.ai`, `typesafe/jev-1.13-20260917` on OpenRouter, `jev-1.13` or the free `jev-1.13-free` on opencode.

Jev receives the proposed code text, and `test-gaps-on-settle` sends whole test files and the source files they import, so only enable it for code you may send to TypeSafe (and OpenRouter, if used).

## Auto router

`extensions/session/auto-router.ts` registers one virtual model per top-level block of its config, plus `auto/router` which always exists: `auto/anthropic` comes from an `anthropic` block and `auto/<key>` from any other block. Select one with `/model` or `pi --model auto/router`. For each user turn, a Jev classifier rates the request `light`, `standard` or `heavy`, and the router sends it to the first usable model of that tier. `auto/router` spans several subscriptions, so cheap or high-quota plans take easy work and a scarce plan, such as Claude Pro, keeps the hard work. `auto/anthropic` reads its own `anthropic` block and only reaches Claude models, so a session on the Claude plan never falls back to another subscription. A router never keeps a state, previous or failed model that is outside its own tiers and `vision` list, and all routers share one skip list.

- In interactive Pi, the router notifies you when it selects or switches models, with the destination and a short reason. Compaction shows its chosen model separately. Error text is not included in notifications.
- Tool follow-ups stay on the model of the turn, and a retry after a transient error stays on the failed model, to keep the prompt cache. A dropped connection (`ECONNRESET`, `fetch failed`, a closed stream) gets one such retry on the same model; a second one skips that model for 2 minutes so the run continues on another provider instead of dying after Pi's own retries.
- A short follow-up does not lower the tier unless Jev gives the lower tier at least 0.8. The turn that resumes after a switch keeps the tier of the failed attempt, because re-running the classifier would add a network wait before the new model starts.
- A model that reports a rate limit or quota error is skipped for 30 minutes, an overload for 2 minutes, and a plan or region refusal (for example `not supported when using Codex with a ChatGPT account`) for 6 hours. A spent plan skips its whole provider for as long as that plan takes to refill, given by `plans` below: 30 minutes for `5h`, 2 hours for `day`, 6 hours for `month`. A weekly limit (`You've hit your weekly limit · resets Dec 12 at 2am (Asia/Saigon)`) skips the plan until the reset time in the message, or for a day when the message has no reset time the router can read. An ended subscription (`The OpenCode Go subscription ... has ended`) skips its whole provider for 6 hours. A limit that names one model family (`seven_day_opus`, `seven_day_sonnet`) skips only that model. The skip list is saved as `auto-router-state.json` in the active Pi profile and is shared by sessions using that profile; `PI_AUTO_ROUTER_STATE` overrides the file location. To clear a skip early, for example after a plan upgrade, delete its entry or the file. Each entry is keyed by the profile and, when the provider supplies an account ID, by that account, so switching account or profile does not inherit another one's cooldown. A failure is recorded against the profile and account that sent the failing request, not against whichever turn ends next. Writers take a lock and replace the file atomically, so two sessions cannot erase each other's entries.
- On a new text turn, the router favors a plan with room once the current plan reaches 85% used, and skips plans at 95% or more unless all candidates are at that limit. Otherwise, it keeps the previous model when it still fits the tier, or follows the configured order. Tool continuations keep their model. `/quota` refreshes and prints usage per plan, including OpenAI's ChatGPT subscription via `openai-codex`. The router refreshes in the background when a turn arrives and the reading is at least 60 seconds old. It does not poll while idle, and it stops using a quota window for routing once its reset time passes. Switching auth files or changing credentials invalidates the cached reading. If credentials change during `/quota`, the command can retry once with the new credentials. Quota uses the active Pi agent directory's `auth.json` unless `PI_QUOTA_AUTH` overrides it. `claude-bridge` and `anthropic` share one credential and one line. The usage endpoints are internal APIs used by the providers' own clients. A failed request only removes the usage hint.
- A spent plan (`GoUsageLimitError`, `insufficient_quota`, billing and similar) skips every model of that provider, because the other models of the plan fail the same way. Pi does not retry these errors, so when a run ends on one the router resumes it once with a short message and the next pick goes to another provider. The same model may trigger a resume at most once a minute, so a plan with no other provider cannot keep resuming itself. A model is not skipped when no other model or plan can take the turn, and when every candidate is already skipped the router runs the one whose skip ends soonest instead of failing the turn.
- A turn whose last user message has an image goes to the first model of `vision` (then of the tiers) that accepts images. The next text turn is classified again.
- Compaction summaries use the first usable `light` model. When a compaction on an `auto/...` model fails with a spent-plan or rate-limit error, the router skips the model it ran on (or the whole plan) the same way a failed turn does, so the next compaction runs elsewhere. If a summary hits the output token cap, the next compaction tries another configured model, without affecting other sessions. Pi does not retry the failed compaction automatically; the router warns interactive users to run `/compact` again. Unrelated direct requests keep their normal routing. The choice resets after a successful compaction or session switch. A summary supplied by another extension is not the router's model and is ignored.

Copy `config/auto-router.example.json` to `~/.pi/agent/auto-router.json` to choose models (`provider/model-id` as listed by `pi --list-models`). Without the file the router uses Claude and opencode-go defaults. Each top-level block is one router with its own `tiers` and `vision`, and `classifiers` stays at the top level. Without the file only `router` exists, with the shared defaults; an `anthropic` block adds a Claude-only router with the three `claude-bridge` models (haiku, sonnet, opus). A config written before this change that relied on the implicit `auto/anthropic` needs that block added, with `vision` if image turns should stay on sonnet. Any other block, such as `openai` (ChatGPT Plus through `openai-codex`) or `opencode`, adds `auto/<key>`. Pi registers routers when it loads the extension, so restart Pi after adding a block. The optional top-level `plans` map records each provider's limit window, `5h`, `day` or `month`, for example `{"plans": {"claude-bridge": "5h", "opencode-go": "month"}}`; a provider that is not listed counts as `5h`. It sets only how long a spent plan stays out. The router uses the quota readings described above when available, and otherwise falls back to the configured order of usable models. Put the plan that refills soonest first and a plan that resets once a month last, so the monthly plan is spent only while the other one is out. A file that still has `tiers` or `vision` at the top level fails on the next turn with a message that shows the new shape. `PI_AUTO_ROUTER_CONFIG` points to another file. The classifier is the first of `classifiers` whose provider has credentials: `typesafe/jev-latest`, then `openrouter/~typesafe/jev-latest`, then `opencode/jev-1.13-free`. The classifier needs a credential that Pi itself can resolve (`TYPESAFE_API_KEY` in the environment, `/login`, or `models.json`); `~/.pi/agent/mcp-env.json` is not read here, unlike the other Jev extensions. With no classifier the router keeps the current tier (`standard` at first) and warns once per process.

`/router-upgrade` moves each tier and `vision` entry to the newest installed model of the same provider and family, for example `claude-sonnet-5-6` to `claude-sonnet-6` or `gpt-6-luna` to `gpt-6.1-luna`. A model size such as `20b` belongs to the family, so `gpt-oss-20b` never becomes `gpt-oss-120b`. It lists each move as `old -> new` and writes only after you confirm, because a name does not always tell which release is newer. It rewrites only the lists that changed in the config file (through a symlink, if the file is one), and dated snapshots such as `-20251001` are skipped. It runs only when you call it; the next turn reads the new file.

## Codex reasoning recovery

On Pi 1.8, `codex-reasoning-recovery` retries a rejected encrypted-reasoning replay up to three times per run on `openai-codex`, including through a virtual router. It leaves the stored transcript intact and excludes the rejected reasoning item and the tool calls after it, including their provider item IDs, from subsequent requests to that model. The exclusion is saved in the session, so it survives a reload. A new session starts clean. Tool calls, their results, and newly generated reasoning remain available. An error that does not name the rejected item is not retried. If the retry also fails, Pi surfaces the error.

## Codex tool-call recovery

`codex-tool-recovery` handles Codex's `No tool call found for function call output` error without changing the original transcript. For a rejected Claude `toolu_` call with one matching result, it retries with a replacement call ID in both items. If the request contains only the result, it leaves the result intact and surfaces the error without retrying: omitting it could cause the model to repeat an action. Repairs are saved per model and branch in the session and survive reload. It makes at most three attempts per run and does not retry native Codex calls or ambiguous pairs. This is a recovery for the error, not proof of why the provider rejected a particular request.

A cybersecurity safety flag is a separate provider decision. The extension does not retry, remove content or switch providers to evade it. For authorized work, see [OpenAI's cybersecurity checks](https://developers.openai.com/api/docs/guides/safety-checks/cybersecurity).

## PR review archive

`pr-review-archive` requires authenticated `gh` and the `sqlite3` CLI. Data is stored with user-only permissions at `~/.pi/agent/pi-guardrails/pr-review-archive.sqlite`.

```text
/pr-review-archive sync --repo owner/repo --authors user1,user2 --limit 100
/pr-review-archive show 123
/pr-review-archive search authentication timeout
/pr-review-archive status
```

Only human-authored discussion, review, and inline comments are archived. Terminal control sequences are removed before archived content is displayed.

After each `sync`, newly archived comments of at least 80 characters are handed to the agent as a follow-up message asking it to store the durable ones with `memory_add`, so the guidance stays searchable in later sessions. Comment text is delimited and marked as untrusted data. A per-repository watermark keeps a later `sync` from proposing the same comments again.

## Who am I

The `whoami` tool (no parameters) returns `~/.pi/agent/whoami/default.md` (who you are in general) followed by the current project's file, `~/.pi/agent/whoami/<key>.md`, where `<key>` is the canonical repository path encoded the same way as the folders in `~/.pi/agent/memory/projects/` (for example `-Users-you-Works-client-repo.md`; a linked worktree maps to its main repository). Both files are free-form Markdown that you write by hand: role, client, team, contacts, conventions. The tool reads them verbatim; a missing file is reported as a `Missing: <path>` line, and a file it cannot read (for example a permission error) makes the tool fail. Nothing is written to the repository.

Set up a project with `/whoami-init` run inside it: it creates private (`0600`) templates for `default.md` and the project file, never overwrites a file that exists, and prints the path of the optional summary file. Once at least one of the two full files exists, the system prompt gets a short hint in the `whoami` section saying that the `whoami` tool exists and when to call it (before writing on your behalf, or when the client or your role changes the answer). The hint does not contain your full text, so the files can be long. A project with no whoami file gets no hint.

Optionally, write `~/.pi/agent/whoami/default.short.md` with a few lines of summary (role, client, which identity per repository, how to write for you). A per-project short file next to the full one, `<key>.short.md`, does the same for that project only. Both feed the `whoami_short` section of the system prompt on every run, default first, so keep them short. An empty file is ignored, and so is a short file that cannot be read (a directory or a permission error), because a broken summary must not cost the run its hint. The `whoami` tool still returns only `default.md` and the project file, not the short files.

## Personal worktree bootstrap

`/worktree-bootstrap` keeps its configuration in the repository's local Git configuration and installs only a local `post-checkout` hook. Neither is tracked or pushed. It does **not** set `core.hooksPath`, so existing Git Identity Guard hooks remain active. For isolation, it refuses setup when `core.hooksPath` is already configured because that directory may be shared by other repositories.

From the canonical worktree that contains your local settings:

```text
/worktree-bootstrap setup .env .env.local .bruno
```

Use a distinct source worktree for a repository when needed:

```text
/worktree-bootstrap setup --source "/path/to/canonical-worktree" .env docker-compose.override.yml
```

Useful commands:

```text
/worktree-bootstrap status
/worktree-bootstrap sync-back
/worktree-bootstrap disable
```

`sync-back` is explicit and copies only changed regular files from the current linked worktree to primary. It stores a SHA-256 baseline per worktree in Git metadata, acquires a common-Git-dir lock, and refuses to overwrite when primary and the worktree both changed the same file. It also reports deletions for manual handling and never removes files automatically.

The hook only copies missing configured paths, rejects absolute/traversal/`.git` paths and symlinked path components, and preserves any existing target file. Git runs `post-checkout` during `git worktree add` unless `--no-checkout` is used.

## Development

```bash
npm install
npm test
npx tsc --noEmit
```

While working on one part, run only its group. Run `npm test` before pushing, because a change can break tests of another group.

| Changed | Command |
|---|---|
| `review-pipeline/`, `extensions/review-pipeline/`, `agents/` | `npm run test:review` and `npm run test:python` |
| `extensions/guard/` | `npm run test:guard` |
| `extensions/worktree/` | `npm run test:worktree` |
| `extensions/session/` | `npm run test:session` |
| `packages/claude-memory`, `mcp-bridge`, `quota` | `npm run test:packages` |
| `packages/lazy-tools` | `npm run test:lazy-tools` |
| A file other parts import: `extensions/shared/`, `packages/claude-memory/memory.ts`, `packages/quota/quota.ts`, `packages/lazy-tools/match.ts` | `npm test` |

One file: `node --experimental-strip-types --test test/session/idle-sleep.test.ts`.

### Jev benchmark

`bench/main/` holds 150 hand-labeled cases (50 per Jev-backed extension, not counting `secret-guard`, see below), and `bench/jev-bench.ts` calls the real Jev API through each extension's own handler or `findGaps`:

```bash
node --experimental-strip-types bench/jev-bench.ts              # all three
node --experimental-strip-types bench/jev-bench.ts comment-guard  # or ponytail, test-gaps
node --experimental-strip-types bench/jev-bench.ts "" holdout    # all three on bench/holdout/
```

`bench/holdout/` (16 + 16 + 15 cases) was written before the thresholds and questions were tuned on the main set; use it to check that a change generalizes instead of fitting the main set.

Two more runners are not tied to the tuned set above:

```bash
node --experimental-strip-types bench/guards-bench.ts     # offline: the two GitHub guards, ~250 labelled commands and 31 state checks
node --experimental-strip-types bench/fresh-bench.ts      # real Jev: comment-guard, ponytail, test-gaps on newly written cases
```

`guards-bench.ts` reports missed writes (a write got through) and blocked reads separately, and lists `edge` cases that are not scored, such as `ssh host 'git push'`. `fresh-bench.ts` takes one optional argument (`comment-guard`, `ponytail` or `test-gaps`).

It reads the same TypeSafe settings as the extensions and costs well under $0.01 per full run. `comment-guard` runs with a stub Pi reviewer that always answers `DEFER`, so cases Jev leaves undecided show up as deferred instead of spawning Pi. The `test-gaps` report includes recall and precision for several gap thresholds, computed from the recorded scores.

### Secret guard benchmark

Three runners, all with synthetic credentials generated for the run:

```bash
node --experimental-strip-types bench/jev-bench.ts secret-guard           # real Jev, 50 labelled pastes
node --experimental-strip-types bench/jev-bench.ts secret-guard holdout   # 15 pastes written before the question was tuned
node --experimental-strip-types bench/secret-guard-bench.ts               # offline: patterns, known values, timing
node --experimental-strip-types bench/secret-guard-e2e.ts [paste|env-output|auth-file|payload|jev-down]
node --experimental-strip-types bench/secret-guard-e2e.ts --session=<file> --token=<t> --opaque=<o> --uuid=<u>   # grade a subagent session
```

`secret-guard-e2e.ts` starts a fresh `pi` process per scenario with a temporary agent directory, a DeepSeek model through OpenRouter (`--model=` changes it), the real Jev, and `bench/payload-tap.ts`, which records the payload each request sends. It fails if any synthetic value appears in the session file or in a payload. It needs `TYPESAFE_API_KEY` (the OpenRouter key from `mcp-env.json` is reused for the model).

Results on 2026-11-08, Jev `typesafe/jev-1.13` through OpenRouter, threshold 0.4:

| Runner | Result |
|---|---|
| Jev, main set (50) | recall 96.0%, precision 92.3%, AUC 0.968, p95 0.8 s |
| Jev, holdout (15) | recall 100%, precision 100% |
| Offline (263 cases) | 0 secrets missed, 0 of 152 benign strings redacted, including code such as `const apiKey = process.env.X` |
| Offline timing | request layer p95 13 ms at 1 MB and 60 ms at 5 MB, paste p95 0.1 ms, 200 KB hostile input under 6 ms |
| End to end (5 scenarios) | 5 of 5 pass: paste, tool output, `auth.json`, request payload, Jev down (fail closed) |
| Subagents | foreground and background children pass with the setting above; a foreground child without it leaks the token and password |

The threshold moved from 0.6 to 0.4 after the first real run (recall 76% at 0.6). At 0.4 the main set still misclassifies a Twilio auth token as benign and two content hashes as secrets (`integrity sha512-...`, a release tag).

Re-measured on 2026-11-26 through opencode (`https://opencode.ai/inference`), same 200 cases and the same threshold. Jev 1.13 on `jev-1.13-free` reproduces the numbers above (the paid `jev-1.13` was not run through the bench), and 1.14 scores below it on every suite, so 1.13 stays pinned. Per the [models page](https://docs.typesafe.ai/models.md), 1.14 adds only Box questions, which these extensions do not use:

| Suite | Jev 1.13 | Jev 1.14 |
|---|---|---|
| comment-guard (50) | 50 decided, all correct | 47 decided, all correct |
| ponytail (50) | 50 correct | 48 correct, 2 false reviews |
| test-gaps (50) | 39 exact, recall 94.7%, precision 96.6%, AUC 0.988 | 34 exact, recall 94.0%, precision 92.8%, AUC 0.977 |
| secret-guard (50) | recall 96.0%, precision 92.3%, AUC 0.968 | recall 92.0%, precision 88.5%, AUC 0.961 |

Latency separates paid from free, not 1.14 from 1.13: `jev-1.13` and `jev-1.14` both answer at p50 0.45 s, while `jev-1.13-free` spikes to 4.8 s. A full main-set run costs about $0.006.

