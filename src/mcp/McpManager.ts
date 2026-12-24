import { Client, type Tool as McpTool } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { truncateResult } from "../tools/defineTool.js";
import type { Tool as LiTool, ToolContext, ToolResult } from "../tools/types.js";
import type { ToolRegistry } from "../tools/registry.js";

interface StdioServerConfig {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

interface HttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
}

type ParsedServerConfig = StdioServerConfig | HttpServerConfig;

interface Connection {
  client: Client;
}

export interface McpConnectResult {
  toolCount: number;
  errors: string[];
}

export class McpManager {
  private connections = new Map<string, Connection>();

  constructor(private servers: Record<string, unknown>, private cwd: string) {}

  async connectAndRegister(registry: ToolRegistry): Promise<McpConnectResult> {
    const errors: string[] = [];
    let toolCount = 0;
    const connected = await Promise.all(Object.entries(this.servers).map(async ([serverName, rawConfig]) => {
      let client: Client | undefined;
      try {
        const config = parseServerConfig(rawConfig);
        client = new Client({ name: "mewcode", version: "0.1.0" });
        if (config.type === "stdio") {
          await client.connect(new StdioClientTransport({
            command: config.command,
            args: config.args,
            env: expandedEnv(config.env ?? {}),
            cwd: this.cwd,
          }));
        } else {
          await client.connect(new StreamableHTTPClientTransport(new URL(config.url), {
            requestInit: { headers: expandedEnv(config.headers ?? {}) },
          }));
        }
        const { tools } = await client.listTools();
        return { serverName, client, tools };
      } catch (error) {
        await client?.close().catch(() => {});
        return { serverName, error: (error as Error).message };
      }
    }));
    for (const server of connected) {
      if (server.error) {
        errors.push(`${server.serverName}: ${server.error}`);
        continue;
      }
      this.connections.set(server.serverName, { client: server.client! });
      for (const remoteTool of server.tools!) {
        try {
          registry.register(wrapMcpTool(server.serverName, remoteTool, server.client!));
          toolCount++;
        } catch (error) {
          errors.push(`${server.serverName}/${remoteTool.name}: ${(error as Error).message}`);
        }
      }
    }
    return { toolCount, errors };
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.connections.values()].map(({ client }) => client.close().catch(() => {})));
    this.connections.clear();
  }
}

function parseServerConfig(value: unknown): ParsedServerConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("配置必须是对象");
  const config = value as Record<string, unknown>;
  if (config.type === "stdio") {
    if (typeof config.command !== "string" || !config.command.trim()) throw new Error("stdio.command 必须是非空字符串");
    if (config.args !== undefined && (!Array.isArray(config.args) || config.args.some((arg) => typeof arg !== "string"))) {
      throw new Error("stdio.args 必须是字符串数组");
    }
    return {
      type: "stdio",
      command: config.command,
      ...(Array.isArray(config.args) ? { args: config.args as string[] } : {}),
      env: stringMap(config.env, "stdio.env"),
    };
  }
  if (config.type === "http") {
    if (typeof config.url !== "string" || !config.url.trim()) throw new Error("http.url 必须是非空字符串");
    const url = new URL(config.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("http.url 只支持 http 或 https");
    return { type: "http", url: url.toString(), headers: stringMap(config.headers, "http.headers") };
  }
  throw new Error('type 必须是 "stdio" 或 "http"');
}

function stringMap(value: unknown, label: string): Record<string, string> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} 必须是字符串映射`);
  const entries = Object.entries(value);
  if (entries.some(([, item]) => typeof item !== "string")) throw new Error(`${label} 的值必须是字符串`);
  return Object.fromEntries(entries) as Record<string, string>;
}

function expandedEnv(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_token, name: string) => {
    const replacement = process.env[name];
    if (replacement === undefined) throw new Error(`环境变量 ${name} 未设置`);
    return replacement;
  })]));
}

function toolName(serverName: string, remoteName: string): string {
  const encode = (value: string) => value.replace(/[^A-Za-z0-9]/g, (char) => `_x${char.codePointAt(0)!.toString(16)}_`);
  return `MCP_${encode(serverName)}_${encode(remoteName)}`;
}

function wrapMcpTool(serverName: string, remote: McpTool, client: Client): LiTool {
  const name = toolName(serverName, remote.name);
  const inputSchema = JSON.parse(JSON.stringify(remote.inputSchema)) as Record<string, unknown>;
  const summary = (input: unknown) => {
    const text = JSON.stringify(input);
    return text.length > 120 ? `${text.slice(0, 119)}…` : text;
  };
  return {
    name,
    description: `[MCP ${serverName}] ${remote.description ?? remote.name}`,
    category: `mcp:${serverName}`,
    readOnly: false,
    destructive: true,
    inputJsonSchema: inputSchema,
    concurrencyLabel: "否",
    parse(input) {
      if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "参数必须是 JSON 对象" };
      return { ok: true, input };
    },
    validate: () => null,
    workspacePath: () => null,
    isConcurrencySafe: () => false,
    async execute(context: ToolContext, input: unknown): Promise<ToolResult> {
      try {
        const result = await client.callTool(
          { name: remote.name, arguments: input as Record<string, unknown> },
          { signal: context.signal },
        );
        const blocks = result.content.map((block) => block.type === "text" ? block.text : JSON.stringify(block));
        const structured = "structuredContent" in result ? result.structuredContent : undefined;
        const content = blocks.join("\n") || (structured ? JSON.stringify(structured, null, 2) : "MCP 工具执行完成（无文本结果）");
        return { content: truncateResult(content), isError: result.isError, summary: result.isError ? "MCP 工具返回错误" : "MCP 工具完成" };
      } catch (error) {
        return { content: `MCP 工具调用失败：${(error as Error).message}`, isError: true, summary: "MCP 连接错误" };
      }
    },
    summarizeInput: summary,
    previewInput: (input) => JSON.stringify(input, null, 2),
    permissionKey: () => ({ key: `${name}(*)`, label: `${serverName}/${remote.name}` }),
  };
}
