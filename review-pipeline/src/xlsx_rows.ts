// xlsx_rows.ts <file.xlsx> > rows.json   Every sheet as JSON: {sheet: [[row_number, {column: value}], ...]}.
// Node has neither a zip nor an XML reader. These cover what a workbook holds and stop on anything else rather than guess.
import { readFileSync } from "node:fs";
import { crc32, inflateRawSync } from "node:zlib";
import { isMain } from "./is_main.ts";

const M = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}";
const R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}";
const MAX_PART = 256 * 1024 * 1024;

export function unzip(buf: Buffer): Map<string, () => Buffer> {
  const end = buf.lastIndexOf("PK\x05\x06", undefined, "latin1");
  if (end < 0) throw new Error("not a zip file");
  let at = buf.readUInt32LE(end + 16);
  if (at === 0xffffffff) throw new Error("zip64 archives are not supported");
  const parts = new Map<string, () => Buffer>();
  for (let left = buf.readUInt16LE(end + 10); left > 0; left--) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("corrupt zip directory");
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const size = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    parts.set(name, () => {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + size);
      if (method !== 0 && method !== 8) throw new Error(`${name}: compression method ${method} is not supported`);
      const data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: MAX_PART });
      if (crc32(data) !== crc) throw new Error(`${name}: bad CRC`);
      return data;
    });
  }
  return parts;
}

export type Element = { name: string; attrs: Map<string, string>; children: Element[]; text: string };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const decode = (value: string) =>
  value.replace(/&([^;&]*);?/g, (whole, ref: string) => {
    const number = /^#(x?)([0-9a-fA-F]+)$/.exec(ref);
    const char = number ? String.fromCodePoint(Number.parseInt(number[2], number[1] ? 16 : 10)) : Object.hasOwn(ENTITIES, ref) ? ENTITIES[ref] : undefined;
    if (char === undefined || !whole.endsWith(";")) throw new Error(`unknown XML entity ${whole}`);
    return char;
  });

const TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)|</g;

/** Names come out as `{namespace}local`, so a prefix a producer chose does not matter. */
export function parseXml(source: string): Element {
  const top: Element = { name: "", attrs: new Map(), children: [], text: "" };
  const stack = [{ tag: "", node: top, spaces: new Map<string, string>() }];
  for (const [token, cdata, closing, tag, attributes, selfClosing, chars] of source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").matchAll(TOKEN)) {
    const open = stack[stack.length - 1];
    if (chars !== undefined || cdata !== undefined) {
      if (!open.node.children.length) open.node.text += cdata ?? decode(chars);
    } else if (closing) {
      if (stack.length === 1 || closing !== open.tag) throw new Error(`mismatched </${closing}>`);
      stack.pop();
    } else if (tag) {
      const raw = [...attributes.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1], decode((m[2] ?? m[3]).replace(/[\t\n]/g, " "))]);
      const spaces = new Map(open.spaces);
      for (const [key, value] of raw) if (key === "xmlns" || key.startsWith("xmlns:")) spaces.set(key.slice(6), value);
      const resolve = (name: string, bare: string) => {
        const colon = name.indexOf(":");
        const space = spaces.get(colon < 0 ? bare : name.slice(0, colon));
        return space ? `{${space}}${name.slice(colon + 1)}` : name;
      };
      // An attribute without a prefix is in no namespace, unlike an element, which takes the default one.
      const node: Element = { name: resolve(tag, ""), attrs: new Map(raw.map(([key, value]) => [key.includes(":") ? resolve(key, "") : key, value])), children: [], text: "" };
      open.node.children.push(node);
      if (!selfClosing) stack.push({ tag, node, spaces });
    } else if (token === "<") throw new Error("malformed XML");
  }
  if (stack.length !== 1 || top.children.length !== 1) throw new Error("malformed XML");
  return top.children[0];
}

function* iter(node: Element, name: string): Generator<Element> {
  if (node.name === name) yield node;
  for (const child of node.children) yield* iter(child, name);
}

const textOf = (node: Element) => [...iter(node, `${M}t`)].map((t) => t.text).join("");

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`workbook lacks ${what}`);
  return value;
}

function integer(value: string, what: string): number {
  if (!/^\s*\d+\s*$/.test(value)) throw new Error(`${what} is not a number: ${value}`);
  return Number(value);
}

export type Row = [number, Record<string, string | null>];

export function readWorkbook(file: Buffer): Map<string, Row[]> {
  const parts = unzip(file);
  const xml = (name: string) => parseXml(new TextDecoder("utf-8", { fatal: true }).decode(need(parts.get(name), name)()));
  const shared = parts.has("xl/sharedStrings.xml") ? [...iter(xml("xl/sharedStrings.xml"), `${M}si`)].map(textOf) : [];
  const targets = new Map(xml("xl/_rels/workbook.xml.rels").children.map((rel) => [rel.attrs.get("Id"), rel.attrs.get("Target")]));
  const sheets = new Map<string, Row[]>();
  for (const sheet of iter(xml("xl/workbook.xml"), `${M}sheet`)) {
    const target = need(targets.get(sheet.attrs.get(`${R}id`)), "a sheet target").replace(/^\/+/, "");
    const rows: Row[] = [];
    for (const row of iter(xml(target.startsWith("xl/") ? target : `xl/${target}`), `${M}row`)) {
      const cells: Record<string, string | null> = {};
      for (const cell of iter(row, `${M}c`)) {
        const v = cell.children.find((child) => child.name === `${M}v`);
        const kind = cell.attrs.get("t");
        let value: string | null = v ? v.text || null : "";
        if (kind === "s" && v) value = need(shared[integer(v.text, "a shared string index")], `shared string ${v.text}`);
        else if (kind === "inlineStr") value = textOf(cell);
        if (value !== "") cells[need(cell.attrs.get("r"), "a cell reference").replace(/\d+$/, "")] = value;
      }
      if (Object.keys(cells).length) rows.push([integer(need(row.attrs.get("r"), "a row number"), "a row number"), cells]);
    }
    sheets.set(need(sheet.attrs.get("name"), "a sheet name"), rows);
  }
  return sheets;
}

/** Written by hand: an object would move a sheet named like a number ahead of the others. */
export function toJson(sheets: Map<string, Row[]>): string {
  const entries = [...sheets].map(([name, rows]) => ` ${JSON.stringify(name)}: ${JSON.stringify(rows, null, 1).replaceAll("\n", "\n ")}`);
  return entries.length ? `{\n${entries.join(",\n")}\n}` : "{}";
}

if (isMain(import.meta)) {
  const [file] = process.argv.slice(2);
  try {
    if (!file) throw new Error("usage: xlsx_rows.ts <file.xlsx>");
    process.stdout.write(toJson(readWorkbook(readFileSync(file))));
  } catch (err) {
    console.error(`xlsx_rows: ${(err as Error).message}`);
    process.exit(1);
  }
}
