import { spawn } from "node:child_process";
import fs from "node:fs";
import { parse as parseYaml } from "yaml";
import { matchRuleExpression, ruleSubjectValues, validateRuleExpression } from "./permissionSystem.js";

export const HOOK_EVENTS = [
  "session_start", "session_end", "turn_start", "turn_end", "message_start", "message_end",
  "request_start", "request_end", "tool_before", "tool_after",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

type HookAction =
  | { type: "command"; command: string }
  | { type: "prompt"; text: string; block?: boolean; reason?: string }
  | { type: "http"; url: string; method?: string; headers?: Record<string, string>; body?: string }
  | { type: "subagent"; prompt: string };

interface HookRule {
  event: HookEvent;
  condition?: { all?: string[]; any?: string[] };
  action: HookAction;
  once: boolean;
  async: boolean;
  timeoutMs: number;
  id: string;
}

export interface HookContext {
  event: HookEvent;
  cwd: string;
  conversationId: string;
  turn?: number;
  iteration?: number;
  mode?: string;
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: string;
  messageRole?: string;
  messageText?: string;
  status?: string;
  reason?: string;
}

export interface HookResult {
  prompts: string[];
  blocked?: string;
}

export class HookConfigError extends Error {
  constructor(errors: string[]) {
    super(`Hook 配置校验失败：\n${errors.map((error) => `- ${error}`).join("\n")}`);
  }
}

const EVENT_SCOPES = new Set(["Session", "Turn", "Message", "Request", "Event"]);
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_CHARS = 32_000;

export class HookManager {
  private readonly rules: HookRule[];
  private readonly executedOnce = new Set<string>();

  constructor(files: string[], knownTools: string[]) {
    const rules: HookRule[] = [];
    const errors: string[] = [];
    for (const file of files) {
      let text: string;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        errors.push(`${file}: ${(error as Error).message}`);
        continue;
      }
      let raw: unknown;
      try {
        raw = parseYaml(text) as unknown;
      } catch (error) {
        errors.push(`${file}: ${(error as Error).message}`);
        continue;
      }
      if (!isRecord(raw) || !Array.isArray(raw.hooks)) {
        errors.push(`${file}: 根节点必须包含 hooks 列表`);
        continue;
      }
      try {
        assertKeys(raw, ["hooks"], file);
      } catch (error) {
        errors.push((error as Error).message);
        continue;
      }
      raw.hooks.forEach((entry, index) => {
        try {
          rules.push(parseRule(entry, `${file}:hooks[${index}]`, knownTools));
        } catch (error) {
          errors.push((error as Error).message);
        }
      });
    }
    if (errors.length) throw new HookConfigError(errors);
    this.rules = rules;
  }

  async run(event: HookEvent, context: Omit<HookContext, "event">): Promise<HookResult> {
    const result: HookResult = { prompts: [] };
    const fullContext: HookContext = { ...context, event };
    for (const rule of this.rules) {
      try {
        if (rule.event !== event || !matchesCondition(rule.condition, fullContext)) continue;
        if (rule.once && this.executedOnce.has(rule.id)) continue;
        if (rule.once) this.executedOnce.add(rule.id);
        if (rule.async) {
          void this.execute(rule, fullContext).catch((error) => logHookFailure(rule, error));
          continue;
        }
        const prompt = await this.execute(rule, fullContext);
        if (prompt) result.prompts.push(prompt);
        if (rule.action.type === "prompt" && rule.action.block) {
          result.blocked = rule.action.reason ?? rule.action.text;
          break;
        }
      } catch (error) {
        logHookFailure(rule, error);
      }
    }
    return result;
  }

  private async execute(rule: HookRule, context: HookContext): Promise<string | undefined> {
    const action = rule.action;
    switch (action.type) {
      case "command":
        await runCommand(action.command, context, rule.timeoutMs);
        return undefined;
      case "prompt":
        return action.block ? undefined : action.text;
      case "http":
        await runHttp(action, context, rule.timeoutMs);
        return undefined;
      case "subagent":
        console.error(`[hook:${rule.id}] 子 Agent 动作暂未接入 SubAgent 系统。`);
        return undefined;
    }
  }
}

function parseRule(raw: unknown, id: string, knownTools: string[]): HookRule {
  if (!isRecord(raw)) throw new Error(`${id} 必须是 mapping`);
  assertKeys(raw, ["event", "if", "action", "once", "async", "timeout_ms"], id);
  const event = raw.event;
  if (typeof event !== "string" || !HOOK_EVENTS.includes(event as HookEvent)) {
    throw new Error(`${id}.event 必须是 ${HOOK_EVENTS.join("、")}`);
  }
  const condition = parseCondition(raw.if, id, knownTools);
  const action = parseAction(raw.action, id, event as HookEvent);
  const once = raw.once ?? false;
  const async = raw.async ?? false;
  const timeoutMs = raw.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  if (typeof once !== "boolean") throw new Error(`${id}.once 必须是布尔值`);
  if (typeof async !== "boolean") throw new Error(`${id}.async 必须是布尔值`);
  if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1 || (timeoutMs as number) > 300_000) {
    throw new Error(`${id}.timeout_ms 必须是 1 到 300000 之间的整数`);
  }
  if (event === "tool_before" && async) throw new Error(`${id}: tool_before 事件不能设置 async: true`);
  if (async && action.type === "prompt") throw new Error(`${id}: prompt 动作不能异步执行`);
  return { event: event as HookEvent, condition, action, once, async, timeoutMs: timeoutMs as number, id };
}

function parseCondition(raw: unknown, id: string, knownTools: string[]): HookRule["condition"] {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Error(`${id}.if 必须使用 all 或 any mapping`);
  assertKeys(raw, ["all", "any"], `${id}.if`);
  const hasAll = Object.hasOwn(raw, "all");
  const hasAny = Object.hasOwn(raw, "any");
  if (hasAll === hasAny) throw new Error(`${id}.if 必须且只能使用 all 或 any 其中一种`);
  const key = hasAll ? "all" : "any";
  const patterns = raw[key];
  if (!Array.isArray(patterns) || patterns.length === 0 || patterns.some((item) => typeof item !== "string")) {
    throw new Error(`${id}.if.${key} 必须是非空字符串列表`);
  }
  for (const pattern of patterns as string[]) {
    try {
      validateRuleExpression(pattern);
    } catch (error) {
      throw new Error(`${id}.if.${key} 中的规则 ${pattern} 无效：${(error as Error).message}`);
    }
    const name = /^([A-Za-z][A-Za-z0-9_]*)\(/.exec(pattern)?.[1];
    if (!name || (!knownTools.includes(name) && !EVENT_SCOPES.has(name))) {
      throw new Error(`${id}.if.${key} 引用了未知工具或事件范围：${name ?? pattern}`);
    }
  }
  return hasAll ? { all: patterns as string[] } : { any: patterns as string[] };
}

function parseAction(raw: unknown, id: string, event: HookEvent): HookAction {
  if (!isRecord(raw) || typeof raw.type !== "string") throw new Error(`${id}.action 必须包含 type`);
  switch (raw.type) {
    case "command":
      assertKeys(raw, ["type", "command"], `${id}.action`);
      if (typeof raw.command !== "string" || !raw.command.trim()) throw new Error(`${id}.action.command 必须是非空命令`);
      return { type: "command", command: raw.command };
    case "prompt": {
      assertKeys(raw, ["type", "text", "block", "reason"], `${id}.action`);
      if (typeof raw.text !== "string" || !raw.text.trim()) throw new Error(`${id}.action.text 必须是非空字符串`);
      if (raw.block !== undefined && typeof raw.block !== "boolean") throw new Error(`${id}.action.block 必须是布尔值`);
      if (raw.reason !== undefined && typeof raw.reason !== "string") throw new Error(`${id}.action.reason 必须是字符串`);
      if (raw.block && event !== "tool_before") throw new Error(`${id}: block 只能用于 tool_before 事件`);
      return {
        type: "prompt",
        text: raw.text,
        ...(raw.block ? { block: true } : {}),
        ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
      };
    }
    case "http": {
      assertKeys(raw, ["type", "url", "method", "headers", "body"], `${id}.action`);
      if (typeof raw.url !== "string") throw new Error(`${id}.action.url 必须是 URL`);
      const url = new URL(raw.url);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${id}.action.url 只支持 http 和 https`);
      const method = raw.method ?? (typeof raw.body === "string" ? "POST" : "GET");
      if (typeof method !== "string" || !/^[A-Z]+$/.test(method)) throw new Error(`${id}.action.method 必须是大写 HTTP 方法`);
      const headers = raw.headers;
      if (headers !== undefined && (!isRecord(headers) || Object.values(headers).some((value) => typeof value !== "string"))) {
        throw new Error(`${id}.action.headers 必须是字符串映射`);
      }
      if (raw.body !== undefined && typeof raw.body !== "string") throw new Error(`${id}.action.body 必须是字符串`);
      return {
        type: "http",
        url: raw.url,
        method,
        ...(headers ? { headers: headers as Record<string, string> } : {}),
        ...(typeof raw.body === "string" ? { body: raw.body } : {}),
      };
    }
    case "subagent":
      assertKeys(raw, ["type", "prompt"], `${id}.action`);
      if (typeof raw.prompt !== "string" || !raw.prompt.trim()) throw new Error(`${id}.action.prompt 必须是非空字符串`);
      return { type: "subagent", prompt: raw.prompt };
    default:
      throw new Error(`${id}.action.type 必须是 command、prompt、http 或 subagent`);
  }
}

function matchesCondition(condition: HookRule["condition"], context: HookContext): boolean {
  if (!condition) return true;
  const patterns = condition.all ?? condition.any ?? [];
  const checks = patterns.map((pattern) => {
    const match = /^([A-Za-z][A-Za-z0-9_]*)\((.*)\)$/s.exec(pattern);
    if (!match) return false;
    const [scope, values] = conditionValues(context);
    if (match[1] === "Event") return matchRuleExpression(pattern, "Event", [context.event]);
    if (scope === "Tool") return matchRuleExpression(pattern, context.toolName ?? "", values);
    if (match[1] !== scope) return false;
    return matchRuleExpression(pattern, scope, values);
  });
  return condition.all ? checks.every(Boolean) : checks.some(Boolean);
}

function conditionValues(context: HookContext): [string, string[]] {
  if (context.event === "tool_before" || context.event === "tool_after") {
    const toolName = context.toolName ?? "";
    return ["Tool", [...ruleSubjectValues(toolName, context.toolInput, context.cwd), ...(context.toolOutput ? [context.toolOutput] : [])]];
  }
  if (context.event.startsWith("session_")) return ["Session", [context.cwd, context.conversationId, context.reason ?? ""]];
  if (context.event.startsWith("turn_")) return ["Turn", [String(context.turn ?? ""), context.mode ?? "", context.messageText ?? "", context.status ?? ""]];
  if (context.event.startsWith("message_")) return ["Message", [context.messageRole ?? "", context.messageText ?? ""]];
  if (context.event.startsWith("request_")) return ["Request", [String(context.turn ?? ""), String(context.iteration ?? ""), context.status ?? ""]];
  return ["Event", [context.event]];
}

async function runCommand(command: string, context: HookContext, timeoutMs: number): Promise<void> {
  const shell = process.env.SHELL || "/bin/sh";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(shell, ["-lc", command], {
      cwd: context.cwd,
      env: {
        ...process.env,
        LICODE_HOOK_EVENT: context.event,
        LICODE_HOOK_CONTEXT: JSON.stringify(context),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let timedOut = false;
    const collect = (chunk: Buffer) => {
      if (output.length < MAX_OUTPUT_CHARS) output += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - output.length);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 500).unref();
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`命令超过 ${timeoutMs}ms 超时`));
      else if (code !== 0) reject(new Error(`命令退出码 ${code}${output ? `：${output.trim()}` : ""}`));
      else resolve();
    });
  });
}

async function runHttp(
  action: Extract<HookAction, { type: "http" }>,
  context: HookContext,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = Object.fromEntries(Object.entries(action.headers ?? {}).map(([key, value]) => [key, renderTemplate(value, context)]));
    const response = await fetch(renderTemplate(action.url, context), {
      method: action.method,
      headers,
      ...(action.body !== undefined ? { body: renderTemplate(action.body, context) } : {}),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await response.body?.cancel();
  } finally {
    clearTimeout(timer);
  }
}

function renderTemplate(value: string, context: HookContext): string {
  const replacements: Record<string, string> = {
    event: context.event,
    cwd: context.cwd,
    conversationId: context.conversationId,
    turn: String(context.turn ?? ""),
    toolName: context.toolName ?? "",
    toolInput: JSON.stringify(context.toolInput ?? null),
    toolOutput: context.toolOutput ?? "",
    messageRole: context.messageRole ?? "",
    messageText: context.messageText ?? "",
  };
  return value.replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (token, name: string) => replacements[name] ?? token);
}

function logHookFailure(rule: HookRule, error: unknown): void {
  console.error(`[hook:${rule.id}] ${(error as Error).message ?? String(error)}`);
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKeys(record: Record<string, unknown>, allowed: string[], label: string): void {
  const unexpected = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unexpected.length) throw new Error(`${label} 包含未知字段：${unexpected.join("、")}`);
}
