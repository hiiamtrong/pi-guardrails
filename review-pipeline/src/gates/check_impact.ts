// Gate 02: impact-map.txt exists, has every section, and was made for the head under review.
// A map for another range, or one a failed git call left empty, still has every "## " heading, so counting headings alone
// passed it. The header "# Impact map <base10>..<head10>" names the range; a map whose head is not the PR's current head
// fails. A different base is only a warning: a stacked PR is based on its parent's branch.
// A header with ref names instead of shas (the Go map) cannot be checked and says so.
import { statSync } from "node:fs";
import { parseArgs } from "node:util";
import { readText } from "./python.ts";

const HEADER = /^# Impact map (?:\([A-Za-z]+\) )?([0-9a-f]{10})\.\.([0-9a-f]{10})$/m;

function main(): number {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { head: { type: "string" }, base: { type: "string" }, sections: { type: "string", default: "8" } },
  });
  const [path] = positionals;
  const sections = Number(values.sections);
  if (!path || values.head === undefined || values.base === undefined || !Number.isInteger(sections)) {
    console.error("usage: check_impact <impact-map.txt> --head SHA --base SHA [--sections N]");
    return 2;
  }
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
    console.log(`MAP: FAIL no ${path} (impact map not run, or run without saving)`);
    return 1;
  }
  const text = readText(path);
  const found = text.match(/^## /gm)?.length ?? 0;
  if (found < sections) {
    console.log(`MAP: FAIL only ${found}/${sections} sections: the tool broke?`);
    return 1;
  }
  const header = HEADER.exec(text);
  if (!header) {
    console.log(`WARN MAP: the header has no shas, so the map cannot be tied to a head (${found} sections)`);
    return 0;
  }
  const [, base, head] = header;
  if (head !== values.head.slice(0, 10)) {
    console.log(`MAP: FAIL the map was made for head ${head}, the PR is at ${values.head.slice(0, 10)}: run it again`);
    return 1;
  }
  if (base !== values.base.slice(0, 10)) console.log(`WARN MAP: base ${base} is not the merge-base with the target branch (${values.base.slice(0, 10)}); fine for a stacked PR`);
  console.log(`MAP: PASS ${found} sections, ${base}..${head}`);
  return 0;
}

process.exitCode = main();
