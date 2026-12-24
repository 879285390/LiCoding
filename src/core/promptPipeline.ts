import type { ChatMessage, StreamRequest, ToolDefinition } from "../providers/types.js";
import { buildEnvironmentContext, buildModeInstructions, type AgentMode } from "./prompt.js";

/** 预留的动态 message 上下文。当前留空即可，后续分别接入来源与拼装规则。 */
export interface PromptMessageContext {
  skillCatalog?: string;
  activeSkills?: string;
  projectInstructions?: string;
  automaticMemory?: string;
  systemReminder?: string;
}

export interface PromptPipelineInput {
  /** 静态 System Prompt，由 buildSystemPrompt 生成 */
  systemPrompt: string;
  cwd: string;
  mode: AgentMode;
  planApproved?: boolean;
  devMode?: boolean;
  /** project instructions、memory、system reminder 放在 messages 槽位 */
  messageContext?: PromptMessageContext;
  /** 已有对话历史和本轮用户消息，位于 messages 槽位 */
  conversationMessages: ChatMessage[];
  /** 工具注册表生成的工具描述，位于 API tools 槽位 */
  toolDescriptions: ToolDefinition[];
}

export type PromptPipelineOutput = Pick<StreamRequest, "system" | "messages" | "tools">;

/**
 * Prompt 管线当前只负责确定上下文分段和 API 位置：
 * - System：静态 System Prompt、环境上下文、模式特定指令
 * - Messages：项目指令、自动记忆、System Reminder、对话历史
 * - Tools：工具描述和参数 Schema
 * 动态来源尚未接入时，相应 message 段留空，不改变现有请求行为。
 */
export function buildPromptPipeline(input: PromptPipelineInput): PromptPipelineOutput {
  const contextMessage = buildMessageContext(input.messageContext);
  const messages = [...input.conversationMessages];
  if (contextMessage) {
    const currentUserIndex = messages.map((message) => message.role).lastIndexOf("user");
    if (currentUserIndex >= 0) {
      const currentUser = messages[currentUserIndex]!;
      if (currentUser.role === "user") {
        messages[currentUserIndex] = { ...currentUser, content: `${contextMessage}\n\n${currentUser.content}` };
      } else {
        messages.unshift({ role: "user", content: contextMessage });
      }
    } else {
      messages.unshift({ role: "user", content: contextMessage });
    }
  }
  return {
    system: [
      input.systemPrompt,
      input.messageContext?.activeSkills?.trim()
        ? `# 已激活 Skill 指令（每轮执行必须遵循）\n${input.messageContext.activeSkills.trim()}`
        : "",
      buildEnvironmentContext(input.cwd),
      ...buildModeInstructions(input.mode, { planApproved: input.planApproved, devMode: input.devMode }),
    ]
      .filter(Boolean)
      .join("\n\n"),
    messages,
    tools: input.toolDescriptions,
  };
}

function buildMessageContext(context: PromptMessageContext = {}): string {
  const blocks = [
    ["可用 Skill", context.skillCatalog],
    ["项目指令文件", context.projectInstructions],
    ["自动记忆", context.automaticMemory],
    ["System Reminder", context.systemReminder],
  ] as const;
  const populated = blocks.filter(([, content]) => content?.trim());
  if (!populated.length) return "";

  return [
    "<licoding-context>",
    ...populated.flatMap(([title, content]) => [`## ${title}`, content!.trim()]),
    "</licoding-context>",
  ].join("\n\n");
}
