import type { UsageTotals } from "../core/conversation.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { PermissionStore } from "../core/permissions.js";
import type { PermissionSystem, PermissionMode, PermissionScope } from "../core/permissionSystem.js";
import { formatPermissions, formatTools, formatTotals } from "../ui/format.js";

export type CommandType = "local" | "ui" | "prompt";

export interface CommandContext {
  clearHistory: () => void;
  usageTotals: () => UsageTotals;
  compactHistory?: () => Promise<{ compacted: boolean; removedTokens: number; storedResults: number }>;
  apiCallsChanged?: () => void;
  toggleDevMode?: () => boolean;
  toggleDebugMode?: () => boolean;
  setMode?: (mode: "do" | "plan") => void;
  getMode?: () => "do" | "plan";
  refreshStatus?: () => void;
  getStatus?: () => string;
  getSessionInfo?: (args: string) => string;
  getMemoryInfo?: () => string;
  listSkills?: () => Promise<string> | string;
  getAgentInfo?: () => string;
  sendUserMessage?: (message: string) => void;
  listTools?: () => ToolRegistry | undefined;
  permissions?: {
    store: () => PermissionStore | PermissionSystem | undefined;
    revoke: (index: number) => { key?: string; match?: string } | undefined;
    clear: () => number;
    setMode?: (mode: PermissionMode, scope: PermissionScope) => boolean;
  };
  exit: () => void;
  showMessage: (text: string) => void;
}

export interface CommandDefinition {
  name: string;
  aliases?: string[];
  description: string;
  usage: string;
  type: CommandType;
  parameterHint?: string;
  hidden?: boolean;
  handler: (args: string, ctx: CommandContext) => void | Promise<void>;
}

const dynamicCommandOwners = new Map<string, Set<string>>();

export interface CommandCompletion {
  name: string;
  insert: string;
  description: string;
}

export class CommandRegistry {
  private readonly commands = new Map<string, CommandDefinition>();
  private readonly canonical: CommandDefinition[];

  constructor(definitions: CommandDefinition[]) {
    this.canonical = [...definitions];
    for (const command of definitions) {
      for (const name of [command.name, ...(command.aliases ?? [])]) {
        const key = name.toLowerCase();
        if (this.commands.has(key)) throw new Error(`斜杠命令名称或别名冲突：/${key}`);
        this.commands.set(key, command);
      }
    }
  }

  visible(): CommandDefinition[] {
    return this.canonical.filter((command) => !command.hidden);
  }

  registerDynamic(command: CommandDefinition, owner: string): boolean {
    const keys = [command.name, ...(command.aliases ?? [])].map((name) => name.toLowerCase());
    if (keys.some((key) => this.commands.has(key))) return false;
    for (const key of keys) this.commands.set(key, command);
    this.canonical.push(command);
    const owned = dynamicCommandOwners.get(owner) ?? new Set<string>();
    for (const key of keys) owned.add(key);
    dynamicCommandOwners.set(owner, owned);
    return true;
  }

  unregisterDynamic(owner: string): void {
    const owned = dynamicCommandOwners.get(owner);
    if (!owned) return;
    for (const key of owned) {
      const command = this.commands.get(key);
      if (command) {
        for (const item of [command.name, ...(command.aliases ?? [])]) this.commands.delete(item.toLowerCase());
        const index = this.canonical.indexOf(command);
        if (index >= 0) this.canonical.splice(index, 1);
      }
    }
    dynamicCommandOwners.delete(owner);
  }

  completions(input: string): CommandCompletion[] {
    if (!input.startsWith("/") || /\s/.test(input.slice(1))) return [];
    const prefix = input.slice(1).toLowerCase();
    const found: CommandCompletion[] = [];
    for (const command of this.visible()) {
      for (const name of [command.name, ...(command.aliases ?? [])]) {
        if (name.toLowerCase().startsWith(prefix)) {
          found.push({ name: name, insert: name, description: command.description });
        }
      }
    }
    const exact = found.filter((item) => item.insert.toLowerCase() === prefix);
    return exact.length ? exact : found;
  }

  async dispatch(input: string, ctx: CommandContext): Promise<boolean> {
    if (!input.trim() || !input.startsWith("/")) return false;
    const body = input.slice(1);
    const separator = body.search(/\s/);
    const name = (separator < 0 ? body : body.slice(0, separator)).toLowerCase();
    const args = separator < 0 ? "" : body.slice(separator).trim();
    const command = this.commands.get(name);
    if (!command) {
      ctx.showMessage(`未知命令：/${name}。输入 /help 查看可用命令。`);
      return true;
    }
    await command.handler(args, ctx);
    return true;
  }
}

const definitions: CommandDefinition[] = [
  {
    name: "help", aliases: ["h"], description: "显示可用命令", usage: "/help",
    type: "local", handler: (_args, ctx) => ctx.showMessage(formatHelp()),
  },
  {
    name: "compact", aliases: ["summarize"], description: "压缩较早的对话历史", usage: "/compact",
    type: "local", handler: async (_args, ctx) => {
      if (!ctx.compactHistory) return ctx.showMessage("上下文压缩未启用。");
      ctx.showMessage("正在压缩对话历史…");
      try {
        const result = await ctx.compactHistory();
        ctx.apiCallsChanged?.();
        if (!result.compacted && !result.storedResults) return ctx.showMessage("没有可压缩的对话历史。");
        ctx.showMessage(`对话历史已压缩，约减少 ${result.removedTokens} tokens；另存 ${result.storedResults} 条大型工具结果。`);
      } catch (error) {
        ctx.apiCallsChanged?.();
        ctx.showMessage(error instanceof Error ? error.message : String(error));
      }
    },
  },
  {
    name: "clear", aliases: ["cls"], description: "清空当前对话并开启新会话", usage: "/clear",
    type: "ui", handler: (_args, ctx) => { ctx.clearHistory(); ctx.showMessage("对话历史已清空。"); },
  },
  {
    name: "plan", aliases: ["p"], description: "进入只规划、不修改的计划模式", usage: "/plan",
    type: "ui", handler: (_args, ctx) => { ctx.setMode?.("plan"); ctx.refreshStatus?.(); ctx.showMessage("已切换到计划模式。"); },
  },
  {
    name: "do", aliases: ["d"], description: "退出计划模式，进入执行模式", usage: "/do",
    type: "ui", handler: (_args, ctx) => { ctx.setMode?.("do"); ctx.refreshStatus?.(); ctx.showMessage("已切换到执行模式。"); },
  },
  {
    name: "session", aliases: ["sessions", "s"], description: "查看当前会话与可恢复会话", usage: "/session [list]",
    type: "local", handler: (args, ctx) => ctx.showMessage(ctx.getSessionInfo?.(args) ?? "会话信息不可用。"),
  },
  {
    name: "memory", aliases: ["m"], description: "查看已加载的用户和项目记忆", usage: "/memory",
    type: "local", handler: (_args, ctx) => ctx.showMessage(ctx.getMemoryInfo?.() ?? "自动记忆未启用。"),
  },
  {
    name: "skill", description: "列出当前支持的 Skill", usage: "/skill",
    type: "local", handler: async (_args, ctx) => ctx.showMessage(await ctx.listSkills?.() ?? "Skill 系统未启用。"),
  },
  {
    name: "agents", aliases: ["agent"], description: "查看子 Agent 角色和任务状态", usage: "/agents",
    type: "local", handler: (_args, ctx) => ctx.showMessage(ctx.getAgentInfo?.() ?? "子 Agent 系统未启用。"),
  },
  {
    name: "permission", aliases: ["permissions", "perm"], description: "查看或调整工具权限", usage: "/permission [mode|revoke|clear]",
    type: "local", parameterHint: "mode <strict|default|allow> [scope] | revoke <编号> | clear", handler: (args, ctx) => {
      const store = ctx.permissions?.store();
      if (!store || !ctx.permissions) return ctx.showMessage("（权限系统未启用）");
      const [sub, arg] = args.split(/\s+/);
      if (!sub) return ctx.showMessage(formatPermissions(store));
      if (sub === "revoke") {
        const n = Number(arg);
        const rule = Number.isInteger(n) ? ctx.permissions.revoke(n) : undefined;
        return ctx.showMessage(rule ? `已撤销规则：${rule.key ?? rule.match}` : `没有第 ${arg ?? "?"} 条规则，/permission 查看编号`);
      }
      if (sub === "clear") return ctx.showMessage(`已撤销本项目的 ${ctx.permissions.clear()} 条规则`);
      if (sub === "mode") {
        const mode = arg as PermissionMode;
        const scope = (args.split(/\s+/)[2] ?? "session") as PermissionScope;
        if (!["strict", "default", "allow"].includes(mode) || !["session", "user", "project", "local"].includes(scope)) {
          return ctx.showMessage("用法：/permission mode <strict|default|allow> [session|user|project|local]");
        }
        const persisted = ctx.permissions.setMode?.(mode, scope);
        return ctx.showMessage(`权限模式已设为 ${mode}（${scope}${scope !== "session" && persisted === false ? "，写入失败" : ""}）。`);
      }
      ctx.showMessage("用法：/permission、/permission mode <strict|default|allow> [scope]、/permission revoke <编号>、/permission clear");
    },
  },
  {
    name: "status", aliases: ["st"], description: "查看当前模式、模型、会话和用量", usage: "/status",
    type: "local", handler: (_args, ctx) => ctx.showMessage(ctx.getStatus?.() ?? formatTotals(ctx.usageTotals())),
  },
  {
    name: "review", aliases: ["r"], description: "请求 AI 审查当前项目变更", usage: "/review [关注点]",
    type: "prompt", parameterHint: "可选的审查重点", handler: (args, ctx) => {
      const focus = args ? `\n重点关注：${args}` : "";
      ctx.sendUserMessage?.(`请加载并执行名为 review 的 Skill，审查当前项目中尚未提交的变更。重点检查正确性、回归风险和安全问题，只报告有依据的问题，并按严重程度排序；没有发现问题时明确说明。${focus}`);
    },
  },
  {
    name: "usage", aliases: ["tokens"], description: "显示累计 Token 用量", usage: "/usage",
    type: "local", hidden: true, handler: (_args, ctx) => ctx.showMessage(formatTotals(ctx.usageTotals())),
  },
  {
    name: "tools", description: "列出已注册工具", usage: "/tools",
    type: "local", hidden: true, handler: (_args, ctx) => {
      const registry = ctx.listTools?.();
      ctx.showMessage(registry ? formatTools(registry) : "（没有启用工具）");
    },
  },
  {
    name: "dev", description: "切换开发调试模式", usage: "/dev",
    type: "ui", hidden: true, handler: (_args, ctx) => {
      const enabled = ctx.toggleDevMode?.() ?? false;
      ctx.refreshStatus?.();
      ctx.showMessage(enabled ? "开发模式已开启。" : "开发模式已关闭。");
    },
  },
  {
    name: "debug", description: "切换模型请求完整日志记录", usage: "/debug",
    type: "ui", handler: (_args, ctx) => {
      const enabled = ctx.toggleDebugMode?.() ?? false;
      ctx.refreshStatus?.();
      ctx.showMessage(enabled ? "Debug 模式已开启，模型请求和完整响应会写入 .licode/debug/。" : "Debug 模式已关闭。");
    },
  },
  {
    name: "exit", aliases: ["quit", "q"], description: "退出 LiCoding", usage: "/exit",
    type: "ui", hidden: true, handler: (_args, ctx) => ctx.exit(),
  },
];

export const COMMAND_REGISTRY = new CommandRegistry(definitions);

export function formatHelp(): string {
  return COMMAND_REGISTRY.visible().map((command) => {
    const aliases = command.aliases?.length ? `（别名：${command.aliases.map((name) => "/" + name).join("、")}）` : "";
    return `  ${command.usage.padEnd(30)} ${command.description}${aliases}`;
  }).join("\n");
}

export async function tryRunCommand(input: string, ctx: CommandContext): Promise<boolean> {
  return COMMAND_REGISTRY.dispatch(input, ctx);
}
