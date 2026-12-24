import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ChatMessage, TokenUsage } from "../providers/types.js";
import { isPathWithinRoots } from "../tools/util/fsUtil.js";

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
export const AUTO_COMPACTION_MARGIN_TOKENS = 13_000;
export const MANUAL_COMPACTION_MARGIN_TOKENS = 3_000;
export const RECENT_CONTEXT_TOKENS = 10_000;
export const MIN_RECENT_MESSAGES = 5;

const SINGLE_TOOL_RESULT_CHARS = 12_000;
const TOOL_RESULTS_GROUP_CHARS = 24_000;
const TOOL_RESULT_PREVIEW_CHARS = 1_600;
const SAVED_RESULT_MARKER = "[完整工具结果已保存到：";

export interface ContextSummaryResult {
  summary: string;
  usage?: TokenUsage;
}

export interface ContextPreparationResult {
  messages: ChatMessage[];
  storedResults: number;
  compacted: boolean;
  removedTokens: number;
  summaryUsage?: TokenUsage;
}

export class ContextManager {
  private inputTokenAnchor?: number;
  private charAnchor?: number;
  private summaryFailures = 0;
  private summaryCircuitOpen = false;
  private artifactIndex = 0;
  private readonly artifactDir: string;

  constructor(private cwd: string, conversationId: string) {
    this.artifactDir = path.join(cwd, ".licoding", "context", conversationId);
  }

  recordUsage(messages: ChatMessage[], inputTokens: number | undefined): void {
    if (inputTokens === undefined || !Number.isFinite(inputTokens)) return;
    this.inputTokenAnchor = inputTokens;
    this.charAnchor = messageCharacters(messages);
  }

  estimateTokens(messages: ChatMessage[]): number {
    const chars = messageCharacters(messages);
    if (this.inputTokenAnchor === undefined || this.charAnchor === undefined) return Math.ceil(chars / 4);
    return Math.max(0, Math.round(this.inputTokenAnchor + (chars - this.charAnchor) / 4));
  }

  prepareToolResults(messages: ChatMessage[]): { messages: ChatMessage[]; storedResults: number } {
    const result = messages.map((message) => ({ ...message })) as ChatMessage[];
    let storedResults = 0;

    const store = (index: number) => {
      const message = result[index];
      if (!message || message.role !== "tool" || message.content.includes(SAVED_RESULT_MARKER)) return;
      const file = this.writeArtifact(message.content);
      const preview = message.content.slice(0, TOOL_RESULT_PREVIEW_CHARS);
      const omitted = Math.max(0, message.content.length - preview.length);
      result[index] = {
        ...message,
        content: `${preview}${omitted ? `\n\n[预览省略 ${omitted} 字符]` : ""}\n\n${SAVED_RESULT_MARKER}${file}]\n需要原文时请用 ReadFile 读取。`,
      };
      storedResults++;
    };

    for (let i = 0; i < result.length; i++) {
      const message = result[i];
      if (message?.role === "tool" && message.content.length > SINGLE_TOOL_RESULT_CHARS) store(i);
    }

    for (let i = 0; i < result.length;) {
      if (result[i]?.role !== "tool") {
        i++;
        continue;
      }
      const start = i;
      while (i < result.length && result[i]?.role === "tool") i++;
      let total = result.slice(start, i).reduce((sum, message) => sum + (message?.role === "tool" ? message.content.length : 0), 0);
      if (total <= TOOL_RESULTS_GROUP_CHARS) continue;
      const candidates = Array.from({ length: i - start }, (_, offset) => start + offset)
        .filter((index) => result[index]?.role === "tool" && !result[index]!.content.includes(SAVED_RESULT_MARKER))
        .sort((a, b) => result[b]!.content.length - result[a]!.content.length);
      for (const index of candidates) {
        if (total <= TOOL_RESULTS_GROUP_CHARS) break;
        const before = result[index]!.content.length;
        store(index);
        total -= before - result[index]!.content.length;
      }
    }

    return { messages: result, storedResults };
  }

  async compact(
    messages: ChatMessage[],
    summarize: (messages: ChatMessage[]) => Promise<ContextSummaryResult>,
    force = false,
  ): Promise<ContextPreparationResult> {
    const estimatedTokens = this.estimateTokens(messages);
    const targetTailTokens = force
      ? Math.max(RECENT_CONTEXT_TOKENS, estimatedTokens - (DEFAULT_CONTEXT_WINDOW_TOKENS - MANUAL_COMPACTION_MARGIN_TOKENS))
      : RECENT_CONTEXT_TOKENS;
    const split = recentTailStart(messages, targetTailTokens);
    if (split === 0) {
      return { messages, storedResults: 0, compacted: false, removedTokens: 0 };
    }
    if (this.summaryCircuitOpen) throw new Error("历史摘要连续失败 3 次，熔断已开启；请缩短对话或稍后重试。");

    const previousTokens = this.estimateTokens(messages);
    const prefix = messages.slice(0, split).map(stripProviderPayload);
    let summaryResult: ContextSummaryResult;
    try {
      summaryResult = await summarize(prefix);
      if (!summaryResult.summary.trim()) throw new Error("模型返回了空摘要");
      this.summaryFailures = 0;
    } catch (error) {
      this.summaryFailures++;
      if (this.summaryFailures >= 3) this.summaryCircuitOpen = true;
      const state = this.summaryCircuitOpen ? "连续失败 3 次，熔断已开启" : `连续失败 ${this.summaryFailures}/3 次`;
      throw new Error(`历史摘要失败（${state}）：${(error as Error).message}`);
    }

    const boundary: ChatMessage = {
      role: "user",
      content: [
        "<context-boundary>",
        "以下是较早对话的结构化摘要，保留近期消息原文。",
        summaryResult.summary.trim(),
        "摘要不包含完整文件内容。需要具体代码或数据时，必须重新用 ReadFile 读取对应文件；不要根据摘要猜测细节。",
        "</context-boundary>",
      ].join("\n\n"),
    };
    const compacted = [boundary, ...messages.slice(split)];
    const nextTokens = this.estimateTokens(compacted);
    return {
      messages: compacted,
      storedResults: 0,
      compacted: true,
      removedTokens: Math.max(0, previousTokens - nextTokens),
      summaryUsage: summaryResult.usage,
    };
  }

  private writeArtifact(content: string): string {
    if (!isPathWithinRoots(this.artifactDir, [this.cwd])) throw new Error("上下文文件目录解析后超出项目目录，已拒绝写入");
    fs.mkdirSync(this.artifactDir, { recursive: true, mode: 0o700 });
    const name = `tool-result-${String(++this.artifactIndex).padStart(4, "0")}-${randomUUID().slice(0, 8)}.txt`;
    const file = path.join(this.artifactDir, name);
    fs.writeFileSync(file, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return file;
  }
}

function messageCharacters(messages: ChatMessage[]): number {
  return messages.reduce((sum, message) => {
    if (message.role === "assistant") {
      return sum + message.content.length + (message.toolCalls ? JSON.stringify(message.toolCalls).length : 0);
    }
    return sum + message.content.length;
  }, 0);
}

function recentTailStart(messages: ChatMessage[], targetTokens = RECENT_CONTEXT_TOKENS): number {
  let start = messages.length;
  let count = 0;
  let tokens = 0;
  while (start > 0 && (count < MIN_RECENT_MESSAGES || tokens < targetTokens)) {
    const message = messages[--start]!;
    count++;
    tokens += Math.ceil(messageCharacters([message]) / 4);
  }
  while (start > 0) {
    const current = messages[start];
    const previous = messages[start - 1];
    if (current?.role === "tool" || (previous?.role === "assistant" && previous.toolCalls?.length)) start--;
    else break;
  }
  return start;
}

function stripProviderPayload(message: ChatMessage): ChatMessage {
  if (message.role !== "assistant" || !message.raw) return message;
  const { raw: _raw, ...withoutRaw } = message;
  return withoutRaw;
}
