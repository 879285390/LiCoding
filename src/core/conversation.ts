import type { ChatMessage, TokenUsage } from "../providers/types.js";
import {
  assertNever,
  newId,
  newSessionId,
  toIso,
  type AssistantRecord,
  type MessageRecord,
  type SystemRecord,
  type ToolRecord,
  type UserRecord,
} from "./message.js";

export interface UsageTotals {
  /** 已完成（status = complete）的轮数 */
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
}

/**
 * 一次会话：持有会话 ID 和完整的对话记录（transcript）。
 * transcript 包含所有记录（包括出错、中断的轮次）；
 * 发给 API 的历史由 apiHistory() 从中筛选。
 */
export class Conversation {
  readonly id: string;
  private list: MessageRecord[] = [];
  private apiSnapshot?: ChatMessage[];
  private snapshotRecordCount = 0;
  private auxiliaryUsage: TokenUsage[] = [];

  /**
   * @param onRecord 每条 user / assistant / tool 记录写入会话后立即回调（用于会话日志，spec 004 R7）。
   *                 system 记录不回调，系统提示词由 session_start 事件记录
   */
  constructor(
    systemPrompt: string,
    private onRecord?: (record: MessageRecord) => void,
    id = newSessionId(),
    restored: MessageRecord[] = [],
  ) {
    this.id = id;
    const system: SystemRecord = {
      role: "system",
      content: systemPrompt,
      meta: { id: newId("msg"), conversationId: this.id, createdAt: toIso(Date.now()), status: "complete" },
    };
    this.list.push(system);
    this.list.push(...restored.filter((record) => record.role !== "system"));
  }

  get systemPrompt(): string {
    const first = this.list[0];
    return first?.role === "system" ? first.content : "";
  }

  records(): readonly MessageRecord[] {
    return this.list;
  }

  addUser(content: string): UserRecord {
    const record: UserRecord = {
      role: "user",
      content,
      meta: { id: newId("msg"), conversationId: this.id, createdAt: toIso(Date.now()), status: "complete" },
    };
    this.list.push(record);
    this.onRecord?.(record);
    return record;
  }

  /** 供 Agent 写入终态的 assistant 记录，也供 spec 003 写入 tool 记录 */
  add(record: MessageRecord): void {
    this.list.push(record);
    this.onRecord?.(record);
  }

  /**
   * 发给 API 的历史（spec 005 §4.4）。按“轮”处理：每轮从一条 user 记录开始。
   * - 已经成对完成的「assistant(工具调用) + 全部工具结果」都保留：即使这一轮后来被中断或出错，
   *   文件可能已经被改过，模型必须知道
   * - 只丢弃最后没完成的部分（出错 / 中断的那条 assistant）
   * - 一轮里一项都没完成（例如第一次请求就出错）时整轮丢弃，包括 user（保持 spec 002 的行为）
   * system 不在这里（由 Provider 按自家格式放置）。返回全新对象，元信息不可能泄漏进请求体。
   */
  apiHistory(): ChatMessage[] {
    if (this.apiSnapshot) {
      return [...this.apiSnapshot, ...this.historyFrom(this.snapshotRecordCount)];
    }
    return this.historyFrom(0);
  }

  /** 保存供后续 API 请求使用的压缩历史，完整 transcript 仍保留在 list 中。 */
  setApiSnapshot(messages: ChatMessage[]): void {
    this.apiSnapshot = messages.map((message) => ({ ...message }));
    this.snapshotRecordCount = this.list.length;
  }

  addAuxiliaryUsage(usage?: TokenUsage): void {
    if (usage) this.auxiliaryUsage.push(usage);
  }

  private historyFrom(startAt: number): ChatMessage[] {
    const out: ChatMessage[] = [];
    let i = startAt;
    while (i < this.list.length) {
      const record = this.list[i]!;
      if (record.role !== "user") {
        i++;
        continue;
      }
      let j = i + 1;
      while (j < this.list.length && this.list[j]!.role !== "user") j++;
      out.push(...turnMessages(record, this.list.slice(i + 1, j)));
      i = j;
    }
    return out;
  }

  usageTotals(): UsageTotals {
    const totals: UsageTotals = { turns: 0, inputTokens: 0, outputTokens: 0 };
    let lastAssistantComplete = false;
    const closeTurn = () => {
      if (lastAssistantComplete) totals.turns++;
      lastAssistantComplete = false;
    };
    for (const record of this.list) {
      switch (record.role) {
        case "user":
          closeTurn();
          break;
        case "assistant":
          // 一轮里可能请求多次（工具循环），每次的用量都已计费，全部累计
          addUsage(totals, record.meta.usage);
          lastAssistantComplete = record.meta.status === "complete";
          break;
        case "system":
        case "tool":
          break;
        default:
          assertNever(record, "消息角色");
      }
    }
    for (const usage of this.auxiliaryUsage) addUsage(totals, usage);
    closeTurn();
    return totals;
  }
}

function toChat(record: AssistantRecord | ToolRecord): ChatMessage {
  return record.role === "assistant"
    ? {
        role: "assistant",
        content: record.content,
        // 只在有值时才加这些键：发给 API 的消息里不能出现多余字段（spec 002 R11）
        ...(record.toolCalls?.length ? { toolCalls: record.toolCalls } : {}),
        ...(record.raw ? { raw: record.raw } : {}),
      }
    : { role: "tool", toolCallId: record.toolCallId, name: record.toolName, content: record.content, isError: record.isError };
}

/** 一轮的记录 → 发给 API 的消息（规则见 apiHistory 的注释） */
function turnMessages(user: UserRecord, rest: MessageRecord[]): ChatMessage[] {
  const committed: ChatMessage[] = [];
  let group: ChatMessage[] | null = null; // 一条带工具调用的 assistant + 已收到的结果
  let waiting = 0; // 这一组还差几条结果
  const closeGroup = () => {
    if (group && waiting === 0) committed.push(...group);
    group = null;
  };
  loop: for (const record of rest) {
    switch (record.role) {
      case "assistant":
        closeGroup();
        if (record.meta.status !== "complete") break loop; // 没完成的部分丢弃
        if (record.toolCalls?.length) {
          group = [toChat(record)];
          waiting = record.toolCalls.length;
        } else {
          committed.push(toChat(record));
        }
        break;
      case "tool":
        // 中断时补的“已被用户中断”结果也算结果：tool_use 和 tool_result 必须一一对应
        if (group) {
          group.push(toChat(record));
          waiting--;
        }
        break;
      case "system":
      case "user":
        break;
      default:
        assertNever(record, "消息角色");
    }
  }
  closeGroup();
  return committed.length ? [{ role: "user", content: user.content }, ...committed] : [];
}

function addUsage(totals: UsageTotals, u?: TokenUsage) {
  if (!u) return;
  totals.inputTokens += u.inputTokens;
  totals.outputTokens += u.outputTokens;
  // 可选字段：只要有一轮提供过，就开始累计
  if (u.cacheReadTokens !== undefined) totals.cacheReadTokens = (totals.cacheReadTokens ?? 0) + u.cacheReadTokens;
  if (u.reasoningTokens !== undefined) totals.reasoningTokens = (totals.reasoningTokens ?? 0) + u.reasoningTokens;
}
