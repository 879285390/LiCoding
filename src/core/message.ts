import { randomUUID } from "node:crypto";
import type {
  AssistantMessage,
  FinishReason,
  ProviderName,
  TokenUsage,
  ToolCall,
} from "../providers/types.js";

export type { FinishReason, TokenUsage, ToolCall };

// ───────────── 角色 ─────────────

export const ROLES = ["user", "assistant", "system", "tool"] as const;
export type Role = (typeof ROLES)[number];

// ───────────── 状态 ─────────────

/** 生命周期状态。“怎么结束的”放在 finishReason / error 里，而不是增加状态 */
export const MESSAGE_STATUSES = ["streaming", "complete", "error"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** status = error 时的细节 */
export interface MessageError {
  /** tool_limit：一轮里工具循环次数超过上限（spec 005 R10） */
  kind: "aborted" | "api" | "tool_limit" | "unknown";
  message: string;
}

// ───────────── 消息记录 ─────────────

interface BaseMeta {
  /** msg_xxxxxxxx，仅内部使用，不在界面展示 */
  id: string;
  /** 会话 ID，格式 YYYYMMDD-HHMMSS-xxxx */
  conversationId: string;
  /** ISO 8601 */
  createdAt: string;
}

/** 本地创建的记录，创建即完成 */
type LocalMeta = BaseMeta & { status: "complete" };

export interface SystemRecord {
  role: "system";
  content: string;
  meta: LocalMeta;
}

export interface UserRecord {
  role: "user";
  content: string;
  meta: LocalMeta;
}

export interface AssistantMeta extends BaseMeta {
  status: MessageStatus;
  /** status = complete 时 */
  finishReason?: FinishReason;
  /** status = error 时 */
  error?: MessageError;
  provider: ProviderName;
  model: string;
  providerMessageId?: string;
  firstTokenAt?: string;
  completedAt?: string;
  durationMs?: number;
  usage?: TokenUsage;
}

export interface AssistantRecord {
  role: "assistant";
  content: string;
  /** 思维链全文（界面只显示折叠后的一行） */
  reasoning?: string;
  /** Provider 原生数据，回放历史时使用 */
  raw?: AssistantMessage["raw"];
  /** 本次回复发起的工具调用（spec 005） */
  toolCalls?: ToolCall[];
  meta: AssistantMeta;
}

/** 一次工具调用的结果（spec 005）。内部统一为 tool 角色，发给 Anthropic 时转成 user 消息里的 tool_result */
export interface ToolRecord {
  role: "tool";
  /** 回传给模型的结果内容 */
  content: string;
  /** 对应 assistant 发起的哪一次工具调用 */
  toolCallId: string;
  toolName: string;
  /** 模型给出的参数（解析失败时为原始字符串） */
  input: unknown;
  /** 界面上的参数摘要，如 "src/cli.tsx" */
  inputSummary: string;
  /** 界面上的结果摘要，如 "52 行"、"退出码 1" */
  resultSummary?: string;
  /** 结果是否为错误（模型会看到） */
  isError: boolean;
  /** 用户在确认时拒绝了这次调用 */
  denied?: boolean;
  /** 被哪条“总是允许”规则自动放行（spec 006） */
  autoAllowedBy?: string;
  meta: BaseMeta & {
    /** complete：有结果（包括错误结果）；error：被中断 */
    status: MessageStatus;
    error?: MessageError;
    completedAt?: string;
    durationMs?: number;
  };
}

export type MessageRecord = SystemRecord | UserRecord | AssistantRecord | ToolRecord;

// 编译期断言：ROLES 必须和 MessageRecord 的 role 完全一致。
// 新增一种记录类型却忘了加进 ROLES（或反过来），这里会编译失败。
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _rolesInSync: Equals<Role, MessageRecord["role"]> = true;
void _rolesInSync;

// ───────────── 工具函数 ─────────────

export function newId(prefix: "conv" | "msg"): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

export function newSessionId(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${date}-${time}-${randomUUID().replace(/-/g, "").slice(0, 4)}`;
}

export function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

/** switch 穷尽检查：漏处理某个分支时，调用处会编译失败 */
export function assertNever(value: never, what: string): never {
  throw new Error(`未处理的${what}：${JSON.stringify(value)}`);
}
