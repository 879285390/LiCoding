/**
 * 会话日志（spec 004）：每个会话一个 JSON Lines 文件，文件名就是会话 ID。
 * 用途：用户把右下角的会话 ID 发给开发者，开发者直接读取日志排查。
 *
 * 约束：
 * - 每个事件同步追加（appendFileSync），程序崩溃也不丢已写入的内容（R7）
 * - 目录 700、文件 600（R10）
 * - 写入失败不抛异常，只通过 onError 报告一次（R11）
 * - 绝不记录 API Key：本模块只接收调用方显式传入的数据，不读取配置（R9）
 */
import fs from "node:fs";
import path from "node:path";
import type { MessageRecord } from "./message.js";

export type SessionEventType =
  | "session_start"
  | "session_resume"
  | "record"
  | "terminal_resize"
  | "error"
  | "session_end"
  | "permission_rule_added"
  | "permission_rule_revoked";

/** Agent 依赖的最小接口，单元检查可以不传（不写盘） */
export interface SessionLogger {
  readonly path: string;
  write(type: SessionEventType, data: Record<string, unknown>): void;
}

export type SessionLogFactory = (conversationId: string) => SessionLogger;

export interface RestoredSession {
  id: string;
  systemPrompt: string;
  records: MessageRecord[];
  title: string;
  messageCount: number;
  lastTimestamp: number;
  ended: boolean;
}

export function restoreLatestSession(dir: string): RestoredSession | undefined {
  return listSessionSummaries(dir).filter((item) => !item.ended).sort((a, b) => b.lastTimestamp - a.lastTimestamp)[0];
}

export function listSessionSummaries(dir: string): RestoredSession[] {
  let files: string[];
  try { files = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl")); }
  catch { return []; }
  return files.map((name) => readSession(path.join(dir, name))).filter((item): item is RestoredSession => !!item)
    .sort((a, b) => b.lastTimestamp - a.lastTimestamp);
}

function readSession(file: string): RestoredSession | undefined {
  let lines: string[];
  try { lines = fs.readFileSync(file, "utf8").split("\n"); }
  catch { return undefined; }
  const events: Record<string, unknown>[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line) as Record<string, unknown>); }
    catch { /* a torn or malformed JSONL row is skipped */ }
  }
  const start = events.find((event) => event.type === "session_start");
  if (!start || typeof start.conversationId !== "string" || typeof start.systemPrompt !== "string") return undefined;
  const records = events.filter((event) => event.type === "record")
    .map((event) => event.record)
    .filter(isMessageRecord);
  const last = events.at(-1);
  const parsedTime = Date.parse(String(last?.ts ?? start.ts ?? ""));
  let fallbackTime = 0;
  try { fallbackTime = fs.statSync(file).mtimeMs; } catch { /* session file was removed during scan */ }
  const title = records.find((record) => record.role === "user")?.content.slice(0, 80) ?? "（空会话）";
  return {
    id: start.conversationId,
    systemPrompt: start.systemPrompt,
    records,
    title,
    messageCount: records.length,
    lastTimestamp: Number.isFinite(parsedTime) ? parsedTime : fallbackTime,
    ended: events.some((event) => event.type === "session_end"),
  };
}

function isMessageRecord(value: unknown): value is MessageRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<MessageRecord>;
  if (typeof record.content !== "string" || typeof record.meta !== "object" || !record.meta ||
      typeof record.meta.id !== "string" || typeof record.meta.conversationId !== "string") return false;
  if (record.role === "user") return true;
  if (record.role === "assistant") return !record.toolCalls || (Array.isArray(record.toolCalls) && record.toolCalls.every((call) =>
    typeof call.id === "string" && typeof call.name === "string" && call.input !== undefined,
  ));
  return record.role === "tool" && typeof record.toolCallId === "string" &&
    typeof record.toolName === "string" && typeof record.isError === "boolean";
}

export class SessionLog implements SessionLogger {
  readonly path: string;
  private failed = false;
  private dirReady = false;

  /**
   * @param startExtras 写入 session_start 时附加的环境信息（版本、终端尺寸等），调用时才求值，取到的是最新值
   */
  constructor(
    private dir: string,
    conversationId: string,
    private onError: (message: string) => void,
    private startExtras: () => Record<string, unknown> = () => ({}),
  ) {
    this.path = path.join(dir, `${conversationId}.jsonl`);
  }

  write(type: SessionEventType, data: Record<string, unknown>): void {
    if (this.failed) return;
    try {
      if (!this.dirReady) {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }
      const extras = type === "session_start" ? this.startExtras() : {};
      const line = JSON.stringify({ type, ts: new Date().toISOString(), ...extras, ...data });
      fs.appendFileSync(this.path, line + "\n", { mode: 0o600 });
    } catch (err) {
      this.failed = true;
      this.onError((err as Error).message);
    }
  }
}

/** 记录写入日志前的处理：省略 raw（Provider 原生数据，内容和 content / reasoning 重复） */
export function recordForLog(record: MessageRecord): MessageRecord {
  if (record.role !== "assistant" || record.raw === undefined) return record;
  const { raw: _raw, ...rest } = record;
  return rest;
}

/** 删除 dir 中超过 days 天未修改的 .jsonl / .tty.log 文件（R12）。出错静默跳过 */
export function cleanupOldLogs(dir: string, days: number, now = Date.now()): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  for (const name of names) {
    if (!name.endsWith(".jsonl") && !name.endsWith(".tty.log")) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) {
        fs.unlinkSync(file);
        removed.push(name);
      }
    } catch {
      // 忽略：文件可能刚被其他进程删除
    }
  }
  return removed;
}
