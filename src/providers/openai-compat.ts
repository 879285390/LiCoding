import OpenAI from "openai";
import type {
  AssistantMessage,
  ChatMessage,
  FinishReason,
  LLMProvider,
  ProviderName,
  StreamEvent,
  StreamRequest,
  TokenUsage,
  ToolCall,
} from "./types.js";

export interface OpenAICompatOptions {
  apiKey?: string;
  baseURL?: string;
}

type Delta = OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta;

/** 拼好的参数字符串解析成对象；失败时保留原文并记下原因，由 Agent 回传错误让模型重试（spec 005 R11） */
function parseToolCall(c: { id: string; name: string; args: string }): ToolCall {
  if (!c.args.trim()) return { id: c.id, name: c.name, input: {} };
  try {
    return { id: c.id, name: c.name, input: JSON.parse(c.args) };
  } catch (e) {
    return { id: c.id, name: c.name, input: c.args, inputError: `参数不是合法的 JSON：${(e as Error).message}` };
  }
}

function toFinishReason(finishReason: string): FinishReason {
  switch (finishReason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "content_filter":
      return "refusal";
    case "tool_calls":
      return "tool_use";
    default:
      return "other";
  }
}

/**
 * OpenAI Chat Completions 协议的公共实现（SSE 流式）。
 * 各家兼容服务的差异通过覆盖 protected 钩子实现，流式主循环只有这一份。
 */
export abstract class OpenAICompatProvider implements LLMProvider {
  abstract readonly name: ProviderName;
  protected client: OpenAI;

  constructor(
    readonly model: string,
    opts: OpenAICompatOptions,
  ) {
    this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  // ───────────── 钩子（子类按需覆盖） ─────────────

  /** 额外的请求参数（厂商扩展字段） */
  protected extraParams(): Record<string, unknown> {
    return {};
  }

  /** 中立消息 → 线上消息格式（spec 005 R15 / R17：工具结果用 tool 角色，assistant 回传 tool_calls） */
  protected toWireMessage(m: ChatMessage): OpenAI.Chat.ChatCompletionMessageParam {
    switch (m.role) {
      case "user":
        return { role: "user", content: m.content };
      case "tool":
        return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
      case "assistant":
        return {
          role: "assistant",
          // 只有工具调用、没有正文时，content 传 null（部分兼容服务不接受空字符串）
          content: m.content || (m.toolCalls?.length ? null : ""),
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((c) => ({
                  id: c.id,
                  type: "function" as const,
                  function: { name: c.name, arguments: c.inputError ? String(c.input) : JSON.stringify(c.input) },
                })),
              }
            : {}),
        };
    }
  }

  /** 从 delta 中读取思维链增量 */
  protected readReasoning(_delta: Delta): string | undefined {
    return undefined;
  }

  protected readUsage(u: OpenAI.CompletionUsage): TokenUsage {
    return {
      inputTokens: u.prompt_tokens,
      outputTokens: u.completion_tokens,
      cacheReadTokens: u.prompt_tokens_details?.cached_tokens,
      reasoningTokens: u.completion_tokens_details?.reasoning_tokens,
    };
  }

  /** 需要原样保留的厂商原生数据 */
  protected buildRaw(_reasoning: string, _content: string): AssistantMessage["raw"] {
    return undefined;
  }

  // ───────────── 公共流式主循环 ─────────────

  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    try {
      const params = {
        ...this.extraParams(),
        // 以下字段放在展开之后：子类的 extraParams 无法覆盖它们，确保永远是 SSE 流式
        model: req.model ?? this.model,
        messages: [
          // 第三方兼容服务普遍只认 "system"，因此不用 OpenAI 新的 "developer" 角色
          { role: "system", content: req.system } as const,
          ...req.messages.map((m) => this.toWireMessage(m)),
        ],
        // 每次请求都带上注册表里的全部工具（spec 005 R3）
        ...(req.tools?.length
          ? {
              tools: req.tools.map((d) => ({
                type: "function" as const,
                function: { name: d.name, description: d.description, parameters: d.inputSchema },
              })),
            }
          : {}),
        stream: true,
        stream_options: { include_usage: true },
      } as OpenAI.Chat.ChatCompletionCreateParamsStreaming;

      req.debug?.onRequest(JSON.parse(JSON.stringify(params)));
      const stream = await this.client.chat.completions.create(params, { signal: req.signal });

      let reasoning = "";
      let text = "";
      let stopReason = "unknown";
      let usage: TokenUsage | undefined;
      let providerMessageId: string | undefined;
      // tool_calls 按 index 分片到达：第一片带 id 和 name，后续片只带 arguments 的一段
      const calls: { id: string; name: string; args: string }[] = [];

      for await (const chunk of stream) {
        req.debug?.onResponseChunk(chunk);
        providerMessageId ??= chunk.id;
        const choice = chunk.choices[0];
        if (choice) {
          const r = this.readReasoning(choice.delta);
          if (r) {
            reasoning += r;
            yield { type: "reasoning", text: r };
          }
          const delta = choice.delta.content;
          if (delta) {
            text += delta;
            yield { type: "text", text: delta };
          }
          for (const tc of choice.delta.tool_calls ?? []) {
            const slot = (calls[tc.index] ??= { id: "", name: "", args: "" });
            const isNew = !slot.id && !!tc.id;
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name) slot.name += tc.function.name;
            if (tc.function?.arguments) slot.args += tc.function.arguments;
            if (isNew) yield { type: "tool_call_start", id: slot.id, name: slot.name };
          }
          if (choice.finish_reason) stopReason = choice.finish_reason;
        }
        // include_usage 时，usage 出现在最后一个 choices 为空的 chunk 上
        if (chunk.usage) usage = this.readUsage(chunk.usage);
      }

      // OpenAI SDK 在流被中断时不会抛异常，而是静默结束迭代（见 openai/core/streaming.js）。
      // 不检查的话，半截回复会被当成 done 写进对话历史。
      if (req.signal?.aborted) throw new Error("Request aborted by user");

      const toolCalls = calls.filter(Boolean).map(parseToolCall);
      const message: AssistantMessage = {
        ...(toolCalls.length ? { toolCalls } : {}),
        role: "assistant",
        content: text,
        raw: this.buildRaw(reasoning, text),
      };
      yield {
        type: "done",
        message,
        finishReason: toFinishReason(stopReason),
        stopReason,
        usage,
        providerMessageId,
      };
    } catch (err) {
      yield { type: "error", error: err instanceof Error ? err : new Error(String(err)) };
    }
  }
}
