# Gộp review-pipeline v1/v2 và sổ ghi lỗi (Giai đoạn 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Một cây engine phẳng (hết `v2/`), mọi script chạy được trực tiếp, và mọi sự cố hạ tầng được ghi vào sổ `errors.jsonl` đọc được bằng `rv errors`.

**Architecture:** `git mv review-pipeline/v2/* review-pipeline/` rồi sửa mọi tham chiếu. Thêm module TypeScript `review-pipeline/src/ledger/` (một nơi duy nhất định nghĩa mã lỗi, phân loại và ghi sổ) cùng CLI `rv` mỏng. Script bash/Python hiện có gọi `rv record` ở các điểm ABORT/VOID/123-125, chưa port logic gate (việc của giai đoạn 2-3).

**Tech Stack:** TypeScript chạy bằng `node --experimental-strip-types` (Node 24, không build), `node:test`, Python 3.12 (`unittest`) cho gate hiện có, bash.

**Spec:** `docs/superpowers/specs/2026-12-18-unify-review-pipeline-design.md` (mục 2, 4.1-4.3, giai đoạn 1 của mục 6).

## Global Constraints

- Làm trong worktree `.worktrees/unify-review-pipeline`, branch `refactor/unify-review-pipeline`. Không đụng checkout chính.
- Không commit và không push trừ khi người dùng yêu cầu. Mỗi task kết thúc bằng bước "Checkpoint" (chạy test, đề xuất message commit), không tự `git commit`.
- Một cách chạy duy nhất: sau Task 2 không còn thư mục `review-pipeline/v2/` trong cây engine. Chỗ duy nhất còn nhắc `v2` là shim chuyển tiếp ở Task 2 (liên kết `v2 -> .` trong thư mục tools được ghép), ghi chú "xóa ở giai đoạn 4".
- `rv record` không bao giờ làm hỏng pipeline: exit 0, không in gì ra stdout, kể cả khi không ghi được file.
- Mã lỗi là tập đóng trong `codes.ts`. Lỗi chưa phân loại được ghi `UNCLASSIFIED` (để thấy và bổ sung mã), không được vứt.
- Đường dẫn sổ: `$REVIEW_PIPELINE_HOME/errors.jsonl`; mặc định `$PI_CODING_AGENT_DIR/review-pipeline/errors.jsonl`, rồi `~/.pi/agent/review-pipeline/errors.jsonl` (cùng quy tắc `rulesHome()` trong `extensions/review-pipeline.ts`). Thêm một bản sao ở `$RV/reports/reviews/evidence/<PR>/gates/errors.jsonl` khi biết `RV` và PR.
- Baseline trước khi sửa: 268 test Python (`v2/`) + 17 test `agent/` đều qua; 112/114 test TS qua (2 fail sẵn ở Task 4). Sau mỗi task số test qua không được giảm.

## Review Focus

1. Thư mục sổ không ghi được, hoặc máy (pod) không có `node`: script gọi `rv record` phải tiếp tục chạy và giữ nguyên exit code của chính nó.
2. Hai lần chạy (hai PR) ghi sổ cùng lúc, hoặc `message` có xuống dòng, dấu nháy, rất dài (stack trace): sổ vẫn là mỗi dòng một JSON hợp lệ.
3. Sổ có một dòng dở dang (tiến trình bị kill giữa chừng): `readAll` bỏ qua dòng đó, `rv errors` vẫn chạy.
4. Nhập `events.jsonl` hai lần: không sinh dòng trùng.
5. Script được gọi qua symlink của thư mục tools được ghép (`reports/reviews/tools/rv`): `rv` tìm `src/` theo đường dẫn thật. Cả đường dẫn cũ `tools/v2/<script>` vẫn chạy trong thời gian chuyển tiếp.

---

### Task 1: Mang các thay đổi đang dở ở main vào worktree

**Files:**
- Modify (bằng `git apply`): `review-pipeline/run_pr_tests.sh`, `review-pipeline/v2/check_runs.py`, `review-pipeline/v2/run_tests_rc.sh`, `review-pipeline/v2/test_gates.py`

**Interfaces:** Produces: worktree có cùng nội dung bốn file này như checkout chính (chưa commit), để Task 2 di chuyển đúng phiên bản mới nhất.

Đây là lựa chọn của mình, chưa có xác nhận của bạn: các file này sắp bị `git mv`, và bỏ chúng đi sẽ làm mất công việc đang dở.

- [ ] **Step 1: Kiểm tra bản vá áp được**

Run: `git apply --check /private/tmp/claude-501/-Users-hiiamtrong-Works-Personal-skills-pi-guardrails/30340ceb-1de3-42e3-b670-aa68929f6baf/scratchpad/main-wip.patch`
Expected: không in gì, exit 0.

- [ ] **Step 2: Áp bản vá và chạy test của hai file bị ảnh hưởng**

Run: `git apply <patch trên>` rồi `python3.12 -m unittest review-pipeline/v2/test_gates.py` từ thư mục `review-pipeline/v2`.
Expected: `OK`, số test lớn hơn 268 phần của `test_gates` ở baseline (bản vá thêm test).

- [ ] **Step 3: Checkpoint** — `git status --short` liệt kê đúng 4 file. Không commit.

---

### Task 2: Gộp `v2/` vào cây engine phẳng

**Files:**
- Move: mọi file trong `review-pipeline/v2/` lên `review-pipeline/` (`git mv`, không trùng tên với file ở gốc; test Python đi cùng nguồn của chúng).
- Modify: `extensions/review-pipeline.ts` (dòng 450 chữ "pipeline v2", 542, 718, 763), `test/review-pipeline.test.ts` (mọi `"v2"` ở các dòng 67-70, 170-185, 218, 233-238, 746-751, 1096, 1362, 1392-1464), `review-pipeline/k3s/rv_k3s.sh:80`, `review-pipeline/agent/run_review.sh:85`, `review-pipeline/agent/rvctl.sh:140`, `review-pipeline/agent/test_agent.py`, `review-pipeline/post_guard.template.sh` (biến `V2`), `README.md` (9 chỗ nhắc `v2/`, lệnh test ở dòng 219).
- Modify (nhà của người dùng, có sao lưu): `~/.pi/agent/review-pipeline/projects/-Users-hiiamtrong-Works-Sotatek-slive-swag-server-review/tools/v2/fetch_ticket.sh` thành `.../tools/fetch_ticket.sh`.

**Interfaces:**
- Consumes: không.
- Produces: đường dẫn engine phẳng `review-pipeline/<script>` (ví dụ `review-pipeline/pipeline_step.py`, `review-pipeline/gate_intake.sh`); trong checkout review chúng hiện ra là `reports/reviews/tools/<script>`, đúng như các step của swag-server đã dặn (`tools/gate_intake.sh`, `tools/after_post.sh`). `assembleTools(root, rules, env)` giữ chữ ký, thêm liên kết `v2 -> .` trong thư mục được ghép.

- [ ] **Step 1: Viết test thất bại cho cây phẳng và cho shim**

Trong `test/review-pipeline.test.ts` đổi fixture sao cho `pipeline_step.py` và `review_board.py` nằm ngay dưới `engine` (không còn `v2`), rồi thêm:
- `assembleTools exposes engine scripts flat and keeps tools/v2 as a link to the same folder`: sau `assembleTools`, `readFileSync(join(tools, "pipeline_step.py"))` đọc được, và `readFileSync(join(tools, "v2", "pipeline_step.py"))` trả cùng nội dung.
- `a project override tools/check_draft_x.py lands flat in the assembled tools`.

Run: `node --experimental-strip-types --test test/review-pipeline.test.ts`
Expected: các test này FAIL (extension còn nối `"v2"`).

- [ ] **Step 2: Di chuyển file và sửa tham chiếu**

`git mv` từng file của `review-pipeline/v2/` (kể cả `.pytest_cache` thì bỏ, không theo dõi). Trong `extensions/review-pipeline.ts` bỏ phần tử `"v2"` ở `join(root, TOOLS, "v2", "pipeline_step.py")`, `join(engineDir(), "v2", "review_board.py")`, và đổi câu "theo pipeline v2" thành "theo pipeline". Trong `assembleTools`, sau vòng `overlay`, tạo `symlinkSync(".", join(built, "v2"))` kèm chú thích "shim chuyển tiếp, xóa ở giai đoạn 4". `overlay` không được đi qua liên kết này (nó chỉ đọc thư mục nguồn, không đọc `built`). Sửa các script bash theo mẫu `$HERE/../v2/check_head.sh` thành `$HERE/../check_head.sh`, và `V2=${V2:-$RV/reports/reviews/tools/v2}` thành `TOOLS_DIR=${TOOLS_DIR:-$RV/reports/reviews/tools}` (đổi mọi chỗ dùng `$V2` trong file).

- [ ] **Step 3: Di chuyển override trong nhà người dùng**

Sao lưu `~/.pi/agent/review-pipeline/projects/<swag-server-review>/tools` sang `~/.pi/agent/review-pipeline/dev-backup/tools-before-flatten-20261218/`, rồi `mv tools/v2/fetch_ticket.sh tools/fetch_ticket.sh` và xóa thư mục `v2` rỗng. Với op-console, bản sao cũ `tools/v2`, `run_pr_tests.sh`, `build_payload.py` đè lên engine: liệt kê chúng cho người dùng và hỏi trước khi xóa, không tự xóa.

- [ ] **Step 4: Chạy toàn bộ test**

Run (Python): `python3.12 -m unittest discover -s review-pipeline -p "test_*.py"` và `python3.12 -m unittest discover -s review-pipeline/agent -p "test_*.py"`.
Run (TS): `npm test`.
Expected: số test Python bằng baseline (268 + phần của Task 1 + 17 của agent), TS 112 qua và 2 fail cũ của Task 4. Không có `v2` trong `grep -rn "v2/" extensions test review-pipeline README.md` ngoại trừ URL `gh_2.100.0` trong `agent/Dockerfile` và shim.

- [ ] **Step 5: Checkpoint** — đề xuất commit `refactor(review-pipeline): fold v2 into a single flat engine`.

---

### Task 3: Mọi script chạy được trực tiếp (E5)

**Files:**
- Create: `test/review-pipeline-layout.test.ts`
- Modify: các `.py` đang là `100644` và không có shebang trong `review-pipeline/` (danh sách đã đo: `build_payload.py`, `xlsx_rows.py`, `check_draft.py`, `check_impact.py`, `check_local_paths.py`, `check_runs.py`, `consumer_impact.py`, `notion_ticket.py`, `pipeline_step.py`, `pipeline_ui.py`, `review_board.py`, `scan_expected.py`, `scan_triggers.py`, `seen_from_table.py`), cộng `agent/test_agent.py` bỏ qua vì là test.

**Interfaces:** Consumes: cây phẳng của Task 2. Produces: bất biến "script có thể gọi trực tiếp thì có shebang và mode 100755".

- [ ] **Step 1: Viết test thất bại**

`every script an agent calls directly has a shebang and is executable`: liệt kê `git ls-files review-pipeline` (qua `execFileSync("git", ["ls-files", "-s", "review-pipeline"])`), lọc `.sh` và `.py` không bắt đầu bằng `test_`, không nằm trong `k3s/profiles/` và không phải `agent/lib.sh` (file được `source`, không chạy). Với mỗi file: dòng đầu bắt đầu bằng `#!`, và mode là `100755`. Thông báo lỗi nêu tên file.
Run: `node --experimental-strip-types --test test/review-pipeline-layout.test.ts`
Expected: FAIL, liệt kê các file Python ở trên.

- [ ] **Step 2: Sửa**

Thêm dòng đầu `#!/usr/bin/env python3.12` vào từng file Python liệt kê (chèn trước docstring/import, giữ nguyên phần còn lại) rồi `git update-index --chmod=+x <file>` và `chmod +x`. Các `.sh` đã 755 giữ nguyên.

- [ ] **Step 3: Chạy lại test này và toàn bộ test Python**

Expected: test mới PASS; `python3.12 review-pipeline/check_draft.py --help` (gọi trực tiếp, không qua `python3.12`) chạy được; số test Python không đổi.

- [ ] **Step 4: Checkpoint** — đề xuất commit `fix(review-pipeline): make directly-invoked scripts executable with a shebang`.

---

### Task 4: Sửa hai test k3s lỗi thời (E14)

**Files:**
- Modify: `test/review-pipeline.test.ts` (hai test `rv_k3s.sh builds the PR's kept pod on the first run...` và `rv_k3s.sh reuses the kept pod of the PR...`; dòng 1582 và dòng tương ứng của test đầu).

**Interfaces:** Consumes: `k3s/rv_k3s.sh` đã gzip worktree từ `d246061` (lệnh thực tế `tar -xz -o -C /usr/src/app`).

- [ ] **Step 1: Chạy hai test, xác nhận lỗi là do assertion**

Run: `node --experimental-strip-types --test --test-name-pattern "kept pod" test/review-pipeline.test.ts`
Expected: FAIL tại assertion `match(calls, /find \. ... && tar -x -o -C \/usr\/src\/app/)`, `actual` chứa `tar -xz -o -C`.

- [ ] **Step 2: Cập nhật cả hai regex thành `tar -xz -o -C \/usr\/src\/app`**

Chỉ đổi đoạn `tar -x` thành `tar -xz`; không đụng phần còn lại của assertion.

- [ ] **Step 3: Chạy lại** `npm test`. Expected: 114/114 qua.

- [ ] **Step 4: Checkpoint** — đề xuất commit `test(review-pipeline): follow rv_k3s.sh gzip copy`.

---

### Task 5: Lõi sổ ghi lỗi (`review-pipeline/src/ledger/`)

**Files:**
- Create: `review-pipeline/src/ledger/codes.ts`, `review-pipeline/src/ledger/ledger.ts`
- Create: `test/rv-ledger.test.ts`
- Modify: `tsconfig.json` (thêm `review-pipeline/src/**/*.ts` vào `include` nếu chưa khớp)

**Interfaces:**
- Produces (`codes.ts`):
  - `type ErrorClass = "infra" | "content" | "moved"`
  - `const CODES` ánh xạ mã sang lớp: `WORKTREE_MISSING`, `K3S_VOID`, `K3S_TIMEOUT`, `K3S_UNAVAILABLE`, `POD_STALE_DEPS`, `GH_NETWORK`, `GATE_SKIPPED`, `GATE_ABORT`, `TOOL_NOT_EXECUTABLE`, `TOOL_NOT_FOUND`, `USAGE`, `UNCLASSIFIED` (đều `infra`); `HEAD_MOVED` (`moved`); `GATE_FAIL` (`content`)
  - `type Code = keyof typeof CODES`
  - `classify(message: string, exit?: number): Code`
- Produces (`ledger.ts`):
  - `interface LedgerInput { message: string; code?: Code; repo?: string; pr?: number; step?: string; exit?: number; head?: string; component?: string }`
  - `interface LedgerEntry extends LedgerInput { ts: number; code: Code; class: ErrorClass }` (`ts` là giây epoch)
  - `ledgerFile(env?: NodeJS.ProcessEnv): string`
  - `record(input: LedgerInput, env?: NodeJS.ProcessEnv): LedgerEntry | undefined` — không bao giờ ném lỗi; `undefined` nếu không ghi được
  - `readAll(file: string): LedgerEntry[]` — bỏ qua dòng không phải JSON hợp lệ
  - `interface Row { code: Code; class: ErrorClass; count: number; prs: number; last: number; example: string }`
  - `summarize(entries: LedgerEntry[], f?: { sinceTs?: number; repo?: string; classes?: ErrorClass[] }): Row[]` — mặc định chỉ lớp `infra` và `moved`, sắp theo `count` giảm dần
  - `importEvents(eventsFile: string, repo: string, pr: number, ledger: string): number` — số dòng mới ghi

`classify` kiểm theo thứ tự này (khớp đầu tiên thắng), kiểm bằng test:

| Điều kiện | Mã |
|-----------|-----|
| `exit === 123` hoặc `/HEAD_MOVED/` | `HEAD_MOVED` |
| `/cannot change to .*\.worktrees\|không có worktree/` | `WORKTREE_MISSING` |
| `/TLS handshake timeout\|GET failed\|connection reset\|i\/o timeout/i` | `GH_NETWORK` |
| `/pytest_rc=VOID\|NO TEST RESULT\|UNCONFIRMED RESULT/` | `K3S_VOID` |
| `exit === 124` hoặc `/chạy quá \d+s\|quá \d+s/` | `K3S_TIMEOUT` |
| `/No module named\|ModuleNotFoundError/` | `POD_STALE_DEPS` |
| `/Permission denied/` | `TOOL_NOT_EXECUTABLE` |
| `/No such file or directory.*tools\//` | `TOOL_NOT_FOUND` |
| `/unbound variable/` | `USAGE` |
| `/gate của bước này không chạy\|gate 07 không chạy/` | `GATE_SKIPPED` |
| `exit === 125` | `K3S_UNAVAILABLE` |
| `/^ABORT\|ABORT/` | `GATE_ABORT` |
| còn lại | `UNCLASSIFIED` |

- [ ] **Step 1: Viết test thất bại** (`test/rv-ledger.test.ts`, mỗi dòng là một test):
  - `classify maps each measured error text to its code` — bảng 12 mẫu lấy nguyên văn từ dữ liệu thật, ví dụ `"fatal: cannot change to '/x/.worktrees/swag-pr-20104': No such file or directory"` là `WORKTREE_MISSING`, `"pytest_rc=VOID (no rc line)"` là `K3S_VOID`, `"$2: unbound variable"` là `USAGE`.
  - `record appends one JSON line with ts, code and class and fills code from the message`.
  - `record returns undefined and does not throw when the directory is not writable` (trỏ `REVIEW_PIPELINE_HOME` tới đường dẫn dưới một file thường).
  - `record keeps one valid line for a message with newlines, quotes and 10000 characters` (dòng ghi ra có `message` cắt ở 2000 ký tự và `JSON.parse` được).
  - `record also appends to the per-PR copy when RV and pr are set`.
  - `two concurrent writers never interleave lines` (hai tiến trình con, mỗi cái ghi 200 dòng, rồi mọi dòng `JSON.parse` được và đủ 400).
  - `readAll skips a torn last line`.
  - `summarize groups by code, counts distinct PRs, hides content errors by default, and filters by repo and since`.
  - `importEvents turns ABORT and infra FAIL items of events.jsonl into entries and is idempotent` (nhập hai lần, lần hai trả `0`).

Run: `node --experimental-strip-types --test test/rv-ledger.test.ts`
Expected: FAIL (module chưa có).

- [ ] **Step 2: Cài đặt `codes.ts` và `ledger.ts` theo Interfaces**

Ghi bằng `appendFileSync` với cờ `a` một lần cho mỗi dòng (O_APPEND giữ các dòng ngắn hơn `PIPE_BUF` không xen kẽ; cắt `message` ở 2000 ký tự để mỗi dòng ngắn hơn 4096 byte). Khóa chống trùng của `importEvents`: `ts|pr|step|message`.

- [ ] **Step 3: Chạy test** — Expected: PASS toàn bộ file; `npm run typecheck` sạch.

- [ ] **Step 4: Checkpoint** — đề xuất commit `feat(review-pipeline): error ledger core`.

---

### Task 6: CLI `rv` (`record`, `errors`)

**Files:**
- Create: `review-pipeline/src/cli.ts`, `review-pipeline/rv` (shebang `#!/usr/bin/env -S node --experimental-strip-types --no-warnings`, mode 100755, chỉ `import "./src/cli.ts"`)
- Create: `test/rv-cli.test.ts`

**Interfaces:**
- Consumes: `record`, `readAll`, `summarize`, `importEvents`, `ledgerFile` của Task 5.
- Produces (dòng lệnh):
  - `rv record --message M [--code C] [--pr N] [--step S] [--exit N] [--head H] [--component X] [--repo R]`: luôn exit 0, không in stdout. `--repo` mặc định lấy từ `$REPO`, bỏ phần owner.
  - `rv errors [--since 7d|24h|<epoch>] [--repo R] [--all] [--json] [--import-events <review-checkout> --repo R]`: bảng `CODE  CLASS  COUNT  PRS  LAST  EXAMPLE`; `--json` in mảng `Row[]`; `--import-events` nhập mọi `reports/reviews/evidence/*/gates/events.jsonl` của checkout đó rồi in số dòng mới.

- [ ] **Step 1: Viết test thất bại** (`spawnSync` chạy `review-pipeline/rv`, `REVIEW_PIPELINE_HOME` trỏ thư mục tạm):
  - `rv record exits 0 silently and writes the entry` — sau đó `rv errors --json` có đúng một hàng với `code` khớp.
  - `rv record exits 0 when the ledger directory cannot be written`.
  - `rv errors prints the top codes first and hides content errors until --all`.
  - `rv errors --since 1h ignores older entries`.
  - `rv errors --import-events backfills a review checkout and reports 0 on the second run`.
  - `rv runs through a symlink` (tạo symlink tới `rv` ở thư mục khác, chạy `record`, đọc được sổ).

Run: `node --experimental-strip-types --test test/rv-cli.test.ts` — Expected: FAIL.

- [ ] **Step 2: Cài đặt `cli.ts`** — phân tích đối số bằng `node:util` `parseArgs`; `rv` import qua đường dẫn thật (`import.meta` của `cli.ts` đã được Node giải symlink).

- [ ] **Step 3: Chạy test + `npm test` + `npm run typecheck`** — Expected: PASS, tổng 114 + test mới.

- [ ] **Step 4: Checkpoint** — đề xuất commit `feat(review-pipeline): rv record and rv errors`.

---

### Task 7: Nối các điểm lỗi hiện có vào sổ

**Files:**
- Modify: `review-pipeline/pipeline_step.py` (hàm mới `record_infra(pr, step, items)` gọi trong nhánh `done` sau khi có `items`), `review-pipeline/run_tests_rc.sh`, `review-pipeline/run_pr_tests.sh` (nhánh k3s và nhánh local), `review-pipeline/k3s/rv_k3s.sh` (trap EXIT), `review-pipeline/post_guard.template.sh` (hàm `fail`)
- Test: `review-pipeline/test_gates.py`, `test/review-pipeline.test.ts`

**Interfaces:**
- Consumes: `rv record` của Task 6. Mọi script tìm nó ở `$(dirname "$0")/rv`, có thể ghi đè bằng `RV_BIN` (để test thay bằng stub).
- Produces: ba quy tắc ghi sổ:
  - mỗi item `ABORT` và item `gate của bước này không chạy` ở `pipeline_step.py` thành một dòng, `--component gate --step <bước> --pr <PR> --head <head.sha nếu có>`;
  - `run_tests_rc.sh`: khi in `pytest_rc=VOID` (`--exit 3`) hoặc `run_pr_tests.sh` thoát 123/124/125 thì ghi `--component tests --exit <mã> --message <dòng cuối của output>`;
  - `rv_k3s.sh`: khi thoát với 124 hoặc 125 thì ghi `--component k3s --exit <mã>` (message mặc định `"rv_k3s exit <mã>"`; mã đủ để `classify` ra `K3S_TIMEOUT` / `K3S_UNAVAILABLE`).
  - Mọi lời gọi: `"$RV_BIN" record ... >/dev/null 2>&1 || true`; không đổi exit code của script gọi.

- [ ] **Step 1: Viết test thất bại**
  - `test_gates.py::LedgerHook.test_abort_item_is_recorded_with_step_and_pr` — chạy `pipeline_step.py` `done` với `pipeline_status.sh` giả trả exit 2; `RV_BIN` là stub ghi `argv` ra file; assert argv chứa `record`, `--step 00`, `--pr <PR>` và message `pipeline_status.sh dừng với exit 2`.
  - `test_gates.py::LedgerHook.test_a_failing_stub_binary_does_not_change_the_verdict` (`RV_BIN` là script `exit 9`: verdict vẫn là `fail` như trước).
  - `review-pipeline.test.ts`: `run_tests_rc.sh records a ledger entry when no pytest rc came back` (cạnh các test `run_tests_rc` quanh dòng 1096, `RV_BIN` stub, assert có `--exit 3` và exit code script vẫn là 3).
  - `review-pipeline.test.ts`: `rv_k3s.sh records exit 125 when the worktree is missing`.

Run: từng test, Expected: FAIL.

- [ ] **Step 2: Cài đặt theo Interfaces.** Thêm `RV_BIN=${RV_BIN:-$HERE/rv}` ở đầu mỗi script shell cần ghi; dùng hàm một dòng `ledger() { "$RV_BIN" record "$@" >/dev/null 2>&1 || true; }`.

- [ ] **Step 3: Chạy toàn bộ test Python và TS** — Expected: không test cũ nào đổi kết quả.

- [ ] **Step 4: Checkpoint** — đề xuất commit `feat(review-pipeline): feed existing failure sites into the ledger`.

---

### Task 8: Gate 07 không im lặng bị bỏ qua (E9) và gate 00 nói rõ khi thiếu worktree (E10)

**Files:**
- Modify: `review-pipeline/pipeline_status.sh` (quanh dòng 30 và dòng 75), `review-pipeline/pipeline_step.py:236`
- Test: `review-pipeline/test_gates.py`

**Interfaces:** Consumes: `ledger()` của Task 7. Produces: hai hành vi.
  - Thiếu worktree (`[ ! -d "$WT" ]`) trước `git -C "$WT" rev-parse`: in `ABORT: worktree $WT chưa có. Tạo bằng: git -C $RV worktree add $WT refs/remotes/pr/$N (fetch trước: git -C $RV fetch origin pull/$N/head:refs/remotes/pr/$N)`, ghi sổ `WORKTREE_MISSING`, exit 2. Gate không tự tạo worktree (gate không được thay đổi môi trường; đây là lựa chọn của mình, khác với "hoặc tự tạo" trong spec).
  - Khi `ONLY` có `07` mà draft không có dòng `- Trạng thái: **đã post`: ghi `$WORK/07-after.log` dòng `FAIL: gate 07 không chạy vì draft chưa có dòng "- Trạng thái: **đã post": thêm dòng đó sau khi post rồi chạy lại bước 07`, thêm hàng `07 after FAIL`, ghi sổ `GATE_SKIPPED`. Khi `ONLY` rỗng (chạy cả bộ trước khi post) hành vi cũ giữ nguyên.

- [ ] **Step 1: Viết test thất bại**
  - `test_missing_worktree_aborts_with_the_command_to_create_it` (stdout/stderr chứa `git -C` `worktree add` và đường dẫn; exit 2).
  - `test_step_07_without_the_posted_marker_fails_with_the_reason_not_no_log` (`ONLY="00 07"`; verdict item có chữ `không chạy vì draft chưa có dòng`; log tồn tại).
  - `test_full_status_without_ONLY_still_skips_07_quietly` (không có hàng `07`).

Run: Expected: FAIL.

- [ ] **Step 2: Cài đặt theo Interfaces**; `pipeline_step.py` giữ câu "không có log" làm phương án cuối cho gate khác, không còn dùng cho 07.

- [ ] **Step 3: Chạy toàn bộ test Python** — Expected: qua.

- [ ] **Step 4: Checkpoint** — đề xuất commit `fix(review-pipeline): gate 07 explains why it did not run; gate 00 names the missing worktree`.

---

### Task 9: Kiểm chứng trên swag-server-review và cập nhật tài liệu

**Files:**
- Modify: `README.md` (mục review-pipeline: cây phẳng, `rv errors`, vị trí sổ, lệnh test mới)

**Interfaces:** Consumes: tất cả task trước.

- [ ] **Step 1: Nhập dữ liệu lịch sử của swag-server-review vào sổ thử**

Run: `REVIEW_PIPELINE_HOME=$(mktemp -d) review-pipeline/rv errors --repo swag-server --import-events /Users/hiiamtrong/Works/Sotatek/slive/swag-server-review` rồi `... errors --repo swag-server --all`.
Expected: `WORKTREE_MISSING` có 7 PR, `GATE_SKIPPED` có 11 PR, `K3S_VOID` xuất hiện, và `UNCLASSIFIED` nhỏ so với tổng (nếu lớn thì bổ sung mẫu cho `classify` trước khi đi tiếp).

- [ ] **Step 2: Replay gate trên một PR đã có evidence, engine cũ và mới**

Với PR #20152 (worktree `swag-pr-20152` có sẵn), chạy `pipeline_status.sh` với `ONLY="00 01 02"` bằng engine ở `main` (checkout chính) và bằng engine của worktree này (`REVIEW_PIPELINE_ENGINE=<worktree>/review-pipeline`, dựng tools bằng `/review-pr` hoặc `assembleTools`), so sánh các hàng `PASS/FAIL`.
Expected: giống nhau; mọi khác biệt phải giải thích được bằng Task 7-8.

- [ ] **Step 3: Gây lỗi có chủ đích và thấy nó vào sổ**

Trỏ `WT` tới thư mục không tồn tại (E10), chạy `run_tests_rc.sh` với `K3S_SSH` rỗng (không `REVIEW_ENV=local`) và gọi một script không có quyền thực thi trong bản sao tạm. Expected: `rv errors` hiện `WORKTREE_MISSING`, `K3S_UNAVAILABLE` (exit 2 của `run_pr_tests.sh` ghi `--exit 2` với message `ABORT: K3S_SSH trống`, nên `classify` ra `GATE_ABORT` hoặc `K3S_UNAVAILABLE`; ghi nhận mã thực tế và sửa bảng nếu lệch kỳ vọng) và `TOOL_NOT_EXECUTABLE`.

- [ ] **Step 4: Cập nhật README, chạy toàn bộ test, rà `git status`**

Run: `npm test`, `npm run typecheck`, `python3.12 -m unittest discover -s review-pipeline -p "test_*.py"`. Expected: tất cả qua; `git status` chỉ có file của kế hoạch này.

- [ ] **Step 5: Checkpoint** — đề xuất commit `docs(review-pipeline): flat layout and rv errors`.

---

## Self-Review (đã chạy)

- **Phủ spec:** gộp thư mục (Task 2), E5 (Task 3), E14 (Task 4), sổ lỗi và `rv errors` (Task 5-6), nối vào các điểm lỗi E4/E10/ABORT/124/125 (Task 7), E9 và E10 (Task 8), nhập dữ liệu cũ và kiểm chứng trên swag-server-review (Task 9). Phần E2, E3, E4 (retry), E11, E13 thuộc giai đoạn 2 (port `runner/`, `github.ts`), E6, E7 biến mất khi bash được port (giai đoạn 2-3); `rv record` cho E6/E7 chỉ ghi qua `classify`.
- **Nhất quán kiểu:** `record`, `readAll`, `summarize`, `importEvents`, `classify`, `ledgerFile`, `RV_BIN`, `ledger()` dùng cùng tên ở Task 5-9.
- **Khoảng trống đã biết:** pod k3s của agent (`agent/`) không chắc có `node`; `ledger()` luôn `|| true`, và việc đưa sổ trong pod về máy là việc của giai đoạn 2 (`rvctl fetch`).
