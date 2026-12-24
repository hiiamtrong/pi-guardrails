import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { main, taskId, titleOf } from "../../review-pipeline/src/notion_ticket.ts";

const rich = (value: string) => [{ plain_text: value }];
const PAGE = {
  properties: {
    Name: { type: "title", title: rich("Wave 2 M2") },
    "Task ID": { type: "unique_id", unique_id: { prefix: "GENP", number: 6663 } },
  },
};
const BLOCKS: Record<string, object> = {
  "blocks/P1/children?page_size=100": {
    results: [
      { type: "heading_2", heading_2: { rich_text: rich("Scope of Work") } },
      { type: "bulleted_list_item", bulleted_list_item: { rich_text: rich("split per scenario") } },
    ],
    has_more: true,
    next_cursor: "c1",
  },
  "blocks/P1/children?page_size=100&start_cursor=c1": {
    results: [
      { type: "to_do", to_do: { checked: true, rich_text: rich("R2 dry run") } },
      { type: "to_do", to_do: { checked: false, rich_text: rich("R3 dry run") } },
      { type: "child_page", child_page: { title: "Rehearsal notes" } },
      { id: "B9", type: "toggle", has_children: true, toggle: { rich_text: rich("Acceptance criteria") } },
      { id: "T1", type: "table", has_children: true, table: {} },
    ],
    has_more: false,
    next_cursor: null,
  },
  "blocks/B9/children?page_size=100": {
    results: [{ type: "code", code: { language: "bash", rich_text: rich("pytest -q") } }],
    has_more: false,
    next_cursor: null,
  },
  "blocks/T1/children?page_size=100": {
    results: [{ type: "table_row", table_row: { cells: [rich("AC-5"), rich("verified on DEV")] } }],
    has_more: false,
    next_cursor: null,
  },
};

type Fetch = (url: string) => Promise<Response>;

// One mock per test: stacked mocks of the same global restore in the wrong order and leak into the next test.
function api(t: TestContext, page: object = PAGE, fetch?: Fetch): string {
  t.mock.method(globalThis, "fetch", fetch ?? (async (url: string) => {
    const path = url.replace("https://api.notion.com/v1/", "");
    return Response.json(path.startsWith("pages/") ? page : BLOCKS[path]);
  }));
  const dir = mkdtempSync(join(tmpdir(), "rv-notion-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "ticket.md");
}

const ENV = { NOTION_TOKEN: "token" };

test("a page is read across pages of blocks, with its Task ID line, nested blocks and tables", async (t) => {
  const out = api(t);
  assert.equal(await main(["P1", out], ENV), `TICKET: PASS   GENP-6663 -> ${out} (15 lines)`);
  assert.equal(readFileSync(out, "utf8"), [
    "# Wave 2 M2", "", "- **Ticket:** GENP-6663", "- **Task ID:** 6663", "",
    "## Scope of Work", "- split per scenario", "- [x] R2 dry run", "- [ ] R3 dry run", "- **Rehearsal notes**",
    "- Acceptance criteria", "  ```bash", "pytest -q", "  ```", "  | AC-5 | verified on DEV |", "",
  ].join("\n"));
});

test("a page without a task id still writes the link, and a number property with id in its name counts", async (t) => {
  const page = { properties: { Name: { type: "title", title: rich("No id") } } };
  assert.deepEqual(taskId(page), [null, null]);
  assert.equal(titleOf(page), "No id");
  assert.deepEqual(taskId({ properties: { "Task id": { type: "number", number: 7 } } }), [null, 7]);
  const out = api(t, page);
  BLOCKS["blocks/ab-cd/children?page_size=100"] = { results: [], has_more: false };
  await main(["ab-cd", out], ENV);
  assert.match(readFileSync(out, "utf8"), /^# No id\n\n- \*\*Notion page:\*\* https:\/\/www\.notion\.so\/abcd\n/);
});

test("empty page properties and title text fall back to the page id", async (t) => {
  assert.equal(titleOf({}), "");
  assert.deepEqual(taskId({ properties: {} }), [null, null]);
  assert.equal(titleOf({ properties: { Name: { type: "title", title: [] } } }), "");
  const out = api(t, { properties: { Name: { type: "title", title: rich("") } } });
  BLOCKS["blocks/empty/children?page_size=100"] = { results: [], has_more: false };
  await main(["empty", out], ENV);
  assert.match(readFileSync(out, "utf8"), /^# empty\n\n- \*\*Notion page:\*\*/);
  await assert.rejects(main(["", out], ENV), /usage:/);
  await assert.rejects(main(["empty", ""], ENV), /usage:/);
});

test("zero and negative numeric task ids are preserved", () => {
  for (const number of [0, -7]) {
    assert.deepEqual(taskId({ properties: { "Task ID": { type: "number", number } } }), [null, number]);
    assert.deepEqual(taskId({ properties: { Task: { type: "unique_id", unique_id: { prefix: "GENP", number } } } }), ["GENP", number]);
  }
});

test("no token, a missing argument and a file that cannot be written each stop with a reason", async (t) => {
  const out = api(t);
  await assert.rejects(main(["P1", out], {}), /NOTION_TOKEN trống/);
  await assert.rejects(main(["P1"], ENV), /usage:/);
  await assert.rejects(main(["P1", join(out, "no", "dir.md")], ENV), /không ghi được/);
});

test("an API refusal on the page says to share it", async (t) => {
  const out = api(t, PAGE, async () => new Response("", { status: 404 }));
  await assert.rejects(main(["P1", out], ENV), /API 404 cho page P1: chia sẻ trang/);
});

test("an API refusal on the blocks names the request", async (t) => {
  const out = api(t, PAGE, async (url) => (url.includes("/pages/") ? Response.json(PAGE) : new Response("", { status: 502 })));
  await assert.rejects(main(["P1", out], ENV), /API 502 cho blocks\/P1\/children$/);
});

test("a network error is reported with its cause", async (t) => {
  const out = api(t, PAGE, async () => {
    throw new TypeError("fetch failed", { cause: new Error("ENOTFOUND api.notion.com") });
  });
  await assert.rejects(main(["P1", out], ENV), /gọi Notion lỗi: ENOTFOUND api\.notion\.com/);
});

// The real fetch: it rejects the header before connecting, and its own message quotes the value.
test("a malformed token never reaches the message", async () => {
  await assert.rejects(main(["P1", "/nonexistent/ticket.md"], { NOTION_TOKEN: "secret\nvalue" }), (err: Error) => /gọi Notion lỗi: TypeError/.test(err.message) && !err.message.includes("secret"));
});
