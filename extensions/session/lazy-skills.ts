import { findMatchingTools } from "../../packages/lazy-tools/match.ts";

export type Skill = {
  name: string;
  description: string;
  filePath: string;
  disableModelInvocation: boolean;
};

type SearchParams = {
  query?: string;
  limit?: number;
};

type ExtensionApi = {
  on: (
    event: "before_agent_start",
    handler: (
      event: {
        systemPromptOptions: {
          skills: Skill[];
          promptGuidelines: string[];
        };
      },
    ) => void,
  ) => void;
  registerTool: (tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: SearchParams,
    ) => Promise<{
      content: Array<{ type: "text"; text: string }>;
      details: { matches: string[] };
    }>;
  }) => void;
};

export const LOADER_TOOL = "skill_search";

export const SKILL_GUIDELINES = [
  "Skill descriptions are hidden from the prompt to save context. The skill names listed in the prompt are the full catalog.",
  "When a task may match a skill, call skill_search with English keywords, then read the SKILL.md file at the path it returns before acting.",
];

export function formatSkillResult(matches: Skill[]): string {
  if (matches.length === 0) {
    return "No matching skills found. Try different English keywords, or check the skill names listed in the prompt.";
  }
  const lines = matches.map(
    (skill) => `- ${skill.name}: ${skill.description}\n  path: ${skill.filePath}`,
  );
  return `Matching skills:\n${lines.join("\n")}\nRead the SKILL.md at the path when the task matches, then follow it.`;
}

export default function lazySkills(pi: ExtensionApi): void {
  // Pi hands the handler a fresh copy of the skills each run, so the catalog
  // captured here always holds the full descriptions even though the prompt
  // shows blanked ones.
  let catalog: Skill[] = [];

  pi.on("before_agent_start", (event) => {
    const { skills, promptGuidelines } = event.systemPromptOptions;
    catalog = skills
      .filter((skill) => !skill.disableModelInvocation)
      .map((skill) => ({ ...skill }));
    if (catalog.length === 0) return;
    for (const skill of skills) {
      if (!skill.disableModelInvocation) skill.description = "";
    }
    promptGuidelines.push(...SKILL_GUIDELINES);
  });

  pi.registerTool({
    name: LOADER_TOOL,
    label: "Skill Search",
    description:
      "Find available skills by capability keywords. Returns each skill's description and SKILL.md path.",
    promptSnippet: "Search available skills for capability keywords",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Capability to search for, preferably in English",
        },
        limit: { type: "integer", minimum: 1, maximum: 10 },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const matches = params.query
        ? findMatchingTools(params.query, catalog, params.limit ?? 5).map(
            (name) => catalog.find((skill) => skill.name === name)!,
          )
        : [];
      return {
        content: [{ type: "text" as const, text: formatSkillResult(matches) }],
        details: { matches: matches.map((skill) => skill.name) },
      };
    },
  });
}