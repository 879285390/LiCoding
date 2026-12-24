import { OpenAICompatProvider } from "./openai-compat.js";

/**
 * 标准 OpenAI 兼容服务（OpenAI 官方、通义千问、Kimi、Ollama 等）。
 * 全部使用基类的默认钩子。
 */
export class OpenAIProvider extends OpenAICompatProvider {
  readonly name = "openai" as const;
}
