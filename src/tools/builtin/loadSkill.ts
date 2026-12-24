import { z } from "zod";
import { defineTool } from "../defineTool.js";
import type { SkillManager } from "../../core/skills.js";

export function createLoadSkillTool(skills: SkillManager) {
  return defineTool({
    name: "LoadSkill",
    description: `按需加载一个 Skill 的完整 SOP 并激活其工具白名单。${skills.catalog()}`,
    inputSchema: z.object({
      name: z.string().describe("需要加载的 Skill 名称"),
      input: z.string().optional().describe("传给 Skill 正文模板 {{input}} 的用户输入"),
    }),
    readOnly: true,
    destructive: false,
    concurrencySafe: false,
    category: "system",
    executeFn: (context, input) => skills.load(input.name, input.input ?? "", context),
  });
}
