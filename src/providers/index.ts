import type { Config } from "../config.js";
import { AnthropicProvider } from "./anthropic.js";
import { DeepSeekProvider } from "./deepseek.js";
import { OpenAIProvider } from "./openai.js";
import type { LLMProvider } from "./types.js";

export function createProvider(config: Config): LLMProvider {
  const { apiKey, baseURL } = config;
  switch (config.provider) {
    case "anthropic":
      return new AnthropicProvider(config.model, config.effort, { apiKey, baseURL });
    case "openai":
      return new OpenAIProvider(config.model, { apiKey, baseURL });
    case "deepseek":
      return new DeepSeekProvider(config.model, {
        apiKey,
        baseURL,
        thinking: config.thinking,
        effort: config.effort,
      });
  }
}

export type * from "./types.js";
