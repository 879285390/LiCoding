import type OpenAI from "openai";
import type { Effort } from "../config.js";
import { OpenAICompatProvider, type OpenAICompatOptions } from "./openai-compat.js";
import type { AssistantMessage, ChatMessage, TokenUsage } from "./types.js";

export interface DeepSeekOptions extends OpenAICompatOptions {
  thinking: boolean;
  effort: Effort;
}

/** DeepSeek 只支持 low / high / max 三档 */
const EFFORT_MAP: Record<Effort, "low" | "high" | "max"> = {
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "max",
  max: "max",
};

/** DeepSeek 在 OpenAI 协议之上的扩展字段 */
interface DeepSeekDelta {
  reasoning_content?: string | null;
}
interface DeepSeekUsage {
  prompt_cache_hit_tokens?: number;
}

/** 存在 AssistantMessage.raw.data 中的结构 */
export interface DeepSeekRaw {
  reasoning_content: string;
  content: string;
}

export class DeepSeekProvider extends OpenAICompatProvider {
  readonly name = "deepseek" as const;
  private thinking: boolean;
  private effort: Effort;

  constructor(model: string, opts: DeepSeekOptions) {
    super(model, opts);
    this.thinking = opts.thinking;
    this.effort = opts.effort;
  }

  protected override extraParams(): Record<string, unknown> {
    if (!this.thinking) return { thinking: { type: "disabled" } };
    return { thinking: { type: "enabled" }, reasoning_effort: EFFORT_MAP[this.effort] };
  }

  protected override toWireMessage(m: ChatMessage): OpenAI.Chat.ChatCompletionMessageParam {
    const wire = super.toWireMessage(m);
    if (m.role !== "assistant") return wire;
    // DeepSeek 要求：请求带 tools 时，历史中每条 assistant 消息都必须回传 reasoning_content，否则返回 400。
    // 不带 tools 时 DeepSeek 会忽略这个字段，所以始终回传（spec 005 R18，补上 spec 001 的 TODO）
    const raw = m.raw?.provider === "deepseek" ? (m.raw.data as DeepSeekRaw) : undefined;
    const withReasoning = { ...wire, reasoning_content: raw?.reasoning_content ?? "" };
    return withReasoning as OpenAI.Chat.ChatCompletionMessageParam;
  }

  protected override readReasoning(delta: object): string | undefined {
    return (delta as DeepSeekDelta).reasoning_content ?? undefined;
  }

  protected override readUsage(u: OpenAI.CompletionUsage): TokenUsage {
    return {
      ...super.readUsage(u),
      cacheReadTokens: (u as DeepSeekUsage).prompt_cache_hit_tokens,
    };
  }

  protected override buildRaw(reasoning: string, content: string): AssistantMessage["raw"] {
    const data: DeepSeekRaw = { reasoning_content: reasoning, content };
    return { provider: "deepseek", data };
  }
}
