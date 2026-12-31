// Sinh danh sách id cho guard từ bảng "## Comment đã có" của bản nháp, thay cho `rv comments_seen --ids` (lệnh đó
// ghi mọi id đang có, kể cả cái chưa ai đọc, nên guard xanh ngay). Đồng thời kiểm từng dòng đã xếp loại thật.
// In "kind:id" đã sort ra stdout, lỗi ra stderr. Exit 1 nếu thiếu bảng, bảng ghi "điền sau", hoặc có dòng xếp loại không hợp lệ.
import { isMain } from "../is_main.ts";
import { readText, repr } from "./python.ts";

const KINDS = ["đúng", "vô hại", "không thuộc pr này", "chưa kiểm"];
const ONLY_READ = /chưa chạy|chỉ đọc|not run|only read/iu;

/** The ids the draft's comment table classifies, and what is wrong with the table. */
export function commentTable(text: string): { ids: string[]; errors: string[] } {
  const section = /^## Comment đã có[^\n]*\n(.*?)(?=^## |(?![\s\S]))/ms.exec(text);
  const errors: string[] = [];
  const ids = new Set<string>();
  const head = section?.[0].slice(0, section[0].indexOf("\n"));
  if (head === undefined) errors.push('thiếu mục "## Comment đã có"');
  else if (/điền sau/iu.test(head)) errors.push(`tiêu đề bảng hoãn việc đọc: ${repr(head)}`);

  for (const line of section?.[1]!.split("\n") ?? []) {
    const cells = line.trim().replace(/^\|+|\|+$/g, "").split("|").map((cell) => cell.trim());
    if (cells.length < 5 || /^[-: ]*$/.test(cells[0]!) || cells[0] === "id") continue;
    const id = /^(inline|review|conv)[^\p{L}\p{N}_]+(\d+)/u.exec(cells[0]!.replaceAll("`", " "));
    if (!id) {
      errors.push(`không đọc được id: ${repr(cells[0]!)}`);
      continue;
    }
    const key = `${id[1]}:${id[2]}`;
    const kind = cells[3]!.replaceAll("*", "").trim().toLowerCase();
    const label = KINDS.find((known) => kind.startsWith(known));
    const evidence = cells[4]!;
    if (label === undefined) errors.push(`${key} loại ${repr(cells[3]!)} không thuộc (${KINDS.map(repr).join(", ")})`);
    else if ((label === "đúng" || label === "vô hại") && !evidence) errors.push(`${key} xếp "${label}" mà không có bằng chứng`);
    else if (label === "vô hại" && ONLY_READ.test(evidence)) errors.push(`${key} xếp "vô hại" chỉ bằng đọc code (${repr([...evidence].slice(0, 60).join(""))}): chạy thử, hoặc đổi thành "chưa kiểm"`);
    ids.add(key);
  }
  return { ids: [...ids].sort(), errors };
}

if (isMain(import.meta)) {
  const { ids, errors } = commentTable(readText(process.argv[2]!));
  for (const error of errors) console.error(`TABLE: ${error}`);
  console.log(ids.join("\n"));
  process.exitCode = errors.length ? 1 : 0;
}
