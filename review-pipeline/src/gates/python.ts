import { readFileSync } from "node:fs";

// Python text mode turned every line ending into "\n"; the ported line regexes rely on that.
export const readText = (path: string) => readFileSync(path, "utf8").replace(/\r\n?/g, "\n");

// Python's repr() of a string, so ported gate messages read as before.
export function repr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t").replaceAll(quote, `\\${quote}`);
  return quote + escaped + quote;
}

export const reprList = (values: (string | number)[]) => `[${values.map((value) => (typeof value === "number" ? value : repr(value))).join(", ")}]`;

// Python's \w and \b cover every Unicode letter; JavaScript's stop at ASCII, which cuts Vietnamese words apart.
export const W = "[\\p{L}\\p{N}_]";
export const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;

export const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

// Python slices and counts by code point.
export const head = (text: string, count: number) => [...text].slice(0, count).join("");
