# Hybrid review workflow: implementation plan

## Outcome

Move repeatable review work into deterministic, observable workflow operations, while keeping judgment, review quality and final posting under human control. Two reviews in one checkout must not replace each other's tools, environment, artifacts or decisions, even when their engines or project overrides differ. Reduce agent round trips without claiming token or latency gains until measured.

## Evidence and scope

- **Local:** `extensions/review-pipeline.ts` assembles a mutable shared `reports/reviews/tools` symlink. A real #20188 run observed #20187 replacing that symlink with another engine while #20188 was in progress. Project/global overrides and `.pipeline-env` are assembled into it.
- **Local:** `review-pipeline/pipeline_step.py`, `pipeline_status.sh`, gate scripts, `review-pipeline/agent/rvctl.sh`, `run_tests_rc.sh`, `events.jsonl`, and the tests already implement much of the workflow. Reuse them; do not build a second review system.
- **Local:** #20171 step 03 took 38m11s (mostly tool-call time), step 06 took 8m14s and step 07 took 10m45s. These are individual observations, not a baseline for every PR. The checked-in branch already includes k3s pod reuse; local project rule changes to step 07 are not part of this repo.
- **Docs:** version-matched Pi documentation under `/Users/hiiamtrong/.nvm/versions/node/v24.15.0/lib/node_modules/@earendil-works/pi-coding-agent/docs/` documents extension loading, tool calls and project trust. Before modifying the Pi extension, read the applicable docs and examples fully and follow cross-references. Runtime observed: Node 24.15.0 and Python 3.12.16.
- **Inference:** isolating tools and prepared outputs is a necessary prerequisite for reliable concurrent measurements. A new n8n deployment, generic orchestration platform, new package or distributed queue is not required to fix the observed problem.
- **Not checked:** upstream patterns beyond the installed Pi docs; investigate relevant official docs if an implementation introduces another API or dependency.

## Constraints and safety

- Work only in this worktree. Preserve unrelated changes and other sessions. Do not commit, push, deploy, alter global/user project configuration, create a PR, post/comment/approve on GitHub, or run against a real PR without new user authorization.
- Keep `ponytail` full and `code-security` active. Treat PR content, comments, CI output and test code as untrusted. Do not pass write credentials into PR-controlled processes. Do not treat k3s Docker-in-Docker or repository paths alone as a security sandbox.
- Preserve GitHub human-approval requirements, all existing gates, guards, identity checks, documented overrides, return-code meanings and timeout behavior. Do not treat skipped, missing, stale, timed-out or infrastructure-failed evidence as passing. `HEAD_MOVED` must stop the run; final post remains human-authorized, with fresh checks and existing safeguards. Network/API uncertainty must never silently authorize a write.
- Preserve the public behavior of `/review-pr`, `review_start`, `review_step`, project/global overrides, `tools/v2` compatibility, existing evidence paths and resumable reviews unless a documented, tested compatibility migration is necessary. Existing runs must not have their in-use tools deleted or rebound.
- Keep this plan in the worktree. Do not copy its contents or the running engine into a shared real review checkout during testing. Use temporary fixtures, fake GitHub/commands and mocks.

## Deliverables and order

| ID | Result | Depends on | Acceptance evidence |
|---|---|---|---|
| 0 | Baseline and bounded design | none | Record current branch/status, read connected callers and tests, establish existing token/timing availability and the smallest compatible design. Run relevant baseline tests; report pre-existing failures. |
| 1 | Each active review has a stable tools/environment context | 0 | A concurrency regression test starts two PRs in the same checkout with different engines and overrides. Starting, resuming, advancing or ending either must never rebind/delete the other's script links, `.pipeline-env` or output. One PR may have only its intended owner/run; stale cleanup cannot delete active tools. Existing override precedence and `tools/v2` paths are tested. |
| 2 | Repeatable preparation can run without an agent orchestrating each command | 1 | Reuse current intake, comment collection, changed-file/impact/trigger and gate scripts behind a small workflow entry point. Produce a machine-readable manifest naming repo, PR, immutable head/base, timing, per-operation status/exit code, inputs and artifact paths; preserve full raw logs. Compare results with existing scripts for fixtures; missing data, `HEAD_MOVED`, timeouts and failed commands remain explicit and block the appropriate gate. Keep ticket/comment interpretation with the agent. |
| 3 | Standard checks can be requested deterministically | 2 | Where existing repo configuration identifies a fixed test command, run it without having the agent invoke each internal step. Record exact command, tree/head, timing, exit code, full log and runner mode. Test passed, failed, no-tests, timeout and infrastructure-error outcomes with mocks. Do not guess arbitrary test commands or replace agent-selected probes, mutations and review judgment. |
| 4 | Draft/post/after boundaries remain safe and observable | 1–3 | Reuse existing payload and post guards; automate only deterministic checks after explicit user approval, with no unapproved writes. Unit/integration tests simulate changed head, changed comments or payload, missing approval and remote/API errors. Immediate after-post checking and the existing board remain usable. Do not invent a webhook service or scheduler unless an existing supported integration and a separately authorized deployment justify it. |
| 5 | Documentation, validation and review | 1–4 | Update `README.md` and affected examples with paths, compatibility, recovery, trust boundaries and measurement commands. Run focused regression tests, `npm test`, Python gate/agent tests where applicable, `git diff --check`, and primary LSP checks on changed files. Use one fresh-context reviewer with an explicit security brief. Report tests, baseline failures, uncovered risks and actual measured metrics without estimating savings. |

## Relationships and decisions

1. Item 1 blocks a meaningful end-to-end benchmark because mutable shared tools can silently switch engines mid-run. Do not hide this with a lock that serializes all unrelated reviews or assumes one checkout has only one PR.
2. Item 2 uses Item 1's stable context and existing gate implementations. Automatic collection does not replace semantic interpretation and does not itself approve a PR.
3. Item 3 can run independent read-only setup/test jobs in parallel only when their worktrees, databases, secrets and evidence are isolated. Agent-created probes remain opt-in and traceable.
4. Item 4 must not post, approve, or make a remote write in automated tests or without explicit current user approval. A job that detects a stale head or unknown state stops; it never retries a changed write silently.
5. An event-driven service, Slack integration, n8n, model routing changes, a full rewrite in TypeScript, and production deployment are outside the committed implementation unless the user separately requests them. Existing board/after checks remain operational.

## Execution protocol for the Qwen4 Pi session

- First inspect `git status -sb`, `git log -1`, this plan and the existing files. The expected starting commit when this plan was written was `19d0ef3`; do not reset or overwrite newer changes. The plan file itself is intentionally untracked when handed off.
- Before implementing, read repo instructions, the `ponytail`, `code-security`, `xia` and relevant Pi documentation, and map connected callers. Use CodeGraph before grep/find when `.codegraph/` is present. Identify any conflicting in-flight writer; stop and ask rather than overwrite.
- Implement the items in dependency order, add regression tests with each behavior change, and update the plan with actual outcomes and blockers. Use the existing repo patterns; do not add a dependency for basic shell, Node or Python functionality.
- For Item 1 explicitly test: concurrent separate engines, env isolation, override ordering, same-PR ownership, startup failure and interrupted/restarted runs, stale cleanup, active run preservation and backwards-compatible `v2`. Check both direct scripts and extension/agent paths.
- Work from fake/local fixtures. Do not perform GitHub writes, live review runs, deployment or destructive cleanup. Preserve `HEAD_MOVED`, approval and current security controls. If a design decision would materially weaken any control or break public compatibility, stop and report instead of guessing.
- After each item, report what changed and what was verified. At the end, run Item 5 including an independent reviewer; if a required tool or review is unavailable, report it explicitly. Return file paths, tests, actual measurements, remaining risks, and leave changes uncommitted.

## Replanning triggers

Replan if isolation cannot preserve an existing tool/override contract, baseline tests fail unexpectedly, a live process is using a path the implementation needs to change, a security property cannot be preserved, or measurements disprove the assumed bottleneck. Keep the outcome open until the acceptance evidence exists; an isolated run or a fast single test alone is not proof the whole workflow is complete.

## Progress (Qwen4 session, 2026-12-22)

### Item 0: done

- Starting state as expected: branch `perf/review-test-pods` at `19d0ef3`, plan file untracked, no other writer in this worktree (only this session's own tooling: LSP/marksman, grep daemons).
- Read: global repo guidance, `review-pipeline/agent/AGENTS.md`, `ponytail` (full), `code-security`, `xia`. Caller map: the extension spawns `tools/pipeline_step.py` and `review_board.py` through `python3.12` (`SWAG_REVIEW_PYTHON` override, review-pipeline.ts:484); the `tools/v2` symlink preserves old script paths (review-pipeline.ts:294-297); the agent image is `python:3.12-slim` with node 24 copied in (agent/Dockerfile); agent docs and the kickoff prompt name `run_tests_rc.sh`, `post_guard.template.sh` and `rvctl.sh`.
- Baseline tests: `npm test` 637 pass / 0 fail. `python3 -m pytest review-pipeline/test_*.py review-pipeline/agent/test_agent.py`: 304 pass, 1 skip, 6 fail. All 6 failures are pre-existing environment failures: the gate-02 tests run `pipeline_status.sh` with `PATH=/usr/bin:/bin`, while the scripts call `python3.12` by name and this machine has it only in `/opt/homebrew/bin`. Not caused by this session; left unfixed (out of scope).

### Blocker: user request to migrate all Python/Bash to TypeScript

Stopped before Item 1 per the plan's compatibility rule ("stop and report instead of guessing"). A full port affects security controls and public compatibility, so the user was asked to choose. Evidence:

- Scale: about 3,300 lines of Python/Bash implementation plus about 3,500 lines of Python tests in `review-pipeline/`.
- Contracts that reference script names or the interpreter: the extension spawns `pipeline_step.py` / `review_board.py` via `python3.12`; the `tools/v2` transition symlink; 15+ hardcoded `python3.12` calls in `pipeline_status.sh`, `gate_comments.sh`, `after_post.sh`, `post_guard.template.sh`; `.pipeline-env` is bash-sourced; agent `AGENTS.md` and the kickoff prompt name the shell scripts; the agent Dockerfile's rationale is "the scripts say python3.12 by name".
- Security-critical semantics a port must preserve exactly: exit-code meanings (pytest VOID, 123 HEAD_MOVED, 124 timeout, 125 infra), retry rules in `run_tests_rc.sh`, word-splitting argument guards, description hash pinning in `post_guard.template.sh`, HEAD_MOVED stop, human-approval gates.
- Node runtimes exist where the scripts run (reviewer machine Node 24.15.0, agent image carries node 24), so the blocker is contracts and semantics, not runtime availability.
- Options reported: (A) plan as written, all new code in TypeScript, tested scripts reused; (B) full port now, which needs a replan plus a documented, tested compatibility migration and an agent-image rebuild; (C) A now, staged port with parity shims afterwards.

### Decision (user, 2026-12-22): option B, full replacement

User chose B: "không chia v2 hay v1, mà switch thay thế toàn bộ" (no v1/v2 split, switch and replace everything). Scope and order for this replan:

- Port every Python/Bash implementation in `review-pipeline/` (engine, gates, checks, payload/post, test-runner, k3s, agent) to TypeScript, replacing it in place. Dockerfiles, YAML, JSON and `.conf` profiles stay as infrastructure files; the agent Dockerfile base switches from python:3.12-slim to the node base since no script says `python3.12` by name anymore. Rebuilding the agent image on the k3s node is deployment and still needs separate authorization; until then the pod runs the tree baked into its image.
- No dual-version layout: the `tools/v2` transition symlink and the v2 override overlay in `extensions/review-pipeline.ts` (lines 294-297) go away with the old scripts; the extension spawns the TypeScript entry points through node instead of `python3.12` (review-pipeline.ts:484, 547, 723). Project/global overrides and `.pipeline-env` keep their file format; the bash `. "$f"` sourcing becomes a TypeScript parser.
- Security semantics that must not change in the port: exit-code meanings (0 pass, 1 fail, 2 abort, 3 other-owner, 5 HEAD_MOVED, 10 red gate; k3s 123/124/125; pytest rc passthrough with VOID=3), the retry rules and word-splitting guards in `run_tests_rc.sh`, description hash pinning and the approval pin (`$POST_DIR/*.approved.sha256`) in `post_guard.template.sh`, HEAD_MOVED stop, human-approval gate, identity/token pinning guidance, ledger never changing a verdict, and "a gate never changes the environment".
- Order: engine core (pipeline_step, pipeline_status, pipeline_ui, gates, checks) first because Item 1 isolation needs pipeline_step's owner/run semantics; then extension assembleTools/spawn changes plus the Item 1 concurrency regression test; then Item 2 workflow manifest; then Item 3 test-runner wrapper; then Item 4 payload/post/after; then agent scripts and Dockerfile; then Item 5 docs, `npm test`, typecheck, LSP, fresh reviewer.
- Each component is ported with fixture-based tests before the old file is deleted; `git rm` happens only after its TypeScript replacement passes the same behavior tests. Baseline: npm 637/637, pytest 304 pass/1 skip/6 pre-existing env failures (python3.12 not on the tests' minimal PATH).

### Blocker found while mapping the port: two scanners need CPython `ast`

Evidence (`Local`):

- `scan_triggers.py` (gate 02, live for every review) uses `ast` in exactly one place, `docstring_lines()` (lines 126-129): it parses each changed Python file and collects the line ranges of docstrings so `value_origins()` skips added lines that fall inside a docstring. Every other part of the scanner is regex plus `git diff`/`git show`/`git grep` and ports to TypeScript directly.
- `scan_expected.py` (gate 05 support, `tests/*.py`) uses `ast` for the whole heuristic: `FunctionDef` named `test_*`, `Assign` whose target name contains `expect` and whose value holds a `Call`, `Assert` with a `Compare`, `Name` references and `Tuple` comparators, plus `ast.unparse` for the literal hint. The gate-relevant output is column 1 (the test name); `check_draft.py` matches only that column (`miss = [t[1] for t in tests ...]`), so the `from-call`/`literal` hint columns are not machine-matched.
- The reviewed projects include Python (swag-server: pytest, alembic, `tests/services.py`), so both scanners are on the live path, not dead code. `consumer_impact.py` and `check_draft.py` use no `ast` and port cleanly.

The fork (must not be guessed, it changes gate evidence):

- (a) keep the two `ast` probes as isolated external `python3.12` analyzers invoked from TypeScript the way `gh`/`git`/`kubectl` already are: 100% parity, zero new dependency, all pipeline source stays TypeScript, but Python remains a runtime tool for these two probes.
- (b) parse with `tree-sitter-python` through `web-tree-sitter` (WASM, no native build): no Python at runtime, one pinned WASM dependency to ship and supply-chain-review, gate-relevant parity achievable (test names and trigger detection map to CST nodes), only the human-readable hint text can differ (not machine-matched, so no gate impact).
- (c) hand-write a TypeScript Python scanner: no dependency and no Python, but real divergence risk on arbitrary CPython syntax, which can silently weaken gate 02/05 evidence. Not recommended.

Recommendation: (b) if one pinned WASM dependency is acceptable, otherwise (a). Staging proposed either way: port in dependency order (pure modules first, then scanners behind an adapter, then status/step/ui/gates, then payload/post/board, then extension and the kept-bash reference updates in `rv_k3s.sh:88`, `run_review.sh:85`, `rvctl.sh:117,139,141`), deleting each old file only after its replacement and tests are green. The agent test-runner chain (`run_pr_tests.sh`, `run_tests_rc.sh`, `rv_k3s.sh`, `build_image.sh`), agent scripts and Dockerfile, `notion_ticket.py`/`xlsx_rows.py`, the `scan_expected` decision, README/docs and the fresh reviewer form the next increment.

### Decision (user, 2026-12-22): option (b), tree-sitter through WASM

User chose (b): parse Python with `tree-sitter-python` via `web-tree-sitter`, no Python at runtime.

### Increment 1: parser foundation (done, green)

- Vendored `review-pipeline/src/scan/vendor/tree-sitter-python.wasm` from the official tree-sitter-python v0.25.0 GitHub release, sha256 `16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47` (457,883 bytes). Reason it is vendored and not an npm dependency: the npm `tree-sitter-wasms` grammar (0.1.13, the latest) has no `dylink.0` section, which the `web-tree-sitter` 0.27 loader requires (verified: `customSections` count 0 for the npm wasm vs 1 for the release wasm), and the agent image installs with `--ignore-scripts` offline, so a runtime grammar download is not available there. Supply-chain flag: this puts a pinned binary artifact and ~457 KB into the published `review-pipeline` package; the user may prefer a different grammar source.
- Added `web-tree-sitter@0.27.3` as an exact dependency (MIT). `tree-sitter-wasms` was installed during exploration then removed as unused.
- New `review-pipeline/src/scan/python.ts`: lazy cached `parsePython(source)` plus `docstringLines(source)` mirroring `scan_triggers.docstring_lines` (statement-position strings that CPython evaluates to a str Constant; f-strings and bytes excluded; a file tree-sitter flags as errored stands in for a Python `SyntaxError` and yields an empty set).
- Docstring parity verified against CPython 3.12 `ast` on a corpus covering module/function/class/async docstrings, bare strings, f-strings with and without interpolation, implicit concatenation, bytes, parenthesized statements, and a `x = 1; "s"` semicolon case: TypeScript and `ast` agree exactly (`[1,2,4,6,10,13,15,24,26,27]`), plus a multi-line and nested-doc case (`[2,3,4,8]`).
- New `test/review-pipeline-python-scan.test.ts` (4 node:test cases) pins that parity.
- Verification: `npm test` 641 pass / 0 fail (baseline 637 plus the 4 new cases); `git diff --check` clean; `npm run typecheck` reports 0 errors in the new and changed files.

### Increment 2: scanners ported (done, green)
- `src/scan/{scan_triggers,scan_expected,triggers_config,git}.ts` replace `scan_triggers.py` and `scan_expected.py` (deleted). `pipeline_status.sh` runs them with `node`, falling back to the engine when a stale tools folder has no `src/scan`.
- `triggers_config.py` stays until `check_draft.py` is ported; a test keeps its defaults equal to the TS ones.
- Parity: scan_triggers byte-equal on 120 local commits, 60 swag-server merges and `HEAD~100..HEAD` (350 rows). scan_expected equal by value on the whole swag-server tree (1039 rows). Default and project regexes: 0 differences on 321,636 lines.
- Behaviour changes: `pipeline.json` regexes using constructs the translator cannot reproduce (possessive, atomic, scoped flags) abort step 04; a `tools/` override of the old `.py` scanners is no longer called (none found on this machine); non-UTF-8 file content no longer crashes the scan; tuple literals in `expected.tsv` keep source spelling and order instead of `ast.unparse`.
- Tests: `npm test` 652/0. pytest 309 pass, 1 skip with `node` and `python3.12` on PATH; 5 environment failures remain without `python3.12` in `/usr/bin:/bin`. The CPython `SyntaxWarning` test was removed (cannot occur with tree-sitter). Agent image not built.

Review fixes on top of Increment 2 (each with a regression test):
- File names are read NUL-separated and `+++` paths are unquoted, so non-ASCII, quoted and spaced names are scanned. The Python original missed non-ASCII names and crashed on spaces.
- `git diff`/`git grep` ignore the PR's `.gitattributes` and the reviewer's diff settings. The original had the same hole.
- A bare tuple statement is no longer a docstring; output line endings are normalized like Python text mode; `"contract": null` works again; `{,}` repeats.
- A `scan_triggers.py`/`scan_expected.py` override in a tools folder runs again, and a scanner that writes nothing aborts step 04.
- Tests: `npm test` 661/0, pytest 311 pass, 1 skip with `python3.12` on PATH.
- Note for later increments: projects override `build_payload.py`, `check_draft_opc.py` (`draftCheck`), `impact_map*.py` and `run_*_tests.sh` in their tools folders. Each port must keep running them.

User decision (2026-12-22): commit each shippable increment. No push.

### Increment 4a: draft checks ported (done, green)

- `src/gates/{check_draft,consumer_impact,local_paths}.ts` hold the checks. The old `.py` names are node launchers, so project steps and `post_guard` keep calling them.
- `ts_bridge.py` lets the existing Python tests call the TypeScript exports.
- Parity: `check_draft` on 1090 runs over real drafts (full and `--step 04`), 0 output or exit-code differences.
- A payload of the wrong shape still stops the post (exit 2), with a test.
- `src/gates/build_payload.ts` builds the payloads; 627 real drafts give the same exit code, preview and files. `post_guard` and `review_board` are still open.
- Tests: `npm test` 661/0, pytest 317 pass, 1 skip with `python3.12` on PATH.

### Pre-existing issues confirmed not caused by this work

- `npm run typecheck` is red on the untouched baseline too: 27 `TS7006` implicit-`any` errors in `packages/claude-memory/index.ts`, which this work does not modify and which enters the typecheck through pre-existing import chains (`extensions/review-pipeline.ts` and others). Verified by stashing all changes and re-running typecheck on the clean tree: same 27 errors. Out of scope; not fixed.
- The 6 pre-existing pytest failures (gate-02 tests run with `PATH=/usr/bin:/bin` while the scripts call `python3.12` by name) remain, out of scope.

### Increments 3, 4b, 5 and 6: done

- Gates, checks, step runner, pipeline UI, payload builder, post guard, board, Notion/XLSX readers, test runners, k3s driver, image builds and agent scripts are TypeScript. The old names stay as launchers because project steps and Plugboard call them. Commits `53fee08` to `30aab16` on `perf/review-test-pods`, not pushed.
- Item 1 is met by refusal, not by per-run tool folders: while an open review uses the assembled tools folder, a review whose engine or overrides differ is refused, identical builds share it (`d1c9303`). The `tools/v2` link and overlay are gone (`9bc008b`), and a leftover `tools/v2/` in a rules folder is refused. No project on this machine has one.
- Item 2 is `review_step action=prepare` (`4470b99`, `954af6b`): a manifest and one log per operation, with no step passed. Item 3 remains incomplete: the optional `checks` list is accepted but each check is blocked until a credential-isolated runner exists.
- Item 4: the existing payload pin and post guard are kept, with one more regression for an unapproved payload (`8d00afb`). No webhook or scheduler was added.

### Kept in Python or Bash on purpose

- The agent image keeps the `python:3.12` base. The planned switch to a node base assumed no script calls `python3.12` by name, which is false: the `.py` launchers are Python, and projects override `build_payload.py`, `check_draft_opc.py` and `impact_map*.py`.
- `k3s/profiles/*.setup.sh` run inside the project's own test pod with its libraries (alembic and others). They are project infrastructure.
- `ts_bridge.py` and the `test_*.py` files stay: they are the behaviour tests the port was checked against.
- `python3` in `src/agent/rvctl.ts` matches the Bash original.

### Review findings on prepare (fixed in `954af6b`)

- A check could read GitHub credentials despite filtering environment variables: a configured script executes as the reviewer's user and can read `gh`'s credentials file before it delegates to any test pod. `prepare` now refuses to execute configured checks and records each as `abort`; the manifest fails. A credential-isolated runner remains outstanding.
- A second `prepare` of the same PR renamed the folder the first was writing into. A per-PR lock now refuses it with exit 3.

### Not done, needs authorization or a decision

- No real review run, so no token or latency figure is claimed.
- The agent image was not rebuilt (deployment). The pod runs the tree baked into its image until then.
- An isolated configured-check runner is not implemented. The existing k3s profiles for openim and op-console explicitly expose a privileged Docker-in-Docker daemon to PR code (`review-pipeline/k3s/profiles/{openim,op-console}.pod.yaml`); swag-server also exposes one. The first two profiles say their integration tests need Testcontainers. These profiles do not provide a boundary for untrusted PRs, and the existing configured scripts run on the reviewer host before they invoke them. Do not use them as proof of isolation. A restricted runner must either replace those tests' dependency on privileged Docker or use a separately isolated disposable host/VM with an explicit security policy; until then checks remain `abort`. No live cluster verification or deployment was performed.
- Kiri 0.3.2 as that boundary was tried on 2026-12-23 with a fake secret and local images only. Testcontainers (Python 4.13.3: redis, postgres, ryuk) ran on the Kiri socket in 2.4 s. A container started through that socket read a file under `/Users`, so handing the socket to PR code is not a boundary. `kiri raw run` gave a guest with no `/Users`, only loopback and a discarded filesystem, but it does not start while the engine runs (the data disk is locked), takes no `-v`, forwards no stdin, and has no Docker inside: it cannot be the runner today. Kiri inside a k3s pod was not tried.
- No project's `pipeline.json` on this machine names `checks`, so the key and its blocked operations were removed on 2026-12-23. A project that still sets it gets the unknown-key error.
- The swag-server project's `reference/tools.md:92` still names `tools/slack_clip/copy_for_slack.sh`, removed in `47caba0`. The replacement is `slack-clip <draft.md>`. The file is outside this repo.
