import test from "node:test";
import assert from "node:assert/strict";
import lazySkills, {
  LOADER_TOOL,
  SKILL_GUIDELINES,
  formatSkillResult,
  type Skill,
} from "../../extensions/session/lazy-skills.ts";

type Handler = (event: {
  systemPromptOptions: { skills: Skill[]; promptGuidelines: string[] };
}) => void;

type RegisteredTool = {
  name: string;
  execute: (
    id: string,
    params: { query?: string; limit?: number },
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    details: { matches: string[] };
  }>;
};

function makeSkills(): Skill[] {
  return [
    {
      name: "supabase",
      description:
        "Use when the user asks about Supabase products, auth issues, schema changes, or Edge Functions.",
      filePath: "/home/u/.agents/skills/supabase/SKILL.md",
      disableModelInvocation: false,
    },
    {
      name: "daily-report",
      description:
        "Use when the user asks to write or answer their daily report or standup.",
      filePath: "/home/u/.agents/skills/daily-report/SKILL.md",
      disableModelInvocation: false,
    },
    {
      name: "hidden-skill",
      description: "Never auto-invoked.",
      filePath: "/home/u/.agents/skills/hidden-skill/SKILL.md",
      disableModelInvocation: true,
    },
  ];
}

function load() {
  let handler: Handler | undefined;
  let tool: RegisteredTool | undefined;
  lazySkills({
    on: (_event: "before_agent_start", h: Handler) => {
      handler = h;
    },
    registerTool: (t: RegisteredTool) => {
      tool = t;
    },
  } as any);
  assert.ok(handler, "before_agent_start handler registered");
  assert.ok(tool, "tool registered");
  assert.equal(tool.name, LOADER_TOOL);
  return { handler, tool };
}

test("blanks visible skill descriptions and keeps hidden ones", () => {
  const { handler } = load();
  const skills = makeSkills();
  const promptGuidelines: string[] = [];
  handler({ systemPromptOptions: { skills, promptGuidelines } });

  assert.equal(skills[0].description, "");
  assert.equal(skills[1].description, "");
  assert.equal(skills[2].description, "Never auto-invoked.");
  assert.deepEqual(promptGuidelines, SKILL_GUIDELINES);
});

test("catalog keeps full descriptions after blanking the prompt copy", async () => {
  const { handler, tool } = load();
  handler({
    systemPromptOptions: { skills: makeSkills(), promptGuidelines: [] },
  });
  const result = await tool.execute("1", { query: "supabase auth jwt" });
  const text = result.content[0].text;
  assert.match(text, /supabase: Use when the user asks about Supabase/);
  assert.match(text, /path: \/home\/u\/\.agents\/skills\/supabase\/SKILL\.md/);
  assert.deepEqual(result.details.matches, ["supabase"]);
});

test("matches by skill name and ranks exact name first", async () => {
  const { handler, tool } = load();
  handler({
    systemPromptOptions: { skills: makeSkills(), promptGuidelines: [] },
  });
  const result = await tool.execute("2", { query: "daily-report" });
  assert.deepEqual(result.details.matches, ["daily-report"]);
  assert.match(result.content[0].text, /daily-report: Use when the user asks/);
});

test("no match returns a friendly message", async () => {
  const { handler, tool } = load();
  handler({
    systemPromptOptions: { skills: makeSkills(), promptGuidelines: [] },
  });
  const result = await tool.execute("3", { query: "quantum cryptography" });
  assert.deepEqual(result.details.matches, []);
  assert.match(result.content[0].text, /No matching skills found/);
});

test("missing, empty, and whitespace-only queries all return no matches", async () => {
  const { handler, tool } = load();
  handler({
    systemPromptOptions: { skills: makeSkills(), promptGuidelines: [] },
  });
  for (const params of [{}, { query: "" }, { query: "   " }]) {
    const result = await tool.execute("4", params);
    assert.deepEqual(result.details.matches, []);
    assert.match(result.content[0].text, /No matching skills found/);
  }
});

test("limit caps the number of matches", async () => {
  const { handler, tool } = load();
  const many: Skill[] = Array.from({ length: 12 }, (_, i) => ({
    name: `skill-${i}`,
    description: "general purpose helper for testing",
    filePath: `/s/${i}/SKILL.md`,
    disableModelInvocation: false,
  }));
  handler({ systemPromptOptions: { skills: many, promptGuidelines: [] } });
  const result = await tool.execute("5", { query: "testing helper", limit: 3 });
  assert.equal(result.details.matches.length, 3);
});

test("second run re-captures fresh descriptions because Pi copies skills per run", async () => {
  const { handler, tool } = load();
  handler({
    systemPromptOptions: { skills: makeSkills(), promptGuidelines: [] },
  });
  const skills = makeSkills();
  handler({ systemPromptOptions: { skills, promptGuidelines: [] } });
  assert.equal(skills[0].description, "");
  const result = await tool.execute("6", { query: "supabase" });
  assert.match(result.content[0].text, /Supabase products/);
});

test("no skills loaded leaves the prompt untouched", () => {
  const { handler } = load();
  const skills: Skill[] = [];
  const promptGuidelines: string[] = ["existing rule"];
  handler({ systemPromptOptions: { skills, promptGuidelines } });
  assert.deepEqual(promptGuidelines, ["existing rule"]);
});

test("formatSkillResult lists name, description and path", () => {
  const text = formatSkillResult([makeSkills()[0]]);
  assert.match(text, /- supabase: Use when/);
  assert.match(text, /path: \/home\/u\/\.agents\/skills\/supabase\/SKILL\.md/);
  assert.match(text, /Read the SKILL\.md at the path/);
});