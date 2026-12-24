/**
 * 中立格式 ↔ Anthropic Messages API 格式的转换（纯函数，便于单元检查）。spec 005 R15 / R16。
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { ChatMessage, ToolCall, ToolDefinition } from "./types.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlockParam = Anthropic.Beta.BetaContentBlockParam;

/** 工具定义：{name, description, input_schema, eager_input_streaming} */
export function toAnthropicTools(defs: ToolDefinition[]): Anthropic.Beta.BetaToolUnion[] {
  return defs.map((d) => ({
    name: d.name,
    description: d.description,
    input_schema: d.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
    // 流式请求：让大段参数（文件内容、命令）边生成边传输，而不是生成完才一次性到达
    eager_input_streaming: true,
  }));
}

/**
 * 消息转换：
 * - assistant：有 Anthropic 原生 raw 时原样回放（包括 thinking、tool_use 块）；否则由 content + toolCalls 重建
 * - tool：**相邻的多条工具结果合并成一条 user 消息**，里面是多个 tool_result 块（Anthropic 要求同一次回复的全部结果放在一条消息里）
 */
export function toAnthropicMessages(messages: ChatMessage[]): MessageParam[] {
  const out: MessageParam[] = [];
  let pendingResults: ContentBlockParam[] = [];
  const flushResults = () => {
    if (pendingResults.length) out.push({ role: "user", content: pendingResults });
    pendingResults = [];
  };

  for (const m of messages) {
    if (m.role === "tool") {
      pendingResults.push({
        type: "tool_result",
        tool_use_id: m.toolCallId,
        content: m.content,
        ...(m.isError ? { is_error: true } : {}),
      });
      continue;
    }
    flushResults();
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.raw?.provider === "anthropic") {
      out.push({ role: "assistant", content: m.raw.data as ContentBlockParam[] });
    } else {
      const blocks: ContentBlockParam[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const c of m.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: c.id, name: c.name, input: (c.inputError ? {} : c.input) as Record<string, unknown> });
      }
      out.push({ role: "assistant", content: blocks.length ? blocks : m.content });
    }
  }
  flushResults();
  return out;
}

/** 从最终消息里取出工具调用 */
export function extractToolCalls(content: Anthropic.Beta.BetaContentBlock[]): ToolCall[] {
  return content
    .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use")
    .map((b) => ({ id: b.id, name: b.name, input: b.input }));
}
