# Gộp review-pipeline v1/v2 thành một engine, kèm sổ ghi lỗi

Ngày: 2026-12-18. Branch: `refactor/unify-review-pipeline`. Nơi kiểm chứng: `swag-server-review`.

## 1. Vì sao làm

Pipeline hiện không ổn định "ở nhiều chỗ". Gốc rễ chung: không có một nơi duy nhất để biết nó hỏng ở đâu.
Lỗi nằm rải rác trong `events.jsonl` của từng PR, trong tool result của các session pi (2,7 GB) và trong trí nhớ của người chạy.
Mục tiêu: một engine duy nhất, một cách chạy duy nhất, và mọi lỗi hạ tầng đều được ghi lại có cấu trúc để sửa về sau.

## 2. Lỗi thật đã đo được

Nguồn: `reports/reviews/evidence/*/gates/events.jsonl` của swag-server-review (255 PR, 4.808 sự kiện) và 512 session jsonl của 3 checkout review.
Con số là số lần xuất hiện / số session hoặc PR bị ảnh hưởng. Chỉ tính lỗi hạ tầng, không tính FAIL nội dung (gate bắt lỗi reviewer là chạy đúng thiết kế).

| # | Lỗi | Số liệu | Nguyên nhân gốc đã xác nhận |
|---|-----|---------|------------------------------|
| E1 | `No such file or directory` khi agent tìm `~/.pi/agent/review-pipeline/tools/` | 1.319 / 48 session | Có hai nơi đặt tools (engine, và `reports/reviews/tools` ghép bằng symlink). Agent đoán đường dẫn cũ. |
| E2 | `ModuleNotFoundError: flask_faster` khi chạy test trên k3s | 133 / 29 | Pod được giữ lại giữa các lần chạy, image cũ thiếu dependency mà PR mới thêm. |
| E3 | `Command timed out after 240 seconds` | 303 / 41 | Test trên k3s có hạn 1500 s nhưng lệnh bash của agent bị cắt ở 240 s. Chạy nền chưa được coi là cách chạy chuẩn. |
| E4 | `pytest_rc=VOID` (run không trả kết quả) | 125 / 23 | ssh rớt, pod chết, hoặc `docker compose` lỗi port. Wrapper chỉ retry một lần. |
| E5 | `Permission denied` khi chạy `tools/v2/check_draft.py` | 78 / 20 | Các `.py` trong git có mode `100644`, step gọi trực tiếp như file thực thi. |
| E6 | `$2: unbound variable` ở `gate_comments.sh` | 16 / 9 | Script bash dùng `set -u` mà gọi thiếu tham số, không báo cách dùng. |
| E7 | `bad substitution`, `syntax error` do quoting trong bash | 48 / 18 | Python và bash lồng nhau qua `sh -c "... $*"`, tham số có dấu cách vỡ. |
| E8 | `HEAD_MOVED` | 306 / 31 | Đúng thiết kế (tác giả push khi đang review) nhưng không có thống kê và không phân biệt với lỗi thật. |
| E9 | Gate 07 "không chạy, không có log" | 11 PR | `pipeline_status.sh:75` chỉ chạy gate 07 khi draft có đúng chuỗi `- Trạng thái: **đã post`. Lệch một ký tự thì gate im lặng bị bỏ qua. |
| E10 | Gate 00 ABORT: worktree không tồn tại | 7 PR | Gate chạy `git -C <worktree>` trước khi ai tạo worktree. |
| E11 | `TLS handshake timeout`, `GET failed` khi gọi GitHub | 2 PR | Không retry, một lần rớt mạng là ABORT cả gate. |
| E12 | `docker: not found` (exit 127) trong pod | 3 | Pod chạy tests cần docker daemon mà profile không có. |
| E13 | ssh ControlMaster `[mux]` mồ côi | 53 / 18 | Driver k3s mở mux, không dọn khi bị kill. |
| E14 | 2 test TS fail sẵn trên `main` | 2 | `rv_k3s.sh` đổi sang gzip ở `d246061`, test vẫn khớp lệnh cũ `tar -x -o`. |

Nhận xét trung thực: ngôn ngữ chỉ liên quan trực tiếp tới E5, E6, E7 (khoảng 10% tín hiệu). Phần còn lại (E1, E2, E3, E4, E9, E10, E11) là lỗi thiết kế và điều phối, đổi ngôn ngữ không tự sửa được.
Vì vậy "viết lại bằng ngôn ngữ khác" chỉ có giá trị khi đi cùng các sửa ở mục 4.

## 3. "v1" và "v2" thật sự là gì

Không có hai bản chạy song song. Hiện trạng:

- **Gốc `review-pipeline/`** (gọi là v1): `run_pr_tests.sh`, `comments_seen.sh`, `build_payload.py`, `xlsx_rows.py`.
- **`review-pipeline/v2/`**: gates, UI, state machine, board. `v2/run_tests_rc.sh` gọi lại `tools/run_pr_tests.sh` của v1.
- **`agent/`, `k3s/`**: tầng bash cho agent không người trông và pod k3s.
- **Rules theo project** (`~/.pi/agent/review-pipeline/projects/<repo>/`): có bản sao cũ của v1 (op-console còn `tools/v2`, `run_pr_tests.sh`, `build_payload.py`) đè lên engine qua overlay symlink. Đây là nguồn lệch phiên bản.

Hợp nhất nghĩa là: một cây `engine/`, hết tiền tố `v2/`, project chỉ giữ rules và override thật sự.

## 4. Thiết kế

Quyết định của mình (không phải điều bạn đã đồng ý): **TypeScript chạy bằng `node --experimental-strip-types`**, không có bước build, một CLI `rv`.

Lý do:
- Repo và extension `review-pipeline.ts` đã là TypeScript, test runner `node --test` có sẵn. Extension import thẳng thay vì spawn Python rồi parse stdout.
- Phần bash là chỗ nối `ssh`, `kubectl`, `docker`, `gh`, lock, retry: kiểu code này cần kiểu dữ liệu, `try/finally` và test, không cần shell quoting.
- Một runtime, một chỗ cài, hết `python3.12` bị hard-code và hết `No module named pytest`.

Cái giá: port khoảng 3.000 dòng Python (`check_draft.py` 512, `pipeline_step.py` 294, `pipeline_ui.py` 318, `scan_triggers.py` 277, `review_board.py` 266, ...) cùng khoảng 2.500 dòng test.

### 4.1 Cấu trúc đích

```
review-pipeline/
  src/
    cli.ts            một điểm vào: rv <lệnh>
    gates/            00..07, mỗi gate một file, trả về dữ liệu có kiểu
    runner/           test runner: k3s, local, lock, retry, timeout
    ledger/           sổ ghi lỗi (mục 4.2)
    github.ts         gọi gh có retry
    ui/, board/       web UI, review board
  k3s/ agent/         manifest và profile (YAML, Dockerfile), không còn logic
  test/
```

`reports/reviews/tools/` không còn là cây symlink ghép từ ba nguồn: agent chỉ gọi `rv`, và `rv` tự biết engine nằm ở đâu. Override theo project dùng cơ chế có khai báo trong `pipeline.json`, không đè file bằng symlink.

### 4.2 Sổ ghi lỗi (yêu cầu mới của bạn)

Mọi sự cố hạ tầng được ghi một dòng JSON vào `$REVIEW_PIPELINE_HOME/errors.jsonl` (append-only, kèm bản sao ở `evidence/<PR>/gates/errors.jsonl`):

```json
{"ts":1797578290,"repo":"swag-server","pr":20152,"step":"00","code":"WORKTREE_MISSING",
 "class":"infra","component":"gate","message":"...","exit":2,"head":"31c8d0aee4","retryable":true,"hint":"..."}
```

- `class`: `infra` (lỗi hệ thống, cần sửa), `content` (gate bắt lỗi reviewer, không phải sự cố), `moved` (HEAD_MOVED).
- `code` là tập đóng (`WORKTREE_MISSING`, `K3S_VOID`, `K3S_TIMEOUT`, `POD_STALE_DEPS`, `GH_NETWORK`, `GATE_SKIPPED`, `TOOL_NOT_EXECUTABLE`, ...), để đếm và gom nhóm được.
- Lệnh `rv errors [--since 7d] [--repo X] [--top]` gom theo `code`, hiển thị số lần, số PR, lần cuối và một ví dụ.
- Mọi đường ABORT/VOID/exit 123-125 đi qua một hàm `record()` duy nhất, nên thêm lỗi mới là thêm một `code`, không phải rải `echo` khắp nơi.
- Dữ liệu cũ nhập được một lần: `rv errors --import-events` đọc `events.jsonl` lịch sử để có số liệu nền.

### 4.3 Sửa gốc rễ (đi cùng việc port)

| Lỗi | Cách sửa |
|-----|----------|
| E1, E5, E6 | Một lệnh `rv`, hết gọi script bằng đường dẫn. Có usage khi thiếu tham số. |
| E2 | Hash lockfile của PR so với hash lúc build image. Lệch thì dùng pod mới, không dùng pod giữ lại, và ghi `POD_STALE_DEPS`. |
| E3 | `rv test` chạy nền, ghi kết quả ra file, trả ngay một handle. Agent hỏi `rv test --wait` hoặc đọc trạng thái. Không còn lệnh bash dài hơn 240 s. |
| E4 | Retry có backoff, phân biệt ssh rớt với pytest chết, trả kết quả `VOID` có mã lý do. |
| E9 | Gate 07 không bao giờ bị bỏ qua im lặng: không đủ điều kiện thì ghi `GATE_SKIPPED` kèm lý do. |
| E10 | Gate 00 tự tạo worktree hoặc báo `WORKTREE_MISSING` rõ ràng. |
| E11 | `github.ts` retry với backoff trước khi ABORT. |
| E13 | `finally` đóng ControlMaster. |
| E14 | Cập nhật hai test cho đúng lệnh gzip. |

### 4.4 Kiểm chứng trên swag-server-review

- Replay: chạy lại các gate trên vài PR đã có evidence (ví dụ #20152, #19464, #19311) và so kết quả gate với bản v2 hiện tại, gate nào lệch phải giải thích được.
- Chạy thật một review `/review-pr` trên một PR mở của swag-server, gồm test trên k3s.
- Tiêu chí: 268 test Python đã chuyển thành test TS tương đương và đều qua, 2 test TS đang fail được sửa, `rv errors` ghi đúng một lỗi cố ý gây ra cho từng `code` chính.

## 5. Mục tiêu, ngoài mục tiêu, điều cấm

- Mục tiêu: một engine, một cách gọi, mọi lỗi hạ tầng có dòng log có cấu trúc, các lỗi E1-E14 hết hoặc có `code` riêng.
- Ngoài mục tiêu: đổi nội dung các step/rules của reviewer, đổi chính sách gate, đổi agent chạy trên k3s ngoài phần gọi `rv`.
- Điều cấm (thất bại dù chạy được): mất một gate đang bắt lỗi thật; kết quả gate lệch bản cũ mà không giải thích; hai đường chạy song song sau khi xong.

## 6. Hướng tiếp cận đã cân nhắc

| Hướng | Được | Mất |
|-------|------|-----|
| A. Giữ Python, gộp thư mục, thêm sổ lỗi và sửa gốc rễ | Nhanh nhất, giữ 268 test | Vẫn còn bash cho k3s/ssh, vẫn spawn Python từ extension |
| B. TypeScript toàn bộ, làm theo giai đoạn (khuyến nghị) | Một runtime, extension import trực tiếp, bash biến mất | Port khoảng 3.000 dòng và test, rủi ro lệch hành vi gate |
| C. Python toàn bộ (đổi bash sang Python) | Giữ gate Python, bỏ bash | Extension vẫn gọi qua subprocess, hai runtime cho cả repo |

Khuyến nghị B, theo giai đoạn để mỗi giai đoạn đều chạy được:
1. Sổ lỗi (`ledger`) và `rv errors` trước, vì nó cho số liệu để đo các giai đoạn sau. Gộp thư mục, bỏ `v2/`, sửa E5/E14.
2. Port phần bash sang TS: `runner/` (k3s, local, lock, retry, test chạy nền), `github.ts`.
3. Port gate Python sang TS từng gate, mỗi gate đối chiếu với bản Python trên cùng evidence (replay) rồi mới xóa bản cũ.
4. Port UI, board, bỏ hẳn Python và bash khỏi `review-pipeline/`.

## 7. Để lại cho người làm

- Cách `rv` tìm override theo project (khai báo trong `pipeline.json`), miễn là hết symlink ghép.
- Tên chính xác các `code` lỗi, miễn đóng và có tài liệu.
- Thứ tự port gate (gợi ý: các gate nhỏ độc lập trước, `check_draft` sau cùng).

## 8. Việc đang dở ở checkout chính

Checkout chính `pi-guardrails` đang có 4 file chưa commit (`run_pr_tests.sh`, `v2/check_runs.py`, `v2/run_tests_rc.sh`, `v2/test_gates.py`) thuộc về việc khác.
Worktree này tách từ commit `15e2cba` nên không có chúng. Bản vá lưu ở scratchpad của phiên (`main-wip.patch`). Cần quyết định commit chúng ở main trước hay mang vào đây.
