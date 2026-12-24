import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";

import { parseXml, readWorkbook, toJson } from "../../review-pipeline/src/xlsx_rows.ts";

function zip(files: Record<string, string>, method = 8): Buffer {
  const body: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const packed = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(Buffer.byteLength(name), 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(Buffer.byteLength(name), 28);
    entry.writeUInt32LE(offset, 42);
    body.push(local, Buffer.from(name), packed);
    directory.push(entry, Buffer.from(name));
    offset += 30 + Buffer.byteLength(name) + packed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, ...directory, end]);
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const sheet = (rows: string) => `<?xml version="1.0" encoding="UTF-8"?>\r\n<worksheet ${NS}><sheetData>${rows}</sheetData></worksheet>`;

const BOOK = {
  "xl/workbook.xml": `<workbook ${NS}><sheets><sheet name="Cases &amp; steps" r:id="rId1"/><sheet name="2026" r:id="rId2"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
  "xl/sharedStrings.xml": `<sst ${NS}><si><t>Login</t></si><si><r><t xml:space="preserve">Rich </t></r><r><t>text</t></r></si><si><t/></si></sst>`,
  "xl/worksheets/sheet1.xml": sheet(
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>' +
    '<row r="2"><c r="A2" t="inlineStr"><is><t>a &lt;b&gt; &#233;&#x1F600;<![CDATA[ <raw> ]]></t></is></c><c r="AB2"><v>3.5</v></c><c r="C2" s="1"/><c r="D2"><v></v></c></row>' +
    '<row r="3"><c r="A3"/></row>',
  ),
  // A producer may pick its own prefix for the same namespace.
  "xl/worksheets/sheet2.xml": '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="7"><x:c r="B7" t="b"><x:v>1</x:v></x:c></x:row></x:sheetData></x:worksheet>',
};

const EXPECTED = `{
 "Cases & steps": [
  [
   1,
   {
    "A": "Login",
    "B": "Rich text"
   }
  ],
  [
   2,
   {
    "A": "a <b> é😀 <raw> ",
    "AB": "3.5",
    "D": null
   }
  ]
 ],
 "2026": [
  [
   7,
   {
    "B": "1"
   }
  ]
 ]
}`;

function run(t: TestContext, data: Buffer) {
  const dir = mkdtempSync(join(tmpdir(), "rv-xlsx-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.xlsx"), data);
  const script = join(import.meta.dirname, "..", "..", "review-pipeline", "src", "xlsx_rows.ts");
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, join(dir, "a.xlsx")], { encoding: "utf8" });
}

test("every sheet comes out in workbook order with shared, rich, inline and plain values", (t) => {
  for (const method of [0, 8]) {
    const done = run(t, zip(BOOK, method));
    assert.equal(done.status, 0, done.stderr);
    assert.equal(done.stdout, EXPECTED);
  }
});

test("a workbook without shared strings and with an empty sheet list still reads", () => {
  const files = { "xl/workbook.xml": `<workbook ${NS}><sheets/></workbook>`, "xl/_rels/workbook.xml.rels": "<Relationships/>" };
  assert.equal(toJson(readWorkbook(zip(files))), "{}");
});

test("a file that is not a zip, a missing part and a damaged part stop with a reason", (t) => {
  const done = run(t, Buffer.from("not a zip at all"));
  assert.equal(done.status, 1);
  assert.match(done.stderr, /^xlsx_rows: not a zip file/);
  assert.equal(done.stdout, "");
  assert.throws(() => readWorkbook(zip({ "xl/workbook.xml": "<workbook/>" })), /lacks xl\/_rels\/workbook\.xml\.rels/);
  const damaged = zip(BOOK, 0);
  damaged[damaged.indexOf("Login")] = 0x6c;
  assert.throws(() => readWorkbook(damaged), /sharedStrings\.xml: bad CRC/);
});

test("unsupported zip64, corrupt directory and unsupported compression stop with their reason", () => {
  const zip64 = zip(BOOK);
  zip64.writeUInt32LE(0xffffffff, zip64.length - 6);
  assert.throws(() => readWorkbook(zip64), /zip64 archives are not supported/);

  const corrupt = zip(BOOK);
  const directory = corrupt.readUInt32LE(corrupt.length - 6);
  corrupt.writeUInt32LE(0, directory);
  assert.throws(() => readWorkbook(corrupt), /corrupt zip directory/);

  assert.throws(() => readWorkbook(zip(BOOK, 12)), /xl\/sharedStrings\.xml: compression method 12 is not supported/);
});

test("a mismatched closing tag names the unexpected tag", () => {
  assert.throws(() => parseXml("<a><b></a>"), /mismatched <\/a>/);
});

test("the last shared string index works and the next index is rejected", () => {
  const withIndex = (index: number) => zip({ ...BOOK, "xl/worksheets/sheet1.xml": sheet(`<row r="1"><c r="A1" t="s"><v>${index}</v></c></row>`) });
  assert.deepEqual(readWorkbook(withIndex(2)).get("Cases & steps"), [], "the last string is empty, so the row is omitted");
  assert.throws(() => readWorkbook(withIndex(3)), /lacks shared string 3/);
});

test("zero and negative row numbers, shared string indexes and cell values", () => {
  const withRows = (rows: string) => zip({ ...BOOK, "xl/worksheets/sheet1.xml": sheet(rows) });
  const rows = '<row r="0"><c r="A0" t="s"><v>0</v></c><c r="B0"><v>0</v></c><c r="C0"><v>-7</v></c><c r="D0"><v/></c></row>';
  const workbook = readWorkbook(withRows(rows));
  assert.deepEqual(workbook.get("Cases & steps"), [[0, { A: "Login", B: "0", C: "-7", D: null }]]);
  assert.match(toJson(workbook), /"D": null/);
  assert.throws(() => readWorkbook(withRows('<row r="-1"><c r="A1"><v>1</v></c></row>')), /a row number is not a number: -1/);
  assert.throws(() => readWorkbook(withRows('<row r="1"><c r="A1" t="s"><v>-1</v></c></row>')), /a shared string index is not a number: -1/);
});

test("broken XML is refused, not read in part", () => {
  for (const bad of ["<a><b></a>", "<a>", "<a/><b/>", "", "<a>&nbsp;</a>", "<a>fish & chips</a>", "<!DOCTYPE a><a/>", "<a b='<'/>"]) {
    assert.throws(() => parseXml(bad), Error, bad);
  }
});

test("a shared string index or row number that is not there stops the read", () => {
  const withRows = (rows: string) => zip({ ...BOOK, "xl/worksheets/sheet1.xml": sheet(rows) });
  assert.throws(() => readWorkbook(withRows('<row r="1"><c r="A1" t="s"><v>9</v></c></row>')), /lacks shared string 9/);
  assert.throws(() => readWorkbook(withRows('<row r="1"><c r="A1" t="s"><v>x</v></c></row>')), /is not a number: x/);
  assert.throws(() => readWorkbook(withRows('<row><c r="A1"><v>1</v></c></row>')), /lacks a row number/);
});
