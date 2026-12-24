import { z } from "zod";
import { defineTool } from "../defineTool.js";
import type { ToolContext, ToolResult } from "../types.js";
import { SubAgentManager, type SubAgentRequest, type SubAgentTask } from "../../core/subagents.js";

export type SubAgentRunner = (request: SubAgentRequest, task: SubAgentTask, context: ToolContext) => Promise<{
  result: string;
  usage: { inputTokens: number; outputTokens: number; apiCalls: number };
}>;

export function createAgentTool(manager: SubAgentManager, runner: SubAgentRunner) {
  return defineTool({
    name: "Agent",
    description: `把独立任务委派给子 Agent。定义式 Agent 使用预设角色；Fork Agent 继承当前对话历史并始终在后台运行。可选择前台、后台或超时后自动转后台。可用角色：${manager.listRoles().map((role) => `${role.name}（${role.description}）`).join("、") || "无预定义角色"}。`,
    inputSchema: z.object({
      type: z.enum(["defined", "fork"]).describe("defined 使用角色定义；fork 继承当前对话历史"),
      role: z.string().optional().describe("定义式角色名；Fork 可选角色名以附加职责"),
      prompt: z.string().min(1).describe("子任务和完成标准"),
      execution: z.enum(["foreground", "background", "auto"]).default("auto").describe("前台等待、立即后台、或等待超时后自动转后台"),
      background_after_seconds: z.number().int().min(1).max(600).default(30).describe("auto 模式切换到后台前等待秒数"),
      worktree_name: z.string().max(80).optional().describe("角色启用 worktree 隔离时使用的安全名称；同名目录可快速恢复"),
    }),
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    category: "agent",
    executeFn: async (context, input): Promise<ToolResult> => {
      if (input.type === "defined" && !input.role) return { content: "defined 类型必须提供 role。", isError: true };
      if (input.role && !manager.getRole(input.role)) return { content: `未找到子 Agent 角色：${input.role}。可用角色：${manager.listRoles().map((role) => role.name).join("、") || "无"}`, isError: true };
      return manager.start({
        ...(context.conversationId ? { conversationId: context.conversationId } : {}),
        type: input.type,
        ...(input.role ? { role: input.role } : {}),
        prompt: input.prompt,
        execution: input.execution,
        backgroundAfterSeconds: input.background_after_seconds,
        ...(input.worktree_name ? { worktreeName: input.worktree_name } : {}),
      }, (request, task) => runner(request, task, context));
    },
  });
}
