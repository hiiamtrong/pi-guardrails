// check_base <tools dir> <owner/name> <PR> <base ref>: exit 0 when the base is $BASE_BRANCH (default develop) or the head
// ref of an open parent PR named under PR Dependencies. Han merges a stack into its parent's branch, so a stacked PR
// never targets develop. Prints what accepted it.
import { main, run } from "./shell.ts";

function dependencies(body: string): string[] {
  let inside = false;
  const found = new Set<string>();
  for (const line of body.replaceAll("\r", "").split("\n")) {
    if (!inside && !line.includes("PR Dependencies")) continue;
    for (const match of line.matchAll(/(?:#|\/pull\/)([0-9]+)/g)) found.add(match[1]!);
    inside = !inside || !line.startsWith("## ");
  }
  return [...found].sort();
}

main(([, repo, pr, base]) => {
  if (base === (process.env.BASE_BRANCH || "develop")) {
    console.log(base);
    return 0;
  }
  for (const dep of dependencies(run("gh", ["api", `repos/${repo}/pulls/${pr}`, "--jq", ".body"]).out)) {
    const parent = run("gh", ["api", `repos/${repo}/pulls/${dep}`, "--jq", 'select(.state == "open") | .head.ref'], "ignore").out;
    if (parent && parent === base) {
      console.log(`stacked on open #${dep}, whose head ref is this base`);
      return 0;
    }
  }
  return 1;
});
