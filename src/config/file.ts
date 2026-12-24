import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROVIDER_NAMES, type ProviderName } from "../providers/types.js";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface ProviderSettings {
  apiKey?: string;
  baseURL?: string;
}

/** 配置文件结构（所有字段可选，缺省走默认值） */
export interface ConfigFile {
  provider?: ProviderName;
  model?: string;
  thinking?: boolean;
  effort?: Effort;
  /** 是否渲染 Markdown（spec 007），默认 true */
  markdown?: boolean;
  providers?: Partial<Record<ProviderName, ProviderSettings>>;
  /** MCP Server 配置；单个 Server 的结构在连接阶段独立校验 */
  mcpServers?: Record<string, unknown>;
  team?: { enabled?: boolean; coordinator?: { enabled?: boolean } };
}

export const TEMPLATE: ConfigFile = {
  provider: "deepseek",
  model: "",
  thinking: true,
  effort: "high",
  providers: {
    deepseek: { apiKey: "", baseURL: "https://api.deepseek.com" },
    anthropic: { apiKey: "" },
    openai: { apiKey: "", baseURL: "" },
  },
};

export class ConfigError extends Error {}

export function getConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.LICODING_CONFIG || path.join(os.homedir(), ".licoding", "config.json");
}

export type LoadResult =
  | { status: "created"; path: string }
  | { status: "loaded"; path: string; data: ConfigFile };

/**
 * 读取配置文件；不存在时生成模板（目录 700、文件 600），已存在的文件绝不覆盖。
 */
export function loadConfigFile(file: string = getConfigPath()): LoadResult {
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // flag "wx"：文件已存在则失败，从根本上杜绝覆盖（防止并发启动时的竞态）
    fs.writeFileSync(file, JSON.stringify(TEMPLATE, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    return { status: "created", path: file };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError(`配置文件 ${file} JSON 解析失败：${(err as Error).message}`);
  }
  return { status: "loaded", path: file, data: validate(parsed, file) };
}

export function loadOptionalConfigFile(file: string): ConfigFile | undefined {
  if (!fs.existsSync(file)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigError(`配置文件 ${file} JSON 解析失败：${(err as Error).message}`);
  }
  return validate(parsed, file);
}

function validate(raw: unknown, file: string): ConfigFile {
  const fail = (field: string, msg: string): never => {
    throw new ConfigError(`配置文件 ${file} 中的 ${field} ${msg}`);
  };
  if (!isObject(raw)) return fail("根节点", "必须是 JSON 对象");

  const out: ConfigFile = {};

  if (raw.provider !== undefined && raw.provider !== "") {
    if (!PROVIDER_NAMES.includes(raw.provider as ProviderName)) {
      fail("provider", `的值 "${String(raw.provider)}" 无效，可选：${PROVIDER_NAMES.join(" | ")}`);
    }
    out.provider = raw.provider as ProviderName;
  }
  if (raw.model !== undefined) {
    if (typeof raw.model !== "string") fail("model", "必须是字符串");
    out.model = raw.model as string;
  }
  if (raw.thinking !== undefined) {
    if (typeof raw.thinking !== "boolean") fail("thinking", "必须是 true 或 false");
    out.thinking = raw.thinking as boolean;
  }
  if (raw.markdown !== undefined) {
    if (typeof raw.markdown !== "boolean") fail("markdown", "必须是 true 或 false");
    out.markdown = raw.markdown as boolean;
  }
  if (raw.effort !== undefined && raw.effort !== "") {
    if (!EFFORTS.includes(raw.effort as Effort)) {
      fail("effort", `的值 "${String(raw.effort)}" 无效，可选：${EFFORTS.join(" | ")}`);
    }
    out.effort = raw.effort as Effort;
  }
  if (raw.providers !== undefined) {
    if (!isObject(raw.providers)) fail("providers", "必须是对象");
    out.providers = {};
    for (const [name, settings] of Object.entries(raw.providers as Record<string, unknown>)) {
      if (!PROVIDER_NAMES.includes(name as ProviderName)) {
        fail(`providers.${name}`, `不是已知的 provider，可选：${PROVIDER_NAMES.join(" | ")}`);
      }
      if (!isObject(settings)) fail(`providers.${name}`, "必须是对象");
      const s = settings as Record<string, unknown>;
      for (const key of ["apiKey", "baseURL"] as const) {
        if (s[key] !== undefined && typeof s[key] !== "string") {
          fail(`providers.${name}.${key}`, "必须是字符串");
        }
      }
      out.providers[name as ProviderName] = {
        apiKey: s.apiKey as string | undefined,
        baseURL: s.baseURL as string | undefined,
      };
    }
  }
  if (raw.mcpServers !== undefined) {
    if (!isObject(raw.mcpServers)) fail("mcpServers", "必须是对象，key 为 Server 名称");
    out.mcpServers = raw.mcpServers as Record<string, unknown>;
  }
  if (raw.team !== undefined) {
    if (!isObject(raw.team)) fail("team", "必须是对象");
    const team = raw.team as Record<string, unknown>;
    if (team.enabled !== undefined && typeof team.enabled !== "boolean") fail("team.enabled", "必须是布尔值");
    if (team.coordinator !== undefined && !isObject(team.coordinator)) fail("team.coordinator", "必须是对象");
    const coordinator = (team.coordinator ?? {}) as Record<string, unknown>;
    if (coordinator.enabled !== undefined && typeof coordinator.enabled !== "boolean") fail("team.coordinator.enabled", "必须是布尔值");
    out.team = { enabled: team.enabled as boolean | undefined, coordinator: { enabled: coordinator.enabled as boolean | undefined } };
  }
  return out;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
