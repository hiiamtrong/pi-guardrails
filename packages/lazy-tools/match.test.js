import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lazyTools, {
  formatSearchResult,
  shouldUseLazyTools,
  TOOL_LOADING_GUIDELINES,
} from "./index";
import { findMatchingTools } from "./match";

const configPath = join(mkdtempSync(join(tmpdir(), "lazy-tools-")), "lazy-tools.json");
process.env.PI_LAZY_TOOLS_CONFIG = configPath;

const tools = [
  {
    name: "ctx_batch_execute",
    description: "Run multiple commands and summarize large output",
  },
  { name: "web_search", description: "Search the web for current information" },
  {
    name: "memory_search",
    description: "Search persistent memory from previous sessions",
  },
  { name: "subagent", description: "Delegate work to a focused child agent" },
];

function setup() {
  let active = ["lazy_tool_search"];
  let definition;
  lazyTools({
    getActiveTools: () => active,
    getAllTools: () => [{ name: "ctx_execute", description: "Execute code" }],
    setActiveTools: (names) => { active = names; },
    registerTool: (tool) => { definition = tool; },
    registerCommand: () => {},
    on: () => {},
  });
  return { definition, getActive: () => active };
}

describe("shouldUseLazyTools", () => {
  test("prunes interactive TUI sessions but preserves headless tool profiles", () => {
    const previous = process.env.PI_LAZY_TOOLS_FORCE;
    delete process.env.PI_LAZY_TOOLS_FORCE;
    try {
      expect(shouldUseLazyTools({ mode: "tui", hasUI: true })).toBe(true);
      expect(shouldUseLazyTools({ mode: "json", hasUI: false })).toBe(false);
      expect(shouldUseLazyTools({ mode: "print", hasUI: false })).toBe(false);
      expect(shouldUseLazyTools({ mode: "rpc", hasUI: true })).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.PI_LAZY_TOOLS_FORCE;
      else process.env.PI_LAZY_TOOLS_FORCE = previous;
    }
  });
});

describe("findMatchingTools", () => {
  test("prioritizes an exact normalized tool name", () => {
    expect(findMatchingTools("ctx batch execute", tools, 2)[0]).toBe(
      "ctx_batch_execute",
    );
  });

  test("finds tools by capability description", () => {
    expect(findMatchingTools("persistent memory", tools, 2)[0]).toBe(
      "memory_search",
    );
  });

  test("limits results and ignores generic words", () => {
    expect(findMatchingTools("use tools for search", tools, 2)).toHaveLength(2);
    expect(findMatchingTools("use the tools", tools)).toEqual([]);
  });
});


describe("findMatchingTools with odd input", () => {
  test("returns nothing for blank, punctuation-only or too-short queries", () => {
    for (const query of ["", "   ", "!!! ???", "a b", "to of"]) {
      expect(findMatchingTools(query, tools)).toEqual([]);
    }
  });

  test("ignores case and punctuation in the query", () => {
    expect(findMatchingTools("MEMORY-Search!", tools, 1)).toEqual(["memory_search"]);
  });

  test("matches on promptGuidelines when the tool has them, and works when it has none", () => {
    const withGuidelines = [
      { name: "deploy_helper", description: "", promptGuidelines: ["Run kubernetes rollouts"] },
      { name: "plain_tool", description: "no guidelines here" },
    ];
    expect(findMatchingTools("kubernetes", withGuidelines)).toEqual(["deploy_helper"]);
    expect(findMatchingTools("guidelines", withGuidelines)).toEqual(["plain_tool"]);
  });

  test("returns nothing for an empty registry or a zero limit", () => {
    expect(findMatchingTools("search", [])).toEqual([]);
    expect(findMatchingTools("search", tools, 0)).toEqual([]);
  });

  test("a repeated query word does not change the result", () => {
    expect(findMatchingTools("search search search", tools)).toEqual(
      findMatchingTools("search", tools),
    );
  });
});

describe("tool loading guard", () => {
  test("returns direct-invocation instructions from the registered tool", async () => {
    let active = ["lazy_tool_search"];
    let definition;
    lazyTools({
      getActiveTools: () => active,
      getAllTools: () => [{ name: "ctx_execute", description: "Execute code" }],
      setActiveTools: (names) => { active = names; },
      registerTool: (tool) => { definition = tool; },
      registerCommand: () => {},
      on: () => {},
    });

    const result = await definition.execute("test", { names: ["ctx_execute"] });
    expect(active).toEqual(["lazy_tool_search", "ctx_execute"]);
    expect(result.content[0].text).toBe(formatSearchResult(["ctx_execute"], ["ctx_execute"]));
  });

  test("treats missing params as no match and leaves the active tools alone", async () => {
    const { definition, getActive } = setup();
    const result = await definition.execute("test", {});
    expect(getActive()).toEqual(["lazy_tool_search"]);
    expect(result.content[0].text).toBe(formatSearchResult([], []));
    expect(result.details).toEqual({ matches: [], added: [] });
  });

  test("ignores unknown names and activates a repeated name once", async () => {
    const { definition, getActive } = setup();
    const result = await definition.execute("test", {
      names: ["ctx_execute", "ctx_execute", "nope"],
      query: "execute code",
    });
    expect(getActive()).toEqual(["lazy_tool_search", "ctx_execute"]);
    expect(result.details).toEqual({ matches: ["ctx_execute"], added: ["ctx_execute"] });
  });

  test("a second search for an active tool adds nothing", async () => {
    const { definition, getActive } = setup();
    await definition.execute("test", { names: ["ctx_execute"] });
    const result = await definition.execute("test", { names: ["ctx_execute"] });
    expect(getActive()).toEqual(["lazy_tool_search", "ctx_execute"]);
    expect(result.details.added).toEqual([]);
    expect(result.content[0].text).toBe(formatSearchResult(["ctx_execute"], []));
  });

  test("does not direct the agent to search the filesystem for skills", () => {
    expect(TOOL_LOADING_GUIDELINES).toContain(
      "Skills are not registered tools. Never use a filesystem search to locate a skill; if a required skill is not loaded by Pi, state that it is unavailable.",
    );
  });
});

describe("session start", () => {
  test("keeps the built-in file and shell tools active next to the loader", () => {
    const names = ["read", "bash", "edit", "write", "ctx_execute", "lazy_tool_search"];
    let active = names;
    let onSessionStart;
    lazyTools({
      getActiveTools: () => active,
      getAllTools: () => names.map((name) => ({ name, description: name })),
      setActiveTools: (next) => { active = next; },
      registerTool: () => {},
      registerCommand: () => {},
      on: (event, handler) => { if (event === "session_start") onSessionStart = handler; },
    });

    const previous = process.env.PI_LAZY_TOOLS_FORCE;
    delete process.env.PI_LAZY_TOOLS_FORCE;
    try {
      onSessionStart({}, { mode: "tui", hasUI: true });
    } finally {
      if (previous !== undefined) process.env.PI_LAZY_TOOLS_FORCE = previous;
    }
    expect(active).toEqual(["lazy_tool_search", "read", "bash", "edit", "write"]);
  });
});

describe("formatSearchResult", () => {
  test("directs the agent to invoke a newly loaded tool", () => {
    expect(formatSearchResult(["ctx_execute"], ["ctx_execute"])).toBe(
      "Loaded tools: ctx_execute. Call the required tool directly now; do not search again or report it unavailable unless its actual tool result reports an error.",
    );
  });

  test("keeps the same guard when the tool is already active", () => {
    expect(formatSearchResult(["ctx_execute"], [])).toBe(
      "Matching tools already active: ctx_execute. Call the required tool directly now; do not search again or report it unavailable unless its actual tool result reports an error.",
    );
  });
});

describe("startup tool list file", () => {
  const registered = ["lazy_tool_search", "read", "bash", "memory_search", "ctx_execute"];
  const start = (content) => {
    if (content !== undefined) writeFileSync(configPath, content);
    const handlers = {};
    const warnings = [];
    let active = registered;
    lazyTools({
      registerTool: () => {},
      registerCommand: () => {},
      on: (event, handler) => { handlers[event] = handler; },
      getAllTools: () => registered.map((name) => ({ name, description: "" })),
      getActiveTools: () => active,
      setActiveTools: (names) => { active = names; },
    });
    handlers.session_start({}, { mode: "tui", hasUI: true, ui: { notify: (message) => warnings.push(message) } });
    return { active, warnings };
  };

  test("uses the built-in list without a file", () => {
    expect(start()).toEqual({ active: ["lazy_tool_search", "read", "bash"], warnings: [] });
  });

  test("replaces the list, keeps the loader and skips unknown names", () => {
    const content = JSON.stringify({ defaultTools: ["memory_search", "nope", "memory_search"] });
    expect(start(content)).toEqual({ active: ["lazy_tool_search", "memory_search"], warnings: [] });
  });

  test("warns and uses the built-in list when the file is invalid", () => {
    for (const content of ["{", "{}", '{"defaultTools":"read"}', '{"defaultTools":[1]}']) {
      const { active, warnings } = start(content);
      expect(active).toEqual(["lazy_tool_search", "read", "bash"]);
      expect(warnings).toHaveLength(1);
    }
  });
});
