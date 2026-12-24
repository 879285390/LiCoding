import Anthropic from "@anthropic-ai/sdk";
import type { Effort } from "../config.js";
import { extractToolCalls, toAnthropicMessages, toAnthropicTools } from "./anthropicWire.js";
import type {
  AssistantMessage,
  FinishReason,
  LLMProvider,
  StreamEvent,
  StreamRequest,
} from "./types.js";

export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic" as const;
  private client: Anthropic;

  constructor(
    readonly model: string,
    private effort: Effort,
    opts: { apiKey?: string; baseURL?: string } = {},
  ) {
    // apiKey 为 undefined 时，SDK 会依次读取 ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / `ant auth login` 的凭据
    this.client = new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    try {
      const body = {
        model: req.model ?? this.model,
        max_tokens: 64000,
        system: req.system,
        messages: toAnthropicMessages(req.messages),
        ...(req.tools?.length ? { tools: toAnthropicTools(req.tools) } : {}),
        output_config: { effort: this.effort },
        cache_control: { type: "ephemeral" as const },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default" as const,
      };
      req.debug?.onRequest(JSON.parse(JSON.stringify(body)));
      const stream = this.client.beta.messages.stream(body, { signal: req.signal });

      for await (const event of stream) {
        req.debug?.onResponseChunk(event);
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield { type: "text", text: event.delta.text };
        } else if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
          // 工具名先到，参数随后以 input_json_delta 流式到达
          yield { type: "tool_call_start", id: event.content_block.id, name: event.content_block.name };
        }
      }

      const final = await stream.finalMessage();
      let text = final.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("");

      if (final.stop_reason === "refusal") {
        text += `\n[模型拒绝回答: ${final.stop_details?.category ?? "unknown"}]`;
      }

      const toolCalls = extractToolCalls(final.content);
      const message: AssistantMessage = {
        role: "assistant",
        content: text,
        ...(toolCalls.length ? { toolCalls } : {}),
        // 保存完整 content（含 thinking / fallback block），下一轮原样回传
        raw: { provider: "anthropic", data: final.content },
      };

      yield {
        type: "done",
        message,
        finishReason: toFinishReason(final.stop_reason),
        stopReason: final.stop_reason ?? "unknown",
        providerMessageId: final.id,
        usage: {
          inputTokens: final.usage.input_tokens,
          outputTokens: final.usage.output_tokens,
          cacheReadTokens: final.usage.cache_read_input_tokens ?? undefined,
        },
      };
    } catch (err) {
      yield { type: "error", error: err instanceof Error ? err : new Error(String(err)) };
    }
  }
}

function toFinishReason(stopReason: string | null): FinishReason {
  switch (stopReason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "refusal":
      return "refusal";
    case "tool_use":
      return "tool_use";
    default:
      return "other";
  }
}

