import type { ChatMessage, LLMProvider, TokenUsage, ToolDefinition } from "../providers/types.js";
import fs from "node:fs";
import path from "node:path";
import { ToolRegistry } from "../tools/registry.js";
import type { PermissionKey, Tool, ToolContext } from "../tools/types.js";
import { PermissionStore } from "./permissions.js";
import { isPathWithinRoots, realPathFor } from "../tools/util/fsUtil.js";
import { PermissionSystem, getHardBlockedCommand } from "./permissionSystem.js";
import { buildPromptPipeline, type PromptMessageContext } from "./promptPipeline.js";
import { Conversation, type UsageTotals } from "./conversation.js";
import { AUTO_COMPACTION_MARGIN_TOKENS, DEFAULT_CONTEXT_WINDOW_TOKENS, ContextManager } from "./contextManager.js";
import { recordForLog, type SessionLogFactory, type SessionLogger } from "./sessionLog.js";
import type { RestoredSession } from "./sessionLog.js";
import type { MemoryStore } from "./memoryStore.js";
import { MemoryStore as MemoryStoreImpl } from "./memoryStore.js";
import { loadProjectInstructions } from "./projectContext.js";
import type { SkillDefinition, SkillManager } from "./skills.js";
import type { HookContext, HookEvent, HookManager, HookResult } from "./hooks.js";
import type { SubAgentManager, SubAgentRequest, SubAgentTask, SubAgentRunResult } from "./subagents.js";
import type { WorktreeManager, WorktreeHandle, WorktreeFinish } from "./worktreeManager.js";
import type { DebugProvider } from "../providers/debug.js";
import {
  newId,
  toIso,
  type AssistantMeta,
  type AssistantRecord,
  type MessageError,
  type MessageRecord,
  type ToolCall,
  type ToolRecord,
  type UserRecord,
} from "./message.js";

/** 一轮（一次用户提问）的统计：可能包含多次模型请求和多次工具调用 */
export interface TurnStats {
  /** 各次请求的用量之和（spec 005 R23） */
  usage: TokenUsage;
  /** 工具调用次数 */
  toolCalls: number;
  /** 模型请求次数 */
  requests: number;
  durationMs: number;
}

/** 执行前确认（spec 005 R9a）：readOnly 为 false 的工具，在业务校验之后、执行之前询问 */
export interface ConfirmRequest {
  toolCallId: string;
  toolName: string;
  inputSummary: string;
  /** 完整参数预览（R9b） */
  preview: string;
  destructive: boolean;
  /** “总是允许”的规则（spec 006）；null 表示这次调用只能逐次确认，界面不显示 a 选项 */
  alwaysAllow: PermissionKey | null;
  permissionChoices?: boolean;
}
/** always：允许这次，并添加“总是允许”规则（spec 006） */
export type ConfirmDecision = "allow" | "always" | "session" | "permanent" | "deny" | "abort";

/**
 * 中间层事件：UI 只消费这些事件，不直接接触 Provider 事件。
 * 约定：每一轮有且只有一个 message_end（无论 complete 还是 error），在整个工具循环结束后发出。
 */
export type AgentEvent =
  | { type: "message_start"; user: UserRecord; assistant: AssistantRecord }
  | { type: "api_request_start"; count: number }
  | { type: "reasoning"; text: string }
  | { type: "text"; text: string }
  /** 模型开始输出某个工具调用（准备参数） */
  | { type: "tool_call_start"; id: string; name: string }
  /** 开始执行一组工具（并发组可能有多个）；from / to 从 1 开始，对应本次回复里的第几个调用 */
  | {
      type: "tool_exec_start";
      calls: { id: string; name: string; inputSummary: string; autoAllowedBy?: string }[];
      from: number;
      to: number;
      total: number;
    }
  /** 用户按 a 添加了规则；persisted=false 表示规则文件损坏，只在本次运行有效 */
  | { type: "permission_rule_added"; key: string; label: string; persisted: boolean }
  /** 一个工具调用结束（成功、失败、被拒绝或被中断） */
  | { type: "tool_exec_end"; record: ToolRecord }
  /** 工具执行完，再次请求模型 */
  | { type: "request_start" }
  | { type: "message_end"; record: AssistantRecord; turn: TurnStats };

export interface AgentOptions {
  /** 会话日志工厂（spec 004）。不传则不写日志（单元检查使用） */
  sessionLog?: SessionLogFactory;
  /** 工具注册表（spec 005）。不传则不带工具（纯对话） */
  tools?: ToolRegistry;
  /** 工作目录，默认 process.cwd() */
  cwd?: string;
  /** 每轮最多几次“请求 → 工具”循环，默认 25（spec 005 R10） */
  maxToolIterations?: number;
  /** “总是允许”规则（spec 006）。不传则每次都确认 */
  permissions?: PermissionStore | PermissionSystem;
  projectInstructions?: string;
  memoryStore?: MemoryStore;
  resumeSession?: RestoredSession;
  skills?: SkillManager;
  hooks?: HookManager;
  subAgents?: SubAgentManager;
  worktrees?: WorktreeManager;
  debugProvider?: DebugProvider;
  model?: string;
  initialHistory?: ChatMessage[];
}

export interface TurnOptions {
  /** 执行前确认。不传时，需要确认的工具一律拒绝（安全默认） */
  confirm?: (request: ConfirmRequest) => Promise<ConfirmDecision>;
  /** plan 模式限制为只读工具；通过计划确认后可对该轮设为 all */
  toolPolicy?: "all" | "read_only";
  mode?: "do" | "plan";
  planApproved?: boolean;
  devMode?: boolean;
  /** 预留项目指令、自动记忆和 System Reminder 的 message 上下文 */
  messageContext?: PromptMessageContext;
}

const DEFAULT_MAX_TOOL_ITERATIONS = 25;

function workspaceRootFor(targetPath: string): string {
  try {
    if (fs.statSync(targetPath).isDirectory()) return targetPath;
  } catch {
    // For a new file or directory, authorize its requested parent path.
  }
  return path.dirname(targetPath);
}

/** 准备好的一次工具调用：完成了 ① 格式校验和 ② 业务校验 */
interface PreparedCall {
  call: ToolCall;
  tool?: Tool;
  input?: unknown;
  /** 需要先请求加入工作目录的目标路径 */
  workspacePath?: string;
  /** ①② 或截断等原因导致不能执行时的错误信息 */
  error?: string;
  denied?: boolean;
}

export class Agent {
  private conversation!: Conversation;
  private log: SessionLogger | undefined;
  /** 当前会话是否已经写过 session_end（保证只写一次） */
  private ended = false;
  /** 初始目录和用户在当前对话中确认加入的目录 */
  private workspaceDirs: string[] = [];
  private apiRequestCount = 0;
  private contextManager!: ContextManager;
  private initialResume?: RestoredSession;
  private resumeReminder = "";
  private initialHistory?: ChatMessage[];
  private sessionStartHooks: Promise<void> = Promise.resolve();
  private sessionEndHooks: Promise<void> = Promise.resolve();
  private pendingHookPrompts: string[] = [];
  private turnCount = 0;

  constructor(
    private provider: LLMProvider,
    private systemPrompt: string,
    private options: AgentOptions = {},
  ) {
    this.workspaceDirs = [path.resolve(options.cwd ?? process.cwd())];
    this.initialResume = options.resumeSession;
    this.initialHistory = options.initialHistory;
    options.skills?.setIsolatedRunner((skill, args, context) => this.runIsolatedSkill(skill, args, context));
    this.startConversation();
    this.sessionStartHooks = this.startSessionHooks();
  }

  /** 创建新会话并写 session_start（R14：空会话也会有日志文件） */
  private startConversation(previousConversationId?: string) {
    let log: SessionLogger | undefined;
    const resumed = this.initialResume;
    this.initialResume = undefined;
    // 回调绑定在这个会话自己的 log 上：即使中途 /clear，本轮记录也写回原会话的日志
    const conversation = new Conversation(this.systemPrompt, (record) =>
      log?.write("record", { record: recordForLog(record) }),
      resumed?.id,
      resumed?.records,
    );
    log = this.options.sessionLog?.(conversation.id);
    if (resumed) {
      log?.write("session_resume", { conversationId: conversation.id, resumedRecords: resumed.records.length });
      const elapsedMs = Date.now() - resumed.lastTimestamp;
      if (elapsedMs >= 24 * 60 * 60 * 1000) {
        this.resumeReminder = `距上次会话约 ${Math.floor(elapsedMs / (24 * 60 * 60 * 1000))} 天；请先核对当前项目状态，再继续未完成事项。`;
      }
    } else log?.write("session_start", {
      conversationId: conversation.id,
      previousConversationId,
      provider: this.provider.name,
      model: this.provider.model,
      systemPrompt: this.systemPrompt,
    });
    this.conversation = conversation;
    this.contextManager = new ContextManager(this.cwd, conversation.id);
    this.log = log;
    this.ended = false;
  }

  /** 写 session_end（/clear、退出时调用；同一会话只写一次） */
  endSession(reason: "clear" | "exit"): Promise<void> {
    if (this.ended) return this.sessionEndHooks;
    this.ended = true;
    const conversationId = this.conversation.id;
    const cwd = this.cwd;
    this.log?.write("session_end", { reason, usage: this.conversation.usageTotals() });
    const startHooks = this.sessionStartHooks;
    this.sessionEndHooks = startHooks.then(async () => {
      await this.options.hooks?.run("session_end", { cwd, conversationId, reason });
    });
    return this.sessionEndHooks;
  }

  private startSessionHooks(): Promise<void> {
    return this.runHook("session_start", {}).then((result) => {
      this.pendingHookPrompts.push(...result.prompts);
    });
  }

  private runHook(event: HookEvent, context: Omit<HookContext, "event" | "cwd" | "conversationId">): Promise<HookResult> {
    return this.options.hooks
      ? this.options.hooks.run(event, { cwd: this.cwd, conversationId: this.conversation.id, ...context })
      : Promise.resolve({ prompts: [] });
  }

  private addHookPrompts(context: PromptMessageContext, prompts: string[]): void {
    if (prompts.length) context.systemReminder = [context.systemReminder, ...prompts].filter(Boolean).join("\n\n");
  }

  private injectSubAgentNotifications(context: PromptMessageContext, included: Set<string>, conversationId: string): void {
    const notifications = (this.options.subAgents?.pendingNotifications(conversationId) ?? []).filter((item) => !included.has(item.id));
    if (!notifications.length) return;
    for (const item of notifications) included.add(item.id);
    context.systemReminder = [context.systemReminder, "后台子 Agent 的异步结果：\n" + notifications.map((item) => `- ${item.text}`).join("\n")].filter(Boolean).join("\n\n");
  }

  describeSubAgentTasks(): string {
    return this.options.subAgents?.describeTasks() ?? "子 Agent 系统未启用。";
  }

  describeSubAgents(): string {
    const roles = this.options.subAgents?.listRoles() ?? [];
    const roleText = roles.length ? roles.map((role) => `- ${role.name}: ${role.description}`).join("\n") : "（没有已定义角色）";
    return `角色：\n${roleText}\n\n任务：\n${this.describeSubAgentTasks()}`;
  }

  promoteActiveSubAgent(): boolean {
    return this.options.subAgents?.promoteActiveToBackground() ?? false;
  }

  hasActiveForegroundSubAgent(): boolean {
    return this.options.subAgents?.hasActiveForegroundTask() ?? false;
  }

  /** 写入其他事件（终端尺寸变化、未捕获的异常） */
  logEvent(type: "terminal_resize" | "error", data: Record<string, unknown>) {
    this.log?.write(type, data);
  }

  /** “总是允许”规则（/permissions 命令使用） */
  get permissions(): PermissionStore | PermissionSystem | undefined {
    return this.options.permissions;
  }

  /** 撤销第 index 条规则（从 1 开始），写会话日志 */
  revokePermission(index: number) {
    const rule = this.options.permissions?.revoke(index);
    if (rule && "key" in rule && !(this.options.permissions instanceof PermissionSystem)) this.log?.write("permission_rule_revoked", { key: rule.key });
    return rule;
  }

  /** 清空当前项目的规则，写会话日志 */
  clearPermissions(): number {
    if (this.options.permissions instanceof PermissionSystem) return this.options.permissions.clear();
    const keys = this.options.permissions?.list().map((r) => r.key) ?? [];
    const n = this.options.permissions?.clear() ?? 0;
    for (const key of keys) this.log?.write("permission_rule_revoked", { key });
    return n;
  }

  clearSessionPermissions(): void {
    if (this.options.permissions instanceof PermissionSystem) this.options.permissions.clearSession();
  }

  /** 工具注册表（/tools 命令使用） */
  get toolRegistry(): ToolRegistry | undefined {
    return this.options.tools;
  }

  /** 当前会话的日志文件路径（未启用日志时为 undefined） */
  get logPath(): string | undefined {
    return this.log?.path;
  }

  get providerInfo() {
    return { name: this.provider.name, model: this.options.model ?? this.options.skills?.activeModel() ?? this.provider.model };
  }

  async refreshSkills(): Promise<void> {
    await this.options.skills?.refresh();
  }

  async skillCatalog(): Promise<string> {
    await this.refreshSkills();
    return this.options.skills?.catalog() ?? "Skill 系统未启用。";
  }

  /** 当前对话由 Agent 发起的模型 API 请求数（含失败请求） */
  get apiCalls(): number {
    return this.apiRequestCount;
  }

  get debugMode(): boolean {
    return this.options.debugProvider?.enabled ?? false;
  }

  toggleDebugMode(): boolean {
    return this.options.debugProvider?.toggle() ?? false;
  }

  /** 会话 ID：显示在界面右下角，也是会话日志的文件名（spec 004） */
  get conversationId(): string {
    return this.conversation.id;
  }

  records(): readonly MessageRecord[] {
    return this.conversation.records();
  }

  usageTotals(): UsageTotals {
    return this.conversation.usageTotals();
  }

  memoryIndex(): string {
    return this.options.memoryStore?.loadIndex() ?? "";
  }

  /** 开启新会话（新的会话 ID），返回新 ID */
  clear(): string {
    const previous = this.conversation.id;
    const previousStartHooks = this.sessionStartHooks;
    const endingHooks = this.endSession("clear");
    this.workspaceDirs = [path.resolve(this.cwd)];
    this.clearSessionPermissions();
    this.options.skills?.clearActive();
    this.apiRequestCount = 0;
    this.turnCount = 0;
    this.pendingHookPrompts = [];
    this.startConversation(previous);
    this.sessionStartHooks = Promise.all([previousStartHooks, endingHooks]).then(() => {
      this.pendingHookPrompts = [];
      return this.startSessionHooks();
    });
    return this.conversation.id;
  }

  async *runTurn(input: string, signal?: AbortSignal, turnOptions: TurnOptions = {}): AsyncIterable<AgentEvent> {
    // 固定住本轮所属的会话：即使中途 /clear，本轮记录也写回原会话
    const conv = this.conversation;
    await this.sessionStartHooks;
    const turn = ++this.turnCount;
    // 先取历史，再加入本轮 user，这样历史里不会出现“还没有回复的 user”
    const history = [...(this.initialHistory ?? []), ...conv.apiHistory()];
    this.initialHistory = undefined;
    const user = conv.addUser(input);
    const turnStart = Date.now();
    const messages: ChatMessage[] = [...history, { role: "user", content: input }];
    const turnMessageContext = this.messageContext(turnOptions.messageContext);
    const includedSubAgentNotifications = new Set<string>();
    this.injectSubAgentNotifications(turnMessageContext, includedSubAgentNotifications, conv.id);
    this.addHookPrompts(turnMessageContext, this.pendingHookPrompts.splice(0));
    const turnStartHooks = await this.runHook("turn_start", { turn, mode: turnOptions.mode ?? "do", messageText: input });
    this.addHookPrompts(turnMessageContext, turnStartHooks.prompts);
    const messageStartHooks = await this.runHook("message_start", { turn, messageRole: "user", messageText: input });
    this.addHookPrompts(turnMessageContext, messageStartHooks.prompts);
    let historyChanged = false;
    const maxIterations = this.options.maxToolIterations ?? DEFAULT_MAX_TOOL_ITERATIONS;
    const stats: TurnStats = { usage: { inputTokens: 0, outputTokens: 0 }, toolCalls: 0, requests: 0, durationMs: 0 };

    yield { type: "message_start", user, assistant: { role: "assistant", content: "", meta: this.newMeta(conv, turnStart) } };

    let final: AssistantRecord;
    try {
      for (let iteration = 0; ; iteration++) {
        if (iteration >= maxIterations) {
          final = this.closeTurn(conv, { kind: "tool_limit", message: `工具调用循环超过上限（${maxIterations} 次），已停止` });
          break;
        }
        if (iteration > 0) yield { type: "request_start" };
        this.injectSubAgentNotifications(turnMessageContext, includedSubAgentNotifications, conv.id);
        const requestStartHooks = await this.runHook("request_start", { turn, iteration: iteration + 1, mode: turnOptions.mode ?? "do" });
        this.addHookPrompts(turnMessageContext, requestStartHooks.prompts);
        await this.options.skills?.refresh();
        const prepared = this.contextManager.prepareToolResults(messages);
        messages.splice(0, messages.length, ...prepared.messages);
        historyChanged ||= prepared.storedResults > 0;
        // 每次请求都重新遍历注册表（spec 005 R3）
        const tools: ToolDefinition[] = this.options.skills
          ? this.options.skills.filterTools(this.options.tools?.definitions() ?? [])
          : this.options.tools?.definitions() ?? [];
        let prompt = buildPromptPipeline({
          systemPrompt: conv.systemPrompt,
          cwd: this.cwd,
          mode: turnOptions.mode ?? (turnOptions.toolPolicy === "read_only" ? "plan" : "do"),
          planApproved: turnOptions.planApproved,
          devMode: turnOptions.devMode,
          messageContext: this.withSkillContext(turnMessageContext),
          conversationMessages: messages,
          toolDescriptions: tools,
        });
        if (this.contextManager.estimateTokens(prompt.messages) >= DEFAULT_CONTEXT_WINDOW_TOKENS - AUTO_COMPACTION_MARGIN_TOKENS) {
          this.apiRequestCount++;
          stats.requests++;
          yield { type: "api_request_start", count: this.apiRequestCount };
          const compacted = await this.contextManager.compact(messages, async (prefix) => this.summarizeContext(prefix));
          stats.usage.inputTokens += compacted.summaryUsage?.inputTokens ?? 0;
          stats.usage.outputTokens += compacted.summaryUsage?.outputTokens ?? 0;
          conv.addAuxiliaryUsage(compacted.summaryUsage);
          if (compacted.compacted) {
            messages.splice(0, messages.length, ...compacted.messages);
            historyChanged = true;
          }
          prompt = buildPromptPipeline({
            systemPrompt: conv.systemPrompt,
            cwd: this.cwd,
            mode: turnOptions.mode ?? (turnOptions.toolPolicy === "read_only" ? "plan" : "do"),
            planApproved: turnOptions.planApproved,
            devMode: turnOptions.devMode,
            messageContext: this.withSkillContext(turnMessageContext),
            conversationMessages: messages,
            toolDescriptions: tools,
          });
        }
        const record: AssistantRecord = yield* this.requestOnce(conv, prompt.messages, prompt.tools ?? [], signal, prompt.system);
        if (record.meta.status === "complete") this.options.subAgents?.acknowledgeNotifications([...includedSubAgentNotifications]);
        const requestEndHooks = await this.runHook("request_end", {
          turn,
          iteration: iteration + 1,
          mode: turnOptions.mode ?? "do",
          status: record.meta.status,
          messageText: record.content,
        });
        this.addHookPrompts(turnMessageContext, requestEndHooks.prompts);
        stats.requests++;
        addUsage(stats.usage, record.meta.usage);

        if (record.meta.status !== "complete" || !record.toolCalls?.length) {
          this.pendingHookPrompts.push(...requestEndHooks.prompts);
          final = record;
          this.contextManager.recordUsage(prompt.messages, record.meta.usage?.inputTokens);
          if (historyChanged && record.meta.status === "complete") conv.setApiSnapshot([...messages, toChatMessage(record)]);
          if (record.meta.status === "complete" && !record.toolCalls?.length) {
            if (this.options.memoryStore) {
              this.apiRequestCount++;
              stats.requests++;
              yield { type: "api_request_start", count: this.apiRequestCount };
              this.options.memoryStore.updateAsync(this.provider, [...messages, toChatMessage(record)], (usage) => {
                conv.addAuxiliaryUsage(usage);
              });
            }
          }
          break;
        }
        this.contextManager.recordUsage(prompt.messages, record.meta.usage?.inputTokens);
        messages.push(toChatMessage(record));
        const { records, aborted } = yield* this.runToolCalls(
          conv,
          record,
          signal,
          turnOptions.confirm,
          turnOptions.toolPolicy,
          messages,
          turnMessageContext,
          turn,
          iteration + 1,
          turnOptions.mode ?? "do",
        );
        stats.toolCalls += records.length;
        messages.push(...records.map(toChatMessage));
        if (aborted) {
          final = this.closeTurn(conv, { kind: "aborted", message: "用户中断" });
          break;
        }
      }
    } catch (err) {
      final = this.closeTurn(conv, { kind: "unknown", message: err instanceof Error ? err.message : String(err) });
    }
    stats.durationMs = Date.now() - turnStart;
    const messageEndHooks = await this.runHook("message_end", { turn, messageRole: "assistant", messageText: final.content, status: final.meta.status });
    this.pendingHookPrompts.push(...messageEndHooks.prompts);
    const turnEndHooks = await this.runHook("turn_end", { turn, messageText: input, status: final.meta.status, mode: turnOptions.mode ?? "do" });
    this.pendingHookPrompts.push(...turnEndHooks.prompts);
    yield { type: "message_end", record: final, turn: stats };
  }

  private messageContext(extra?: PromptMessageContext): PromptMessageContext {
    const systemReminder = [extra?.systemReminder, this.resumeReminder].filter(Boolean).join("\n");
    this.resumeReminder = "";
    return {
      projectInstructions: [this.options.projectInstructions, extra?.projectInstructions].filter(Boolean).join("\n\n"),
      automaticMemory: [this.options.memoryStore?.loadIndex(), extra?.automaticMemory].filter(Boolean).join("\n\n"),
      activeSkills: extra?.activeSkills,
      systemReminder,
    };
  }

  private withSkillContext(context: PromptMessageContext): PromptMessageContext {
    return {
      ...context,
      skillCatalog: this.options.skills?.catalog(),
      activeSkills: [context.activeSkills, this.options.skills?.activeInstructions()].filter(Boolean).join("\n\n"),
    };
  }

  async compactHistory(): Promise<{ compacted: boolean; removedTokens: number; storedResults: number }> {
    const messages = this.conversation.apiHistory();
    const prepared = this.contextManager.prepareToolResults(messages);
    this.apiRequestCount++;
    const result = await this.contextManager.compact(prepared.messages, (prefix) => this.summarizeContext(prefix), true);
    if (result.compacted || prepared.storedResults) this.conversation.setApiSnapshot(result.messages);
    if (result.summaryUsage) this.conversation.addAuxiliaryUsage(result.summaryUsage);
    return { compacted: result.compacted, removedTokens: result.removedTokens, storedResults: prepared.storedResults };
  }

  async runSubAgent(request: SubAgentRequest, task: SubAgentTask, context: ToolContext): Promise<SubAgentRunResult> {
    const role = request.role ? this.options.subAgents?.getRole(request.role) : undefined;
    if (request.type === "defined" && !role) throw new Error(`未找到子 Agent 角色：${request.role ?? "（未指定）"}`);
    const worktree: WorktreeHandle | undefined = role?.isolation === "worktree"
      ? this.options.worktrees?.create(request.worktreeName ?? `${role.name}-${task.id}`)
      : undefined;
    if (role?.isolation === "worktree" && !worktree) throw new Error("Worktree 管理器未启用，无法执行隔离角色。");
    const childCwd = worktree?.path ?? this.cwd;
    const parentTools = this.options.tools?.list() ?? [];
    const denied = new Set(["Agent", "LoadSkill", "TeamLead", "TeamTasks", "TeamMailbox", ...(role?.denyTools ?? [])]);
    const allowed = role?.allowTools ? new Set(role.allowTools) : undefined;
    // 子 Agent 非交互运行，工具集从启动时就收窄到后台白名单，确保之后手动切后台不会扩大权限。
    const backgroundRestricted = true;
    const backgroundAllowed = role?.backgroundAllowTools ? new Set(role.backgroundAllowTools) : undefined;
    const childTools = parentTools.filter((tool) => {
      if (denied.has(tool.name) || (allowed && !allowed.has(tool.name))) return false;
      if (backgroundRestricted && (backgroundAllowed ? !backgroundAllowed.has(tool.name) : !tool.readOnly)) return false;
      return true;
    });
    const registry = new ToolRegistry();
    for (const tool of childTools) registry.register(tool);
    const permissions = new PermissionSystem(childCwd, registry.names());
    const configuredMode = role?.permissionMode ?? "default";
    const mode = configuredMode === "inherit"
      ? this.options.permissions instanceof PermissionSystem ? this.options.permissions.mode : "default"
      : configuredMode;
    permissions.setMode(mode, "session");
    const inheritedModel = this.options.model ?? this.options.skills?.activeModel() ?? this.provider.model;
    const model = this.options.subAgents?.resolveModel(role, inheritedModel, this.provider.name) ?? inheritedModel;
    const systemPrompt = request.type === "defined"
      ? `${this.systemPrompt}\n\n子 Agent 角色：${role!.name}\n${role!.prompt}`
      : role
        ? `${this.systemPrompt}\n\nFork 子 Agent 补充角色：${role.name}\n${role.prompt}`
        : this.systemPrompt;
    const home = process.env.HOME ?? "";
    const worktreeMemoryIndex = worktree
      ? new MemoryStoreImpl(path.join(home, ".licode", "memory"), path.join(childCwd, ".licode", "memory")).loadIndex()
      : undefined;
    const projectInstructions = worktree ? loadProjectInstructions(childCwd, home) : this.options.projectInstructions;
    const child = new Agent(this.provider, systemPrompt, {
      cwd: childCwd,
      tools: registry,
      permissions,
      maxToolIterations: role?.maxTurns ?? 12,
      model,
      hooks: this.options.hooks,
      subAgents: this.options.subAgents,
      projectInstructions,
      initialHistory: request.type === "fork" ? selectRecentHistory(context.history ?? [], Number.MAX_SAFE_INTEGER) : undefined,
    });
    const isolationNote = worktree
      ? `工作目录已隔离到 Git Worktree：${childCwd}（${worktree.restored ? "恢复既有目录" : "新建分支"}）。所有文件路径和命令都必须使用此工作目录；不要访问父目录。`
      : "";
    const prompt = [
      request.type === "defined"
        ? `子任务：\n${request.prompt}\n\n遵守角色定义完成任务，直接给出结果、关键依据与未完成事项。`
        : `Fork 子任务：\n${request.prompt}\n\n基于继承的对话历史独立完成任务，直接给出结果、关键依据与未完成事项。`,
      isolationNote,
    ].filter(Boolean).join("\n\n");
    const childController = new AbortController();
    const relayAbort = () => { if (!task.background) childController.abort(); };
    if (context.signal.aborted) relayAbort();
    context.signal.addEventListener("abort", relayAbort);
    let final: AssistantRecord | undefined;
    let runError: unknown;
    let worktreeFinish: WorktreeFinish | undefined;
    try {
      for await (const event of child.runTurn(prompt, childController.signal, {
        mode: "do",
        toolPolicy: "all",
        messageContext: {
          activeSkills: this.options.skills?.activeInstructions(),
          automaticMemory: worktreeMemoryIndex ?? this.options.memoryStore?.loadIndex(),
          ...(isolationNote ? { systemReminder: isolationNote } : {}),
        },
      })) {
        if (event.type === "message_end") final = event.record;
      }
    } catch (error) {
      runError = error;
    } finally {
      context.signal.removeEventListener("abort", relayAbort);
      await child.endSession("exit");
      if (worktree) worktreeFinish = this.options.worktrees?.finish(worktree);
    }
    if (runError || !final || final.meta.status !== "complete") {
      const reason = runError instanceof Error ? runError.message : final?.meta.error?.message ?? "没有生成完成结果";
      throw new Error([reason, worktreeFinish?.reason, worktreeFinish?.preserved ? `保留路径：${childCwd}` : ""].filter(Boolean).join("\n"));
    }
    const totals = child.usageTotals();
    return {
      result: [final.content.trim() || "子 Agent 已完成，但没有输出文本。", worktreeFinish?.reason, worktreeFinish?.preserved ? `Worktree 路径：${childCwd}` : ""].filter(Boolean).join("\n\n"),
      usage: { inputTokens: totals.inputTokens, outputTokens: totals.outputTokens, apiCalls: child.apiCalls },
    };
  }

  private async runIsolatedSkill(skill: SkillDefinition, args: string, context: ToolContext): Promise<string> {
    const toolRegistry = new ToolRegistry();
    const allowed = skill.allowedTools ? new Set(skill.allowedTools) : null;
    for (const tool of this.options.tools?.list() ?? []) {
      if (tool.name === "LoadSkill" || (allowed && !allowed.has(tool.name))) continue;
      toolRegistry.register(tool);
    }
    const child = new Agent(this.provider, this.systemPrompt, {
      cwd: this.cwd,
      tools: toolRegistry,
      permissions: this.options.permissions,
      maxToolIterations: this.options.maxToolIterations,
      model: skill.model,
      skills: this.options.skills,
      initialHistory: selectRecentHistory(context.history ?? [], skill.history),
    });
    let final: AssistantRecord | undefined;
    const instruction = [
      `请按以下 Skill 执行：${skill.name}`,
      this.options.skills?.activeInstructions() || skill.body,
      `用户输入：${args || "（无）"}`,
      "完成工作后给出简洁结果摘要。",
    ].join("\n\n");
    for await (const event of child.runTurn(instruction, context.signal, {
      mode: "do",
      toolPolicy: "all",
      confirm: async (request) => (await context.confirm?.({
        toolName: request.toolName,
        inputSummary: request.inputSummary,
        preview: request.preview,
        destructive: request.destructive,
      })) ? "allow" : "deny",
    })) {
      if (event.type === "message_end") final = event.record;
    }
    const childUsage = child.usageTotals();
    this.apiRequestCount += child.apiCalls;
    this.conversation.addAuxiliaryUsage({
      inputTokens: childUsage.inputTokens,
      outputTokens: childUsage.outputTokens,
      cacheReadTokens: childUsage.cacheReadTokens,
      reasoningTokens: childUsage.reasoningTokens,
    });
    const output = final?.content.trim() || "独立 Skill 对话未生成最终文本。";
    const summary = await this.summarizeSkillOutput(skill, output);
    return summary || output;
  }

  private async summarizeSkillOutput(skill: SkillDefinition, output: string): Promise<string> {
    this.apiRequestCount++;
    let text = "";
    let usage: TokenUsage | undefined;
    for await (const event of this.provider.stream({
      model: skill.model,
      system: "用中文把独立 Skill 的执行结果压缩成面向用户的简洁摘要。保留完成情况、关键产物和未解决问题。不要调用工具，只输出摘要。",
      messages: [{ role: "user", content: output }],
      tools: [],
    })) {
      if (event.type === "text") text += event.text;
      else if (event.type === "done") {
        text = event.message.content || text;
        usage = event.usage;
      } else if (event.type === "error") throw event.error;
    }
    this.conversation.addAuxiliaryUsage(usage);
    return text.trim();
  }

  private async summarizeContext(messages: ChatMessage[]): Promise<{ summary: string; usage?: TokenUsage }> {
    const system = [
      "你是对话历史摘要器。禁止调用工具；本请求没有提供工具。",
      "先在内部形成分析草稿，再按固定结构输出最终摘要。分析草稿仅供内部整理，不得输出或保存。",
      "只保留可由历史直接支持的信息，不得补充猜测。用户原始目标与明确约束应尽量保留原意。",
      "严格按以下标题输出：用户目标与约束、已做决定、已完成工作、当前状态、重要文件与事实、待办事项。",
      "没有内容的部分写“无”。只输出摘要正文。",
    ].join("\n");
    let summary = "";
    let usage: TokenUsage | undefined;
    for await (const event of this.provider.stream({ system, messages, tools: [], model: this.options.model })) {
      if (event.type === "text") summary += event.text;
      else if (event.type === "done") {
        summary = event.message.content || summary;
        usage = event.usage;
      } else if (event.type === "error") throw event.error;
    }
    return { summary, usage };
  }

  private get cwd(): string {
    return this.options.cwd ?? process.cwd();
  }

  private newMeta(conv: Conversation, startMs: number): AssistantMeta {
    return {
      id: newId("msg"),
      conversationId: conv.id,
      createdAt: toIso(startMs),
      status: "streaming",
      provider: this.provider.name,
      model: this.options.model ?? this.options.skills?.activeModel() ?? this.provider.model,
    };
  }

  /** 以 error 结束本轮（工具循环超限、在工具阶段中断）：写一条没有内容的 assistant 记录作为本轮终态 */
  private closeTurn(conv: Conversation, error: MessageError): AssistantRecord {
    const now = Date.now();
    const record: AssistantRecord = {
      role: "assistant",
      content: "",
      meta: { ...this.newMeta(conv, now), status: "error", error, completedAt: toIso(now), durationMs: 0 },
    };
    conv.add(record);
    return record;
  }

  /** 一次模型请求：转发流式事件，返回写入会话的 assistant 记录 */
  private async *requestOnce(
    conv: Conversation,
    messages: ChatMessage[],
    tools: ToolDefinition[],
    signal: AbortSignal | undefined,
    systemPrompt: string,
  ): AsyncGenerator<AgentEvent, AssistantRecord> {
    const startMs = Date.now();
    let firstTokenMs: number | undefined;
    let content = "";
    let reasoning = "";
    const base = this.newMeta(conv, startMs);

    const finish = (patch: { content?: string; raw?: AssistantRecord["raw"]; toolCalls?: ToolCall[]; meta: Partial<AssistantMeta> }) => {
      const endMs = Date.now();
      const record: AssistantRecord = {
        role: "assistant",
        content: patch.content ?? content,
        reasoning: reasoning || undefined,
        raw: patch.raw,
        ...(patch.toolCalls?.length ? { toolCalls: patch.toolCalls } : {}),
        meta: {
          ...base,
          ...patch.meta,
          firstTokenAt: firstTokenMs !== undefined ? toIso(firstTokenMs) : undefined,
          completedAt: toIso(endMs),
          durationMs: endMs - startMs,
        },
      };
      conv.add(record);
      return record;
    };
    const fail = (error: MessageError) => finish({ meta: { status: "error", error } });

    try {
      this.apiRequestCount++;
      yield { type: "api_request_start", count: this.apiRequestCount };
      for await (const event of this.provider.stream({
        system: systemPrompt,
        messages,
        tools,
        signal,
        model: this.options.model ?? this.options.skills?.activeModel(),
      })) {
        switch (event.type) {
          case "reasoning":
            firstTokenMs ??= Date.now();
            reasoning += event.text;
            yield event;
            break;
          case "text":
            firstTokenMs ??= Date.now();
            content += event.text;
            yield event;
            break;
          case "tool_call_start":
            firstTokenMs ??= Date.now();
            yield event;
            break;
          case "done":
            return finish({
              content: event.message.content,
              raw: event.message.raw,
              toolCalls: event.message.toolCalls,
              meta: {
                status: "complete",
                finishReason: event.finishReason,
                usage: event.usage,
                providerMessageId: event.providerMessageId,
              },
            });
          case "error":
            return fail(signal?.aborted ? { kind: "aborted", message: "用户中断" } : { kind: "api", message: event.error.message });
        }
      }
      return fail({ kind: "unknown", message: "响应流意外结束" });
    } catch (err) {
      return fail({ kind: "unknown", message: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * 执行一次回复里的全部工具调用（spec 005 R9 / R9a–c / R12 / R13）。
   * 顺序：① 格式校验 → ② 业务校验 → ③ 确认（非只读）→ ④ 执行。
   * 相邻的 concurrencySafe 调用组成一组：组内先逐个确认，再并发执行；组与组之间按顺序执行。
   * 结果按原调用顺序写入会话，tool_use 和结果始终一一对应。
   */
  private async *runToolCalls(
    conv: Conversation,
    assistant: AssistantRecord,
    signal: AbortSignal | undefined,
    confirm: TurnOptions["confirm"],
    toolPolicy: TurnOptions["toolPolicy"],
    history: ChatMessage[],
    messageContext: PromptMessageContext,
    turn: number,
    iteration: number,
    mode: string,
  ): AsyncGenerator<AgentEvent, { records: ToolRecord[]; aborted: boolean }> {
    const calls = assistant.toolCalls ?? [];
    for (const call of calls) {
      this.options.debugProvider?.logToolEvent("call", {
        toolCallId: call.id,
        toolName: call.name,
        input: call.input,
        inputError: call.inputError,
        conversationId: conv.id,
        turn,
        iteration,
      });
    }
    const total = calls.length;
    const results: ToolRecord[] = new Array(total);
    const context: ToolContext = {
      cwd: this.cwd,
      conversationId: conv.id,
      workspaceDirs: this.workspaceDirs,
      signal: signal ?? new AbortController().signal,
      history,
      readOnlyMode: toolPolicy === "read_only",
      confirm: async (request: { toolName: string; inputSummary: string; preview: string; destructive: boolean }) => {
        if (!confirm) return false;
        const decision = await confirm({
          toolCallId: newId("msg"),
          toolName: request.toolName,
          inputSummary: request.inputSummary,
          preview: request.preview,
          destructive: request.destructive,
          alwaysAllow: null,
        });
        return decision === "allow" || decision === "always" || decision === "session" || decision === "permanent";
      },
    };
    let aborted = signal?.aborted ?? false;

    // ①② 一次性完成（validateFn 是纯函数，提前做不影响结果）
    const truncated = assistant.meta.finishReason === "length";
    const prepared: PreparedCall[] = calls.map((call) => {
      if (truncated) return { call, error: "回复达到 max_tokens 被截断，工具参数可能不完整，未执行。请重新调用。" };
      const tool = this.options.tools?.get(call.name);
      if (!tool) {
        const names = this.options.tools?.names().join("、") || "（无）";
        return { call, error: `未知工具 ${call.name}。可用工具：${names}` };
      }
      if (call.inputError) return { call, tool, error: `${call.inputError}。请重新调用并提供合法的 JSON 参数。` };
      const parsed = tool.parse(call.input);
      if (!parsed.ok) return { call, tool, error: parsed.error };
      if (toolPolicy === "read_only" && !tool.readOnly) {
        return { call, tool, input: parsed.input, error: "当前处于计划模式，只能使用只读工具；没有执行任何修改或命令。请继续输出计划，并等待用户批准。" };
      }
      if (this.options.skills && !this.options.skills.isToolAllowed(call.name)) {
        return { call, tool, error: `当前激活的 Skill 白名单不允许调用 ${call.name}。请使用白名单内工具或加载对应 Skill。` };
      }
      if (tool.name === "Bash" && typeof (parsed.input as { command?: unknown }).command === "string") {
        const command = (parsed.input as { command: string }).command;
        const blocked = getHardBlockedCommand(command);
        if (blocked) {
          return {
            call,
            tool,
            input: parsed.input,
            error: `权限系统硬黑名单已拒绝 Bash 命令：${command}（${blocked}）。这项拦截不可配置或授权放行；不要重试此命令或绕过黑名单，可继续用只读工具寻找安全替代方案。`,
            denied: true,
          };
        }
      }
      const workspacePath = tool.workspacePath(parsed.input, { cwd: this.cwd }) ?? undefined;
      const inWorkspace = !workspacePath || isPathWithinRoots(workspacePath, this.workspaceDirs);
      const invalid = inWorkspace ? tool.validate(parsed.input, { cwd: this.cwd, workspaceDirs: this.workspaceDirs }) : null;
      return {
        call,
        tool,
        input: parsed.input,
        ...(workspacePath && !inWorkspace ? { workspacePath } : {}),
        ...(invalid ? { error: invalid } : {}),
      };
    });

    // 分组：相邻的可并发调用合成一组
    const canBatch = (p: PreparedCall) => !p.error && !!p.tool && p.tool.isConcurrencySafe(p.input);
    const batches: number[][] = [];
    prepared.forEach((p, i) => {
      const last = batches.at(-1);
      if (last && canBatch(p) && canBatch(prepared[last[0]!]!)) last.push(i);
      else batches.push([i]);
    });

    const makeRecord = (
      i: number,
      startMs: number,
      result: { content: string; isError: boolean; summary?: string },
      extra: { status?: "complete" | "error"; denied?: boolean; error?: MessageError; autoAllowedBy?: string; executed?: boolean } = {},
    ): ToolRecord => {
      const p = prepared[i]!;
      const endMs = Date.now();
      this.options.debugProvider?.logToolEvent("result", {
        toolCallId: p.call.id,
        toolName: p.call.name,
        input: p.call.input,
        result: result.content,
        isError: result.isError,
        executed: extra.executed ?? false,
        startedAt: toIso(startMs),
        completedAt: toIso(endMs),
        conversationId: conv.id,
        turn,
        iteration,
      });
      return {
        role: "tool",
        content: result.content,
        toolCallId: p.call.id,
        toolName: p.call.name,
        input: p.call.input,
        inputSummary: p.tool && p.input !== undefined ? p.tool.summarizeInput(p.input) : "",
        resultSummary: result.summary,
        isError: result.isError,
        ...(extra.denied ? { denied: true } : {}),
        ...(extra.autoAllowedBy ? { autoAllowedBy: extra.autoAllowedBy } : {}),
        meta: {
          id: newId("msg"),
          conversationId: conv.id,
          createdAt: toIso(startMs),
          status: extra.status ?? "complete",
          ...(extra.error ? { error: extra.error } : {}),
          completedAt: toIso(endMs),
          durationMs: endMs - startMs,
        },
      };
    };
    const abortedRecord = (i: number, executed: boolean) =>
      makeRecord(
        i,
        Date.now(),
        { content: executed ? "已被用户中断" : "已被用户中断，未执行", isError: true, summary: "已中断" },
        { status: "error", error: { kind: "aborted", message: "用户中断" } },
      );

    /** 被“总是允许”规则自动放行的调用 → 命中的规则键 */
    const autoAllowed = new Map<number, string>();
    const grantedRoots = new Map<number, string>();
    for (const batch of batches) {
      const runnable: number[] = [];
      for (const i of batch) {
        if (aborted || signal?.aborted) {
          aborted = true;
          results[i] = abortedRecord(i, false);
          yield { type: "tool_exec_end", record: results[i] };
          continue;
        }
        const p = prepared[i]!;
        if (p.error || !p.tool) {
          results[i] = makeRecord(i, Date.now(), { content: p.error ?? "未知错误", isError: true, summary: p.denied ? "黑名单拦截" : "未执行" }, { denied: p.denied });
          yield { type: "tool_exec_end", record: results[i] };
          continue;
        }
        const beforeHooks = await this.runHook("tool_before", {
          turn,
          iteration,
          mode,
          toolName: p.tool.name,
          toolInput: p.input,
        });
        this.addHookPrompts(messageContext, beforeHooks.prompts);
        if (beforeHooks.blocked) {
          results[i] = makeRecord(i, Date.now(), {
            content: `Hook 已拦截 ${p.tool.name}：${beforeHooks.blocked}。该调用未执行，请根据此原因调整方案。`,
            isError: true,
            summary: "Hook 拦截",
          }, { denied: true });
          yield { type: "tool_exec_end", record: results[i] };
          continue;
        }
        if (p.workspacePath && p.tool && p.input !== undefined && !isPathWithinRoots(p.workspacePath, this.workspaceDirs)) {
          const root = workspaceRootFor(realPathFor(p.workspacePath));
          const decision = confirm
            ? await confirm({
                toolCallId: p.call.id,
                toolName: "AddWorkspaceDirectory",
                inputSummary: root,
                preview: `目录：${root}\n授权范围：此目录及其子目录\n有效期：当前对话（/clear 后移除）`,
                destructive: false,
                alwaysAllow: null,
              })
            : "deny";
          if (decision === "abort" || signal?.aborted) {
            aborted = true;
            results[i] = abortedRecord(i, false);
            yield { type: "tool_exec_end", record: results[i] };
            continue;
          }
          if (decision !== "allow" && decision !== "always") {
            results[i] = makeRecord(i, Date.now(), {
              content: `用户拒绝将目录加入本轮工作目录：${root}，因此没有执行工具。`, isError: true, summary: "未授权目录",
            }, { denied: true });
            yield { type: "tool_exec_end", record: results[i] };
            continue;
          }
          this.workspaceDirs.push(root);
          grantedRoots.set(i, root);
          p.error = p.tool.validate(p.input, { cwd: this.cwd, workspaceDirs: this.workspaceDirs }) ?? undefined;
        }
        if (this.options.skills && !this.options.skills.isToolAllowed(p.call.name)) {
          results[i] = makeRecord(i, Date.now(), { content: `当前激活的 Skill 白名单不允许调用 ${p.call.name}；该调用未执行。`, isError: true, summary: "白名单拒绝" }, { denied: true });
          yield { type: "tool_exec_end", record: results[i] };
          continue;
        }
        const permissionSystem = this.options.permissions instanceof PermissionSystem ? this.options.permissions : undefined;
        if (permissionSystem) {
          const outcome = permissionSystem.evaluate(p.tool.name, p.input, this.cwd, p.tool.readOnly, p.workspacePath ? realPathFor(p.workspacePath) : undefined);
          if (outcome.decision === "deny") {
            results[i] = makeRecord(i, Date.now(), { content: `权限规则拒绝执行：${outcome.rule?.match ?? p.tool.name}。`, isError: true, summary: "规则拒绝" }, { denied: true });
            yield { type: "tool_exec_end", record: results[i] };
            continue;
          }
          if (outcome.decision === "allow") {
            autoAllowed.set(i, outcome.rule?.match ?? `mode:${outcome.mode}`);
            runnable.push(i);
            continue;
          }
          const decision: ConfirmDecision = confirm
            ? await confirm({ toolCallId: p.call.id, toolName: p.tool.name, inputSummary: p.tool.summarizeInput(p.input), preview: p.tool.previewInput(p.input), destructive: p.tool.destructive, alwaysAllow: null, permissionChoices: true })
            : "deny";
          if (decision === "abort" || signal?.aborted) {
            aborted = true;
            results[i] = abortedRecord(i, false);
            yield { type: "tool_exec_end", record: results[i] };
            continue;
          }
          if (decision === "deny") {
            results[i] = makeRecord(i, Date.now(), { content: "用户拒绝执行这次调用。请根据用户的意图调整方案，或者询问用户。", isError: true, summary: "已拒绝" }, { denied: true });
            yield { type: "tool_exec_end", record: results[i] };
            continue;
          }
          if (decision === "session" || decision === "permanent" || decision === "always") {
            const match = permissionSystem.exactRuleFor(p.tool.name, p.input, this.cwd);
            if (decision === "session" || decision === "always") permissionSystem.addSessionRule(match);
            else {
              const { persisted } = permissionSystem.addPermanentRule(match);
              if (!persisted) permissionSystem.addSessionRule(match);
              yield { type: "permission_rule_added", key: match, label: match, persisted };
            }
            autoAllowed.set(i, match);
          }
        } else if (!p.tool.readOnly) {
          // ③ 确认。先查“总是允许”规则（spec 006）：命中则跳过确认；①② 已经在前面完成，规则不能绕过校验（R3）
          const permission = p.tool.permissionKey(p.input, { cwd: this.cwd });
          const store = this.options.permissions;
          const legacyStore = store instanceof PermissionStore ? store : undefined;
          if (permission && legacyStore?.match(permission.key)) {
            autoAllowed.set(i, permission.key);
            runnable.push(i);
            continue;
          }
          // 逐个询问（R9c）；没有确认回调时一律拒绝
          const decision: ConfirmDecision = confirm
          ? await confirm({
                toolCallId: p.call.id,
                toolName: p.tool.name,
                inputSummary: p.tool.summarizeInput(p.input),
                preview: p.tool.previewInput(p.input),
                destructive: p.tool.destructive,
                alwaysAllow: legacyStore ? permission : null,
              })
            : "deny";
          if (decision === "always" && permission && legacyStore) {
            const { persisted } = legacyStore.add(permission.key, conv.id);
            this.log?.write("permission_rule_added", { key: permission.key, persisted });
            yield { type: "permission_rule_added", key: permission.key, label: permission.label, persisted };
          }
          if (decision === "abort" || signal?.aborted) {
            aborted = true;
            results[i] = abortedRecord(i, false);
            yield { type: "tool_exec_end", record: results[i] };
            continue;
          }
          if (decision === "deny") {
            results[i] = makeRecord(
              i,
              Date.now(),
              { content: "用户拒绝执行这次调用。请根据用户的意图调整方案，或者询问用户。", isError: true, summary: "已拒绝" },
              { denied: true },
            );
            yield { type: "tool_exec_end", record: results[i] };
            continue;
          }
        }
        runnable.push(i);
      }
      if (!runnable.length) continue;
      if (aborted) {
        for (const i of runnable) {
          results[i] = abortedRecord(i, false);
          yield { type: "tool_exec_end", record: results[i] };
        }
        continue;
      }

      // ④ 执行：组内并发
      yield {
        type: "tool_exec_start",
        calls: runnable.map((i) => ({
          id: prepared[i]!.call.id,
          name: prepared[i]!.call.name,
          inputSummary: prepared[i]!.tool!.summarizeInput(prepared[i]!.input),
          autoAllowedBy: autoAllowed.get(i),
        })),
        from: runnable[0]! + 1,
        to: runnable.at(-1)! + 1,
        total,
      };
      const outputs = await Promise.all(
        runnable.map(async (i) => {
          const startMs = Date.now();
          const current = prepared[i]!;
          const validationError = this.options.permissions instanceof PermissionSystem
            ? current.tool!.validate(current.input, { cwd: this.cwd, workspaceDirs: this.workspaceDirs })
            : null;
          if (validationError) {
            return { i, startMs, result: { content: `执行前路径/参数复核未通过：${validationError}`, isError: true, summary: "权限复核失败" }, executed: false };
          }
          this.options.debugProvider?.logToolEvent("execution_start", {
            toolCallId: current.call.id,
            toolName: current.call.name,
            input: current.call.input,
            conversationId: conv.id,
            turn,
            iteration,
          });
          try {
            const result = await current.tool!.execute(context, current.input);
            return { i, startMs, result, executed: true };
          } catch (error) {
            this.options.debugProvider?.logToolEvent("result", {
              toolCallId: current.call.id,
              toolName: current.call.name,
              input: current.call.input,
              result: error instanceof Error ? error.stack ?? error.message : String(error),
              isError: true,
              executed: true,
              startedAt: toIso(startMs),
              completedAt: new Date().toISOString(),
              conversationId: conv.id,
              turn,
              iteration,
            });
            throw error;
          }
        }),
      );
      const interrupted = signal?.aborted ?? false;
      for (const { i, startMs, result, executed } of outputs) {
        const root = grantedRoots.get(i);
        if (root) result.content = `已将目录加入本轮工作目录：${root}\n\n${result.content}`;
        results[i] = interrupted
          ? makeRecord(i, startMs, { content: result.content, isError: true, summary: "已中断" }, { status: "error", error: { kind: "aborted", message: "用户中断" } })
          : makeRecord(i, startMs, { content: result.content, isError: !!result.isError, summary: result.summary }, { autoAllowedBy: autoAllowed.get(i), executed });
        yield { type: "tool_exec_end", record: results[i] };
      }
      if (interrupted) aborted = true;
    }

    // 按原调用顺序写入会话（同时写入会话日志）
    for (const r of results) {
      const afterHooks = await this.runHook("tool_after", {
        turn,
        iteration,
        mode,
        toolName: r.toolName,
        toolInput: r.input,
        toolOutput: r.content,
        status: r.meta.status,
      });
      this.addHookPrompts(messageContext, afterHooks.prompts);
      conv.add(r);
    }
    return { records: results, aborted };
  }
}

function selectRecentHistory(messages: ChatMessage[], turns: number): ChatMessage[] {
  if (turns <= 0) return [];
  const history = [...messages];
  let dangling = -1;
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!;
    if (message.role === "assistant" && message.toolCalls?.length) {
      dangling = index;
      break;
    }
  }
  if (dangling >= 0 && history.slice(dangling + 1).every((message) => message.role !== "tool")) history.splice(dangling);
  const starts: number[] = [];
  history.forEach((message, index) => { if (message.role === "user") starts.push(index); });
  const start = starts[Math.max(0, starts.length - turns)] ?? history.length;
  return history.slice(start);
}

function toChatMessage(record: AssistantRecord | ToolRecord): ChatMessage {
  return record.role === "assistant"
    ? {
        role: "assistant",
        content: record.content,
        ...(record.toolCalls?.length ? { toolCalls: record.toolCalls } : {}),
        ...(record.raw ? { raw: record.raw } : {}),
      }
    : { role: "tool", toolCallId: record.toolCallId, name: record.toolName, content: record.content, isError: record.isError };
}

function addUsage(total: TokenUsage, u?: TokenUsage) {
  if (!u) return;
  total.inputTokens += u.inputTokens;
  total.outputTokens += u.outputTokens;
  if (u.cacheReadTokens !== undefined) total.cacheReadTokens = (total.cacheReadTokens ?? 0) + u.cacheReadTokens;
  if (u.reasoningTokens !== undefined) total.reasoningTokens = (total.reasoningTokens ?? 0) + u.reasoningTokens;
}
