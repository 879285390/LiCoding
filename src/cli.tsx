#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "ink";
import { ConfigError, resolveConfig, type Config } from "./config.js";
import { getConfigPath, loadConfigFile, loadOptionalConfigFile } from "./config/file.js";
import { Agent } from "./core/agent.js";
import { buildSystemPrompt } from "./core/prompt.js";
import { PermissionSystem } from "./core/permissionSystem.js";
import { cleanupOldLogs, restoreLatestSession, SessionLog } from "./core/sessionLog.js";
import { loadProjectInstructions } from "./core/projectContext.js";
import { MemoryStore } from "./core/memoryStore.js";
import { SkillManager } from "./core/skills.js";
import { HookConfigError, HookManager } from "./core/hooks.js";
import { SubAgentConfigError, SubAgentManager } from "./core/subagents.js";
import { WorktreeManager } from "./core/worktreeManager.js";
import { TeamManager } from "./core/teamManager.js";
import { createAgentTool } from "./tools/builtin/agent.js";
import { createTeamLeadTool } from "./tools/builtin/team.js";
import { createLoadSkillTool } from "./tools/builtin/loadSkill.js";
import { createProvider } from "./providers/index.js";
import { DebugProvider } from "./providers/debug.js";
import { createDefaultRegistry } from "./tools/index.js";
import { McpManager } from "./mcp/McpManager.js";
import { App, type LogErrorNotifier } from "./ui/App.js";

/** 会话日志保留天数（spec 004 R12） */
const LOG_RETENTION_DAYS = 30;

function loadConfigOrExit(): Config {
  try {
    const result = loadConfigFile(getConfigPath());
    if (result.status === "created") {
      console.log(`已生成配置文件：${result.path}`);
      console.log("请填写当前 provider 对应的 providers.<name>.apiKey 后重新运行 licoding。");
      process.exit(0);
    }
    return resolveConfig(result.data, result.path);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`配置错误：${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

function readVersion(): string {
  try {
    const pkg = new URL("../package.json", import.meta.url);
    return (JSON.parse(fs.readFileSync(pkg, "utf8")) as { version?: string }).version ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** 写入 session_start 的环境信息。注意：这里绝不能放配置文件内容或 API Key（spec 004 R9） */
function environment(cwd: string, version: string) {
  return {
    licodingVersion: version,
    cwd,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    terminal: {
      rows: process.stdout.rows,
      columns: process.stdout.columns,
      TERM: process.env.TERM,
      TERM_PROGRAM: process.env.TERM_PROGRAM,
      LANG: process.env.LANG,
    },
  };
}

/** LICODING_DEBUG_TTY=1：把写到终端的原始输出同时录制到 <会话ID>.tty.log（spec 004 R13） */
function recordTerminal(dir: string, currentId: () => string) {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(path.join(dir, `${currentId()}.tty.log`), chunk, { mode: 0o600 });
    } catch {
      // 录制只是调试辅助，失败不影响正常输出
    }
    return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
}

function pluginAgentRoots(pluginRoot: string): string[] {
  try {
    return fs.readdirSync(pluginRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(pluginRoot, entry.name, "agents"));
  } catch {
    return [];
  }
}

async function main() {
  const config = loadConfigOrExit();
  const worktrees = new WorktreeManager(config.cwd);
  worktrees.startCleanup();
  const projectConfigPath = path.join(config.cwd, ".licoding", "config.json");
  let projectMcpServers: Record<string, unknown> = {};
  try {
    projectMcpServers = loadOptionalConfigFile(projectConfigPath)?.mcpServers ?? {};
  } catch (error) {
    console.error(`项目 MCP 配置错误：${(error as Error).message}`);
    process.exit(1);
  }
  const sessionsDir = path.join(config.cwd, ".licode", "sessions");
  cleanupOldLogs(sessionsDir, LOG_RETENTION_DAYS);
  const resumedSession = restoreLatestSession(sessionsDir);
  const home = process.env.HOME ?? "";
  const memoryStore = new MemoryStore(path.join(home, ".licode", "memory"), path.join(config.cwd, ".licode", "memory"));

  // 日志写入失败只提示一次（R11）。App 挂载前就可能失败（session_start），所以先缓存
  const notifier: LogErrorNotifier = { pending: null, listener: null, reported: false };
  const onLogError = (message: string) => {
    if (notifier.reported) return;
    notifier.reported = true;
    const text = `会话日志写入失败：${message}`;
    if (notifier.listener) notifier.listener(text);
    else notifier.pending = text;
  };

  const version = readVersion();
  const provider = new DebugProvider(createProvider(config), path.join(config.cwd, ".licode", "debug"), process.env.LICODING_DEBUG === "1");
  // 分层权限规则：用户级配置位于 ~/.licoding，其余配置位于项目 .licoding 目录
  const tools = createDefaultRegistry();
  const mcpManager = new McpManager({ ...(config.mcpServers ?? {}), ...projectMcpServers }, config.cwd);
  const mcpResult = await mcpManager.connectAndRegister(tools);
  const skills = new SkillManager(tools, path.join(home, ".licode", "skills"), path.join(config.cwd, ".licode", "skills"));
  await skills.refresh();
  tools.register(createLoadSkillTool(skills));
  try {
    skills.validateWhitelists(tools.names());
  } catch (error) {
    console.error(`Skill 配置错误：${(error as Error).message}`);
    process.exit(1);
  }
  const userPluginRoot = path.join(home, ".licode", "plugins");
  const projectPluginRoot = path.join(config.cwd, ".licode", "plugins");
  let subAgents: SubAgentManager;
  try {
    subAgents = new SubAgentManager([
      ...pluginAgentRoots(userPluginRoot),
      ...pluginAgentRoots(projectPluginRoot),
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../agents"),
      path.join(home, ".licode", "agents"),
      path.join(config.cwd, ".licode", "agents"),
    ]);
  } catch (error) {
    await mcpManager.closeAll();
    console.error(error instanceof SubAgentConfigError ? error.message : `子 Agent 配置错误：${(error as Error).message}`);
    process.exit(1);
  }
  let agent!: Agent;
  tools.register(createAgentTool(subAgents, (request, task, context) => agent.runSubAgent(request, task, context)));
  const teams = config.team?.enabled ? new TeamManager(path.join(home, ".licode", "teams")) : undefined;
  if (teams) tools.register(createTeamLeadTool(teams));
  const coordinatorMode = config.team?.enabled === true && config.team.coordinator === true;
  try {
    subAgents.validateTools(tools.names());
  } catch (error) {
    await mcpManager.closeAll();
    console.error(error instanceof SubAgentConfigError ? error.message : `子 Agent 配置错误：${(error as Error).message}`);
    process.exit(1);
  }
  if (coordinatorMode) {
    for (const tool of tools.list()) {
      if (!tool.readOnly && tool.name !== "Bash" && tool.name !== "TeamLead") tools.unregister(tool.name);
    }
  }
  let hooks: HookManager;
  try {
    hooks = new HookManager([
      path.join(home, ".licoding", "hooks.yaml"),
      path.join(config.cwd, ".licoding", "hooks.yaml"),
      path.join(config.cwd, ".licoding", "hooks.local.yaml"),
    ], skills.knownToolNames());
  } catch (error) {
    await mcpManager.closeAll();
    console.error(error instanceof HookConfigError ? error.message : `Hook 配置错误：${(error as Error).message}`);
    process.exit(1);
  }
  const permissions = new PermissionSystem(config.cwd, tools.names());
  const startupNotices: string[] = [];
  if (mcpResult.toolCount) startupNotices.push(`已连接 MCP Server 并注册 ${mcpResult.toolCount} 个工具`);
  for (const error of mcpResult.errors) startupNotices.push(`⚠ MCP: ${error}`);
  for (const error of permissions.loadErrors) startupNotices.push(`⚠ 权限配置读取失败，已忽略：${error}`);
  if (permissions.list().length) startupNotices.push(`已加载 ${permissions.list().length} 条权限规则（/permissions 查看或撤销）`);
  if (resumedSession) startupNotices.push(`已恢复未结束的会话 ${resumedSession.id}`);
  for (const error of skills.loadErrors) startupNotices.push(`⚠ Skill 文件已跳过：${error}`);
  if (config.team?.coordinatorCapability && !config.team.coordinator) startupNotices.push("Coordinator 能力已在配置中开放，但尚未设置 LICODING_COORDINATOR=1；当前未激活。");
  if (coordinatorMode) startupNotices.push("Coordinator 模式已启用：主 Agent 仅保留只读工具、Bash 和 TeamLead。");

  agent = new Agent(provider, buildSystemPrompt(), {
    tools,
    permissions,
    cwd: config.cwd,
    projectInstructions: loadProjectInstructions(config.cwd, home),
    memoryStore,
    skills,
    hooks,
    subAgents,
    worktrees,
    debugProvider: provider,
    ...(resumedSession ? { resumeSession: resumedSession } : {}),
    sessionLog: (conversationId) =>
      new SessionLog(sessionsDir, conversationId, onLogError, () => environment(config.cwd, version)),
  });

  if (process.env.LICODING_DEBUG_TTY === "1") recordTerminal(sessionsDir, () => agent.conversationId);

  // 任何方式退出（/exit、Ctrl+C）都写 session_end；appendFileSync 是同步的，在 exit 事件里也能写进去
  process.once("exit", () => { void agent.endSession("exit"); });
  const crash = (err: unknown) => {
    const e = err instanceof Error ? err : new Error(String(err));
    agent.logEvent("error", { message: e.message, stack: e.stack });
    console.error(e);
    process.exit(1);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);

  const app = render(<App agent={agent} cwd={config.cwd} logErrors={notifier} startupNotices={startupNotices} markdown={config.markdown} />);
  try {
    await app.waitUntilExit();
  } finally {
    await agent.endSession("exit");
    await mcpManager.closeAll();
  }
}

void main();
