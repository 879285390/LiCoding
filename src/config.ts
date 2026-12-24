import { ConfigError, EFFORTS, type ConfigFile, type Effort } from "./config/file.js";
import { PROVIDER_NAMES, type ProviderName } from "./providers/types.js";

export { ConfigError, type Effort };

export interface Config {
  provider: ProviderName;
  model: string;
  /** Anthropic / DeepSeek：思考深度 */
  effort: Effort;
  /** DeepSeek：是否开启思考模式 */
  thinking: boolean;
  /** 是否渲染 Markdown（spec 007） */
  markdown: boolean;
  /** 为空时 anthropic 交给 SDK 自己找凭据 */
  apiKey?: string;
  baseURL?: string;
  cwd: string;
  configPath: string;
  mcpServers?: Record<string, unknown>;
  team?: { enabled: boolean; coordinatorCapability: boolean; coordinator: boolean };
}

const DEFAULT_MODELS: Partial<Record<ProviderName, string>> = {
  anthropic: "claude-opus-5-5",
  deepseek: "deepseek-v4-pro",
};

const DEFAULT_BASE_URLS: Partial<Record<ProviderName, string>> = {
  deepseek: "https://api.deepseek.com",
};

const KEY_ENV: Record<ProviderName, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
};

/** 空字符串视为未设置 */
const pick = (...vals: (string | undefined)[]) => vals.find((v) => v !== undefined && v !== "");

/**
 * 三层合并：内置默认值 ← 配置文件 ← 环境变量（后者优先）。
 */
export function resolveConfig(
  file: ConfigFile,
  configPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Config {
  const provider = (pick(env.LICODING_PROVIDER, file.provider) ?? "anthropic") as ProviderName;
  if (!PROVIDER_NAMES.includes(provider)) {
    throw new ConfigError(`未知的 provider: ${provider}（可选 ${PROVIDER_NAMES.join(" | ")}）`);
  }

  const model = pick(env.LICODING_MODEL, file.model, DEFAULT_MODELS[provider]);
  if (!model) {
    throw new ConfigError(
      `使用 ${provider} 时必须指定模型：请在 ${configPath} 中填写 model（或设置环境变量 LICODING_MODEL）`,
    );
  }

  const effort = (pick(env.LICODING_EFFORT, file.effort) ?? "high") as Effort;
  if (!EFFORTS.includes(effort)) {
    throw new ConfigError(`无效的 effort: ${effort}（可选 ${EFFORTS.join(" | ")}）`);
  }

  let thinking = file.thinking ?? true;
  if (env.LICODING_THINKING) {
    if (env.LICODING_THINKING !== "on" && env.LICODING_THINKING !== "off") {
      throw new ConfigError(`LICODING_THINKING 只能是 on 或 off，当前值：${env.LICODING_THINKING}`);
    }
    thinking = env.LICODING_THINKING === "on";
  }

  let markdown = file.markdown ?? true;
  if (env.LICODING_MARKDOWN) {
    if (env.LICODING_MARKDOWN !== "on" && env.LICODING_MARKDOWN !== "off") {
      throw new ConfigError(`LICODING_MARKDOWN 只能是 on 或 off，当前值：${env.LICODING_MARKDOWN}`);
    }
    markdown = env.LICODING_MARKDOWN === "on";
  }

  const settings = file.providers?.[provider] ?? {};
  const apiKey = pick(env[KEY_ENV[provider]], settings.apiKey);
  if (!apiKey && provider !== "anthropic") {
    throw new ConfigError(
      `缺少 API Key：请在 ${configPath} 的 providers.${provider}.apiKey 中填写（或设置环境变量 ${KEY_ENV[provider]}）`,
    );
  }

  return {
    provider,
    model,
    effort,
    thinking,
    markdown,
    apiKey,
    baseURL: pick(env.LICODING_BASE_URL, settings.baseURL, DEFAULT_BASE_URLS[provider]),
    cwd: process.cwd(),
    configPath,
    mcpServers: file.mcpServers,
    team: {
      enabled: file.team?.enabled ?? false,
      coordinatorCapability: file.team?.coordinator?.enabled ?? false,
      coordinator: file.team?.coordinator?.enabled === true && env.LICODING_COORDINATOR === "1",
    },
  };
}
