/**
 * Provider 无关的中立类型。
 * core/ 和 ui/ 只依赖这里的类型，不直接接触任何厂商 SDK。
 */

export interface UserMessage {
  role: "user";
  content: string;
}

export interface AssistantMessage {
  role: "assistant";
  /** 给 UI 展示用的纯文本 */
  content: string;
  /** 本次回复中的工具调用 */
  toolCalls?: ToolCall[];
  /**
   * 生成这条消息的 Provider 原生内容（例如 Anthropic 的 content blocks，含 thinking block）。
   * 同一个 Provider 回放历史时优先使用它，保证不丢失推理上下文。
   */
  raw?: { provider: ProviderName; data: unknown };
}

/** 模型发起的一次工具调用 */
export interface ToolCall {
  id: string;
  name: string;
  /** 解析后的参数；inputError 存在时为原始字符串 */
  input: unknown;
  /** 参数 JSON 解析失败的原因（模型输出不完整等） */
  inputError?: string;
}

/** 工具结果。内部统一为 tool 角色；发给 Anthropic 时转成 user 消息里的 tool_result（spec 005 R15） */
export interface ToolResultMessage {
  role: "tool";
  toolCallId: string;
  name: string;
  content: string;
  isError: boolean;
}

export type ChatMessage = UserMessage | AssistantMessage | ToolResultMessage;

/** 发给 API 的工具定义（中立格式，由各 Provider 转成自家格式） */
export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema */
  inputSchema: Record<string, unknown>;
}

/** 流式事件：适配器把各家 SDK 的事件统一翻译成这几种 */
export type StreamEvent =
  | { type: "reasoning"; text: string }
  /** 模型开始输出某个工具调用：此时已知工具名，参数还在生成 */
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "text"; text: string }
  | {
      type: "done";
      message: AssistantMessage;
      /** 统一后的停止原因（由各适配器映射） */
      finishReason: FinishReason;
      /** 厂商原始停止原因，便于排查 */
      stopReason: string;
      usage?: TokenUsage;
      /** 厂商返回的消息 ID（Anthropic 的 msg_01…、OpenAI 兼容的 chunk id） */
      providerMessageId?: string;
    }
  | { type: "error"; error: Error };

/**
 * 统一停止原因。各家取值不同：
 *   Anthropic: end_turn / max_tokens / refusal …
 *   OpenAI 兼容: stop / length / content_filter …
 */
export type FinishReason = "stop" | "length" | "refusal" | "tool_use" | "other";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** 命中 prompt 缓存的输入 token 数 */
  cacheReadTokens?: number;
  /** 思考（推理）消耗的输出 token 数，已包含在 outputTokens 中 */
  reasoningTokens?: number;
}

export interface StreamRequest {
  system: string;
  /** Skill 独立执行可指定覆盖模型 */
  model?: string;
  messages: ChatMessage[];
  /** 本次请求可用的工具（每次请求前从注册表遍历得到） */
  tools?: ToolDefinition[];
  signal?: AbortSignal;
  debug?: ProviderDebugHooks;
}

export interface ProviderDebugHooks {
  onRequest(body: unknown): void;
  onResponseChunk(chunk: unknown): void;
}

export const PROVIDER_NAMES = ["anthropic", "openai", "deepseek"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export interface LLMProvider {
  readonly name: ProviderName;
  readonly model: string;
  stream(req: StreamRequest): AsyncIterable<StreamEvent>;
}
