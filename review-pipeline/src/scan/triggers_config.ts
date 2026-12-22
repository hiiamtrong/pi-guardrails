// The words the step 04 triggers look for. check_draft.py still reads triggers_config.py, so the defaults live in both until it is ported.
// A repo adds its own words under `triggers` in pipeline.json, written in Python regex syntax.

const SOURCE_EXT = ["py", "go", "ts", "tsx", "js", "jsx", "mjs", "cjs", "java", "kt", "scala", "rs", "rb", "php", "cs", "swift", "c", "cc", "cpp", "h", "hpp", "sql"];
const CONFIG_EXT = ["yaml", "yml", "toml", "ini", "env", "properties"];

export const DEFAULTS = {
  // Bare `.remove(` and `.pop(` are not matched: they are usually an in-memory list or dict. A repo whose ORM removes that way adds the word.
  delete: String.raw`(?ix)
        \b\w*(?:delete|drop|prune|purge|truncate|destroy|unlink|rmtree|evict|erase|cleanup|clean_up)\w*(?:\.\w+)?\s*\(
      | \bDELETE\s+FROM\b
      | \bDROP\s+(?:TABLE|INDEX|COLUMN|CONSTRAINT|DATABASE|SCHEMA)\b
      | \bTRUNCATE\s+TABLE\b
      | \$(?:unset|pull|pullAll)\b
      | \b(?:unset|pull|pull_all)__\w+
      | \bexpireAfterSeconds\b
      | \bexpire\w*\s*\(
      | \bre-?key\b
      | \bos\.remove\b
      | \.deleted_count\b
      | \b(?:is_deleted|deleted_at|soft_delete\w*)\s*=(?=(?P<ws>\s*))(?P=ws)(?!False\b|None\b|0\b|null\b)
    `,
  rolloutPath: String.raw`^(?:alembic/|(?:.*/)?migrations?/|db/migrate/|deploy/|charts?/|helm/|k8s/|.*/jobs/.*\.ya?ml$|.*values[^/]*\.ya?ml$|.*\.sql$)`,
  rolloutLine: String.raw`(?i)(create_index|createIndex|ensure_index|add_index|drop_index|CREATE\s+(UNIQUE\s+)?INDEX|ALTER\s+TABLE|\.command\(|@click\.command|add_column|drop_column|op\.execute|['"]indexes['"]\s*:|expireAfterSeconds)`,
  descRollout: String.raw`(?i)(createIndex|create_index|manually|by hand|pre-deploy|post-deploy|before deploy|after deploy|run (it )?once|one-off)`,
  flag: String.raw`(?i)(feature[_ -]?(flag|toggle)s?|kill[_ -]?switch|growthbook|launchdarkly|unleash|migration_state|rollout[_ -]?percent)`,
  cross: null,
  contract: String.raw`(?i)(pagination|\blink_pages\b|\bnext[_ -]?(?:page|cursor)\b|\b(?:request|response)[_ -]?(?:schema|header|format)\b)`,
  crossFile: null,
  crossDirs: null,
  flagPaths: null,
  sentry: null,
  crossByExt: {},
  sourceExt: SOURCE_EXT,
  configExt: CONFIG_EXT,
};

const REQUIRED = ["delete", "rolloutPath", "rolloutLine", "descRollout", "flag"] as const;
const OPTIONAL = ["contract", "cross", "crossFile", "crossDirs", "flagPaths", "sentry"] as const;
const WORD = String.raw`\p{L}\p{N}_`;
const BOUNDARY = `(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`;
const NOT_BOUNDARY = `(?:(?<=[${WORD}])(?=[${WORD}])|(?<![${WORD}])(?![${WORD}]))`;
const SYNTAX = "^$\\.*+?()[]{}|/";

// Python's `\w`, `\b` and `\d` are Unicode-aware while JavaScript's are not, and several Python constructs do not exist there
// at all. Anything this cannot reproduce throws, so a pattern never turns into a different one silently.
export function pyRegex(pattern: string): RegExp {
  let i = 0;
  let inline = "";
  for (const head of /^(?:\(\?[a-zA-Z]+\))*/.exec(pattern)![0].matchAll(/[a-zA-Z]+/g)) {
    inline += head[0];
    i += head[0].length + 3;
  }
  if (/[^imsxu]/.test(inline)) throw new Error(`unsupported inline flag in (?${inline})`);
  const verbose = inline.includes("x");
  let out = "";
  let inClass = false;

  const quantifier = (text: string) => {
    out += text;
    if (pattern[i] === "+") throw new Error("possessive quantifiers are not supported");
    if (pattern[i] === "?") out += pattern[i++];
  };

  while (i < pattern.length) {
    const c = pattern[i++];
    if (c === "\\") {
      const n = pattern[i++];
      if (n === undefined) throw new Error("bad escape at end of pattern");
      if (!/[A-Za-z0-9]/.test(n)) out += SYNTAX.includes(n) || (inClass && n === "-") ? `\\${n}` : n;
      else if (n === "w") out += inClass ? WORD : `[${WORD}]`;
      else if (n === "W" && !inClass) out += `[^${WORD}]`;
      else if (n === "d") out += String.raw`\p{Nd}`;
      else if (n === "D") out += String.raw`\P{Nd}`;
      else if (n === "b") out += inClass ? "\\b" : BOUNDARY;
      else if (n === "B" && !inClass) out += NOT_BOUNDARY;
      else if (n === "A" && !inClass) out += String.raw`(?<![\s\S])`;
      else if (n === "Z" && !inClass) out += String.raw`(?![\s\S])`;
      else if (/[sSnrtfvxu0-9]/.test(n)) out += `\\${n}`;
      else throw new Error(`unsupported escape \\${n}`);
    } else if (inClass) {
      if (c === "]") inClass = false;
      out += c;
    } else if (verbose && /\s/.test(c)) {
      continue;
    } else if (verbose && c === "#") {
      while (i < pattern.length && pattern[i] !== "\n") i++;
    } else if (c === "[") {
      inClass = true;
      out += c;
      if (pattern[i] === "^") out += pattern[i++];
      if (pattern[i] === "]") out += `\\${pattern[i++]}`;
    } else if (c === ".") {
      out += inline.includes("s") ? "." : String.raw`[^\n]`;
    } else if (c === "$") {
      out += inline.includes("m") ? "$" : String.raw`(?=\n?(?![\s\S]))`;
    } else if (c === "(" && pattern[i] === "?") {
      const group = /^\?(?::|=|!|<=|<!|P<|P=(\w+)\)|#[^)]*\))/.exec(pattern.slice(i));
      if (!group) throw new Error(`unsupported group (${pattern.slice(i, i + 2)}`);
      i += group[0].length;
      if (group[1]) out += `\\k<${group[1]}>`;
      else if (!group[0].startsWith("?#")) out += `(${group[0].replace("P<", "<")}`;
    } else if (c === "*" || c === "+" || c === "?") {
      quantifier(c);
    } else if (c === "{") {
      const bounds = /^(\d*)(,?)(\d*)\}/.exec(pattern.slice(i));
      if (bounds && (bounds[1] || bounds[2])) {
        i += bounds[0].length;
        quantifier(`{${bounds[1] || 0}${bounds[2]}${bounds[3]}}`);
      } else out += "\\{";
    } else if (c === "}" || c === "]") {
      out += `\\${c}`;
    } else out += c;
  }
  return new RegExp(out, `u${[..."ims"].filter((f) => inline.includes(f)).join("")}`);
}

export type Vocabulary = Record<(typeof REQUIRED)[number], RegExp> &
  Record<(typeof OPTIONAL)[number], RegExp | null> & {
    flagPathsText: string;
    crossByExt: Map<string, RegExp>;
    sourceExt: Set<string>;
    configExt: Set<string>;
  };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function compile(key: string, value: unknown): RegExp {
  if (typeof value !== "string") throw new Error(`ABORT: pipeline.json "triggers.${key}" must be a string`);
  try {
    return pyRegex(value);
  } catch (error) {
    throw new Error(`ABORT: pipeline.json "triggers.${key}" is not a valid Python regex: ${(error as Error).message}`);
  }
}

export function loadTriggers(raw: string | undefined = process.env.TRIGGERS): Vocabulary {
  let given: unknown = {};
  if (raw) {
    try {
      given = JSON.parse(raw);
    } catch (error) {
      throw new Error(`ABORT: TRIGGERS is not JSON: ${(error as Error).message}`);
    }
  }
  if (!isObject(given)) throw new Error("ABORT: TRIGGERS is not a JSON object");
  const known = Object.keys(DEFAULTS).sort();
  const unknown = Object.keys(given).filter((key) => !Object.hasOwn(DEFAULTS, key)).sort();
  if (unknown.length) throw new Error(`ABORT: pipeline.json "triggers" has unknown keys ${JSON.stringify(unknown)}; known: ${JSON.stringify(known)}`);
  const merged: Record<string, unknown> = { ...DEFAULTS, ...given };
  const word = pyRegex(String.raw`^\w+\Z`);
  const extensions = (key: string) => {
    const list = merged[key];
    if (!Array.isArray(list) || !list.every((e) => typeof e === "string" && word.test(e)))
      throw new Error(`ABORT: pipeline.json "triggers.${key}" must be a list of extensions without a dot`);
    return new Set<string>(list);
  };
  const byExt = merged.crossByExt;
  if (!isObject(byExt) || !Object.values(byExt).every((v) => typeof v === "string"))
    throw new Error('ABORT: pipeline.json "triggers.crossByExt" must map an extension (".go") to a regex');
  return {
    ...(Object.fromEntries(REQUIRED.map((key) => [key, compile(key, merged[key])])) as Record<(typeof REQUIRED)[number], RegExp>),
    ...(Object.fromEntries(OPTIONAL.map((key) => [key, merged[key] === null ? null : compile(key, merged[key])])) as Record<(typeof OPTIONAL)[number], RegExp | null>),
    flagPathsText: String(merged.flagPaths),
    crossByExt: new Map(Object.entries(byExt).map(([k, v]) => [k.replace(/^\.+/, ""), compile(`crossByExt.${k}`, v)])),
    sourceExt: extensions("sourceExt"),
    configExt: extensions("configExt"),
  };
}

export function ext(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
}

const TEST_PATH = pyRegex(String.raw`(^|/)(tests?|__tests__|spec)/|(_test|\.test|\.spec)\.\w+$|(^|/)test_[^/]*$`);
export const isTest = (path: string): boolean => TEST_PATH.test(path);
