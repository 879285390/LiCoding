import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { parse as parseYaml } from "yaml";

export type SubAgentPermissionMode = "inherit" | "strict" | "default" | "allow";
export type SubAgentIsolation = "none" | "worktree";

export interface SubAgentRole {
  name: string;
  description: string;
  allowTools?: string[];
  denyTools: string[];
  backgroundAllowTools?: string[];
  model?: string;
  maxTurns: number;
  permissionMode: SubAgentPermissionMode;
  isolation: SubAgentIsolation;
  prompt: string;
  source: string;
}

export type SubAgentTaskStatus = "running" | "completed" | "failed";

export interface SubAgentTask {
  id: string;
  conversationId?: string;
  kind: "defined" | "fork";
  role?: string;
  prompt: string;
  status: SubAgentTaskStatus;
  background: boolean;
  startedAt: number;
  finishedAt?: number;
  result?: string;
  error?: string;
  usage?: { inputTokens: number; outputTokens: number; apiCalls: number };
}

export interface SubAgentRunResult {
  result: string;
  usage: { inputTokens: number; outputTokens: number; apiCalls: number };
}

export interface SubAgentRequest {
  conversationId?: string;
  type: "defined" | "fork";
  role?: string;
  prompt: string;
  execution: "foreground" | "background" | "auto";
  backgroundAfterSeconds: number;
  worktreeName?: string;
}

const MODEL_ALIASES: Record<string, string> = {
  haiku: "claude-haiku-4-5",
  sonnet: "claude-sonnet-5",
  opus: "claude-opus-5",
};

export class SubAgentConfigError extends Error {
  constructor(errors: string[]) {
    super(`子 Agent 角色配置校验失败：\n${errors.map((error) => `- ${error}`).join("\n")}`);
  }
}

export class SubAgentManager {
  private readonly roles = new Map<string, SubAgentRole>();
  private readonly tasks = new Map<string, SubAgentTask>();
  private readonly notifications = new Map<string, string>();
  private readonly promotionSignals = new Map<string, () => void>();
  private activeForegroundId?: string;

  constructor(rootsLowToHigh: string[]) {
    const errors: string[] = [];
    for (const root of rootsLowToHigh) {
      if (!fs.existsSync(root)) continue;
      for (const file of findRoleFiles(root)) {
        try {
          const role = parseRole(file);
          this.roles.set(role.name.toLowerCase(), role);
        } catch (error) {
          errors.push(`${file}: ${(error as Error).message}`);
        }
      }
    }
    if (errors.length) throw new SubAgentConfigError(errors);
  }

  listRoles(): SubAgentRole[] {
    return [...this.roles.values()];
  }

  getRole(name: string): SubAgentRole | undefined {
    return this.roles.get(name.toLowerCase());
  }

  validateTools(toolNames: string[]): void {
    const known = new Set(toolNames);
    const errors: string[] = [];
    for (const role of this.roles.values()) {
      for (const name of [...(role.allowTools ?? []), ...role.denyTools, ...(role.backgroundAllowTools ?? [])]) {
        if (!known.has(name)) errors.push(`${role.source} (${role.name}): 未知工具 ${name}`);
      }
    }
    if (errors.length) throw new SubAgentConfigError(errors);
  }

  resolveModel(role: SubAgentRole | undefined, inherited: string, provider: string): string {
    if (!role?.model || role.model === "inherit") return inherited;
    const alias = role.model.toLowerCase();
    if (alias in MODEL_ALIASES) {
      if (provider !== "anthropic") throw new Error(`角色 ${role.name} 使用 ${alias} 别名，但当前 Provider 是 ${provider}；请改用当前 Provider 支持的模型 ID。`);
      return MODEL_ALIASES[alias]!;
    }
    return role.model;
  }

  createTask(request: SubAgentRequest, forceBackground: boolean): SubAgentTask {
    const task: SubAgentTask = {
      id: randomUUID().slice(0, 8),
      ...(request.conversationId ? { conversationId: request.conversationId } : {}),
      kind: request.type,
      ...(request.role ? { role: request.role } : {}),
      prompt: request.prompt,
      status: "running",
      background: forceBackground || request.execution === "background",
      startedAt: Date.now(),
    };
    this.tasks.set(task.id, task);
    return task;
  }

  finishTask(id: string, result: SubAgentRunResult): void {
    const task = this.tasks.get(id);
    if (!task) return;
    task.status = "completed";
    task.result = result.result;
    task.usage = result.usage;
    task.finishedAt = Date.now();
    this.promotionSignals.delete(id);
    if (this.activeForegroundId === id) this.activeForegroundId = undefined;
    if (task.background) this.notifications.set(task.id, formatTaskNotification(task));
  }

  failTask(id: string, error: unknown): void {
    const task = this.tasks.get(id);
    if (!task) return;
    task.status = "failed";
    task.error = error instanceof Error ? error.message : String(error);
    task.finishedAt = Date.now();
    this.promotionSignals.delete(id);
    if (this.activeForegroundId === id) this.activeForegroundId = undefined;
    if (task.background) this.notifications.set(task.id, formatTaskNotification(task));
  }

  async start(
    request: SubAgentRequest,
    run: (request: SubAgentRequest, task: SubAgentTask) => Promise<SubAgentRunResult>,
  ): Promise<{ content: string; summary: string; isError?: boolean }> {
    const task = this.createTask(request, request.type === "fork");
    let notifyPromotion!: () => void;
    const promoted = new Promise<void>((resolve) => { notifyPromotion = resolve; });
    this.promotionSignals.set(task.id, notifyPromotion);
    if (!task.background) this.activeForegroundId = task.id;
    const completion = run(request, task).then(
      (result) => { this.finishTask(task.id, result); return result; },
      (error) => { this.failTask(task.id, error); throw error; },
    );
    if (task.background) {
      this.promotionSignals.delete(task.id);
      void completion.catch(() => {});
      return { content: `子 Agent 已在后台启动，任务 ID：${task.id}。完成后会自动注入主对话；可用 /agents 查看状态。`, summary: `后台任务 ${task.id}` };
    }
    if (request.execution === "foreground") {
      const outcome = await Promise.race([
        completion.then((result) => ({ kind: "done" as const, result }), (error: unknown) => ({ kind: "failed" as const, error })),
        promoted.then(() => ({ kind: "background" as const })),
      ]);
      if (outcome.kind === "background") {
        void completion.catch(() => {});
        return { content: `子 Agent ${task.id} 已手动转入后台。完成后会自动注入主对话；可用 /agents 查看状态。`, summary: `任务 ${task.id} 转入后台` };
      }
      if (outcome.kind === "failed") return { content: `子 Agent ${task.id} 失败：${(outcome.error as Error).message}`, summary: `子 Agent ${task.id} 失败`, isError: true };
      return { content: outcome.result.result, summary: `子 Agent ${task.id} 完成` };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), request.backgroundAfterSeconds * 1000);
    });
    const outcome = await Promise.race([
      completion.then((result) => ({ kind: "done" as const, result }), (error: unknown) => ({ kind: "failed" as const, error })),
      timeout.then(() => ({ kind: "background" as const })),
      promoted.then(() => ({ kind: "manual" as const })),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome.kind === "done") return { content: outcome.result.result, summary: `子 Agent ${task.id} 完成` };
    if (outcome.kind === "failed") return { content: `子 Agent ${task.id} 失败：${(outcome.error as Error).message}`, summary: `子 Agent ${task.id} 失败`, isError: true };
    if (task.status === "completed") {
      this.acknowledgeNotifications([task.id]);
      return { content: task.result ?? "子 Agent 已完成。", summary: `子 Agent ${task.id} 完成` };
    }
    if (task.status === "failed") {
      this.acknowledgeNotifications([task.id]);
      return { content: `子 Agent ${task.id} 失败：${task.error ?? "未知错误"}`, summary: `子 Agent ${task.id} 失败`, isError: true };
    }
    if (outcome.kind === "background") this.promoteToBackground(task.id);
    void completion.catch(() => {});
    return { content: outcome.kind === "manual"
      ? `子 Agent ${task.id} 已手动转入后台。完成后会自动注入主对话；可用 /agents 查看状态。`
      : `子 Agent ${task.id} 执行超过 ${request.backgroundAfterSeconds} 秒，已转入后台。完成后会自动注入主对话；可用 /agents 查看状态。`, summary: `任务 ${task.id} 转入后台` };
  }

  promoteToBackground(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.status !== "running") return false;
    task.background = true;
    this.promotionSignals.get(id)?.();
    if (this.activeForegroundId === id) this.activeForegroundId = undefined;
    return true;
  }

  promoteActiveToBackground(): boolean {
    return this.activeForegroundId ? this.promoteToBackground(this.activeForegroundId) : false;
  }

  hasActiveForegroundTask(): boolean {
    return !!this.activeForegroundId && this.tasks.get(this.activeForegroundId)?.status === "running";
  }

  pendingNotifications(conversationId?: string): { id: string; text: string }[] {
    return [...this.notifications]
      .filter(([id]) => !conversationId || this.tasks.get(id)?.conversationId === conversationId)
      .map(([id, text]) => ({ id, text }));
  }

  acknowledgeNotifications(ids: string[]): void {
    for (const id of ids) this.notifications.delete(id);
  }

  describeTasks(): string {
    const tasks = [...this.tasks.values()].sort((a, b) => b.startedAt - a.startedAt);
    if (!tasks.length) return "当前没有子 Agent 任务。";
    return tasks.map((task) => {
      const elapsed = Math.floor(((task.finishedAt ?? Date.now()) - task.startedAt) / 1000);
      const label = task.status === "running" ? "运行中" : task.status === "completed" ? "已完成" : "失败";
      const usage = task.usage ? ` · ${task.usage.apiCalls} 次 API · ${task.usage.inputTokens + task.usage.outputTokens} tokens` : "";
      return `${task.id} · ${label}${task.background ? " · 后台" : " · 前台"} · ${task.kind}${task.role ? `/${task.role}` : ""} · ${elapsed}s${usage}${task.error ? `\n  ${task.error}` : ""}`;
    }).join("\n");
  }
}

function findRoleFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
    }
  };
  visit(root);
  return out.sort();
}

function parseRole(file: string): SubAgentRole {
  const text = fs.readFileSync(file, "utf8");
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) throw new Error("缺少 YAML frontmatter");
  const data = parseYaml(match[1]!) as unknown;
  if (!isRecord(data)) throw new Error("frontmatter 必须是 mapping");
  const allowed = ["name", "description", "tools_allowlist", "tools_denylist", "background_allowlist", "model", "max_turns", "permission_mode", "isolation"];
  const unknown = Object.keys(data).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`未知字段：${unknown.join("、")}`);
  const name = data.name;
  const description = data.description;
  if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) throw new Error("name 必须是字母、数字、下划线或连字符组成的名称");
  if (typeof description !== "string" || !description.trim()) throw new Error("description 必须是非空字符串");
  const allowTools = stringList(data.tools_allowlist, "tools_allowlist");
  const denyTools = stringList(data.tools_denylist, "tools_denylist") ?? [];
  const backgroundAllowTools = stringList(data.background_allowlist, "background_allowlist");
  const model = data.model;
  if (model !== undefined && (typeof model !== "string" || !model.trim())) throw new Error("model 必须是非空字符串");
  const maxTurns = data.max_turns ?? 12;
  if (!Number.isInteger(maxTurns) || (maxTurns as number) < 1 || (maxTurns as number) > 100) throw new Error("max_turns 必须是 1 到 100 之间的整数");
  const permissionMode = data.permission_mode ?? "default";
  if (!(["inherit", "strict", "default", "allow"] as unknown[]).includes(permissionMode)) throw new Error("permission_mode 必须是 inherit、strict、default 或 allow");
  const isolation = data.isolation ?? "none";
  if (isolation !== "none" && isolation !== "worktree") throw new Error("isolation 只能是 none 或 worktree");
  const prompt = match[2]!.trim();
  if (!prompt) throw new Error("正文 prompt 不能为空");
  return {
    name,
    description: description.trim(),
    ...(allowTools ? { allowTools } : {}),
    denyTools,
    ...(backgroundAllowTools ? { backgroundAllowTools } : {}),
    ...(typeof model === "string" ? { model } : {}),
    maxTurns: maxTurns as number,
    permissionMode: permissionMode as SubAgentPermissionMode,
    isolation,
    prompt,
    source: file,
  };
}

function stringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) throw new Error(`${field} 必须是字符串列表`);
  return [...new Set(value as string[])];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatTaskNotification(task: SubAgentTask): string {
  const title = `后台子 Agent ${task.id}${task.role ? `（${task.role}）` : ""}`;
  if (task.status === "failed") return `${title}失败：${task.error ?? "未知错误"}`;
  return `${title}已完成：\n${task.result ?? "（无结果）"}`;
}
