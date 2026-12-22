import { readFileSync } from "node:fs";

// Python text mode turned every line ending into "\n"; the ported line regexes rely on that.
export const readText = (path: string) => readFileSync(path, "utf8").replace(/\r\n?/g, "\n");

// Python's repr() of a string, so ported gate messages read as before.
export function repr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t").replaceAll(quote, `\\${quote}`);
  return quote + escaped + quote;
}
