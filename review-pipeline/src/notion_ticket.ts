// notion_ticket.ts <page-id> <out.md>   A Notion page as markdown over the public API, for a pod with no browser.
// The token comes from NOTION_TOKEN and the page must be shared with that integration. fetch_ticket.sh greps the Task ID line.
import { writeFileSync } from "node:fs";
import { isMain } from "./is_main.ts";

const API = "https://api.notion.com/v1";
const VERSION = "2022-06-28";

type Rich = { plain_text?: string }[];
type Property = { type: string; unique_id?: { prefix: string | null; number: number } | null; number?: number | null; title?: Rich };
type Page = { properties?: Record<string, Property> };
type Body = { rich_text?: Rich; title?: string; checked?: boolean; language?: string; cells?: Rich[] };
type Block = { type: string; id: string; has_children?: boolean } & Record<string, unknown>;
type BlockList = { results: Block[]; has_more?: boolean; next_cursor?: string | null };

class Fail extends Error {
  status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

async function call(path: string, token: string): Promise<unknown> {
  try {
    const res = await fetch(`${API}/${path}`, {
      headers: { Authorization: `Bearer ${token}`, "Notion-Version": VERSION },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Fail(`TICKET: FAIL  API ${res.status} cho ${path.split("?")[0]}`, res.status);
    return await res.json();
  } catch (err) {
    if (err instanceof Fail) throw err;
    // Not err.message: an invalid header value is quoted there, and that header is the token.
    const { name, cause } = err as Error & { cause?: Error };
    throw new Fail(`TICKET: FAIL  gọi Notion lỗi: ${cause?.message ?? name}`);
  }
}

/** Every child block: Notion answers at most 100 per call, and a ticket that loses its tail loses requirements. */
async function children(blockId: string, token: string): Promise<Block[]> {
  const out: Block[] = [];
  let cursor: string | null | undefined;
  do {
    const page = (await call(`blocks/${blockId}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`, token)) as BlockList;
    out.push(...page.results);
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
  return out;
}

const text = (rich: Rich | undefined) => (rich ?? []).map((part) => part.plain_text ?? "").join("").trim();

const lines = (doc: string) => (doc ? doc.replace(/\n$/, "").split("\n") : []);

/** GENP-6663 lives in a unique_id or a number property: the prefix is the ticket key, the number the Task ID. */
export function taskId(page: Page): [string | null, number | null] {
  for (const [name, prop] of Object.entries(page.properties ?? {})) {
    if (prop.type === "unique_id" && prop.unique_id) return [prop.unique_id.prefix, prop.unique_id.number];
    if (prop.type === "number" && prop.number != null && name.toLowerCase().includes("id")) return [null, Math.trunc(prop.number)];
  }
  return [null, null];
}

export function titleOf(page: Page): string {
  const title = Object.values(page.properties ?? {}).find((prop) => prop.type === "title");
  return title ? text(title.title) : "";
}

async function render(blocks: Block[], token: string, depth = 0): Promise<string> {
  const out: string[] = [];
  const pad = "  ".repeat(depth);
  for (const block of blocks) {
    const kind = block.type;
    const body = (block[kind] ?? {}) as Body;
    const own = text(body.rich_text);
    if (kind === "child_page") out.push(`${pad}- **${body.title ?? ""}**`);
    else if (kind === "paragraph" || kind === "quote" || kind === "callout") {
      if (own) out.push(`${pad}${kind === "quote" ? "> " : ""}${own}`);
    } else if (kind === "heading_1" || kind === "heading_2" || kind === "heading_3") {
      if (own) out.push(`${pad}${"#".repeat(Number(kind.slice(-1)))} ${own}`);
    } else if (kind === "bulleted_list_item") out.push(`${pad}- ${own}`);
    else if (kind === "numbered_list_item") out.push(`${pad}1. ${own}`);
    else if (kind === "to_do") out.push(`${pad}- [${body.checked ? "x" : " "}] ${own}`);
    else if (kind === "code") out.push(`${pad}\`\`\`${body.language ?? ""}`, own, `${pad}\`\`\``);
    else if (kind === "divider") out.push(`${pad}---`);
    else if (kind === "table_row") out.push(`${pad}| ${(body.cells ?? []).map(text).join(" | ")} |`);
    else if (kind === "table") {
      for (const row of lines(await render(await children(block.id, token), token, depth + 1))) out.push(`${pad}${row}`);
    } else if (block.has_children) {
      if (own) out.push(`${pad}- ${own}`);
      out.push(...lines(await render(await children(block.id, token), token, depth + 1)));
    }
  }
  return out.join("\n");
}

export async function main([pageId, out]: string[], env = process.env): Promise<string> {
  if (!pageId || !out) throw new Fail("usage: notion_ticket.ts <page-id> <out.md>");
  const token = env.NOTION_TOKEN;
  if (!token) throw new Fail("TICKET: ABORT NOTION_TOKEN trống");
  let page: Page;
  try {
    page = (await call(`pages/${pageId}`, token)) as Page;
  } catch (err) {
    const { status } = err as Fail;
    if (status === undefined) throw err;
    // Notion answers 404 both for a missing page and for one the integration was never given access to.
    throw new Fail(`TICKET: FAIL  API ${status} cho page ${pageId}: chia sẻ trang đó với integration của NOTION_TOKEN (Notion: ... > Connections)`);
  }
  const [prefix, number] = taskId(page);
  const head = [`# ${titleOf(page) || pageId}`, ""];
  if (number === null) head.push(`- **Notion page:** https://www.notion.so/${pageId.replaceAll("-", "")}`);
  else head.push(`- **Ticket:** ${prefix ? `${prefix}-` : ""}${number}`, `- **Task ID:** ${number}`);
  const doc = `${head.join("\n")}\n\n${await render(await children(pageId, token), token)}\n`;
  try {
    writeFileSync(out, doc);
  } catch (err) {
    throw new Fail(`TICKET: FAIL  không ghi được ${out}: ${(err as Error).message}`);
  }
  return `TICKET: PASS   ${prefix ?? "?"}-${number ?? "None"} -> ${out} (${doc.split("\n").length - 1} lines)`;
}

if (isMain(import.meta)) {
  try {
    console.log(await main(process.argv.slice(2)));
  } catch (err) {
    console.error(err instanceof Fail ? err.message : err);
    process.exit(1);
  }
}
