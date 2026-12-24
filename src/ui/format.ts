import type { UsageTotals } from "../core/conversation.js";
import type { TurnStats } from "../core/agent.js";
import type { AssistantRecord, TokenUsage, ToolRecord } from "../core/message.js";
import stringWidth from "string-width";
import type { PermissionStore } from "../core/permissions.js";
import { PermissionSystem } from "../core/permissionSystem.js";
import type { ToolRegistry } from "../tools/registry.js";

const num = (n: number) => n.toLocaleString("en-US");

/** in 120 (缓存 64) · out 30 (思考 12) —— 没有的可选字段不显示 */
export function formatUsage(u: TokenUsage | UsageTotals): string {
  const cache = u.cacheReadTokens !== undefined ? ` (缓存 ${num(u.cacheReadTokens)})` : "";
  const think = u.reasoningTokens !== undefined ? ` (思考 ${num(u.reasoningTokens)})` : "";
  return `in ${num(u.inputTokens)}${cache} · out ${num(u.outputTokens)}${think}`;
}

/** 本地时间 HH:mm:ss */
export function formatClock(iso: string): string {
  const d = new Date(iso);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

export const formatSeconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export type MetaTone = "dim" | "warn" | "error";

/** 按 spec 002 §4.6 的表格，把状态 + 附加字段翻译成一行文字和颜色 */
export function describeMeta(record: AssistantRecord, turn?: TurnStats): { text: string; tone: MetaTone } {
  const { meta } = record;
  // 有整轮统计时（spec 005 R23）：耗时和用量是整轮的，并显示工具调用次数
  const durationMs = turn?.durationMs ?? meta.durationMs;
  const tail = [
    formatClock(meta.createdAt),
    durationMs !== undefined ? formatSeconds(durationMs) : undefined,
    turn?.toolCalls ? `工具 ${turn.toolCalls} 次` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const usageSource = turn?.requests ? turn.usage : meta.usage;

  switch (meta.status) {
    case "streaming":
      return { text: `● 生成中 · ${tail}`, tone: "dim" };
    case "complete": {
      const usage = usageSource ? ` · ${formatUsage(usageSource)}` : "";
      switch (meta.finishReason) {
        case "length":
          return { text: `✓ 完成（被截断：达到 max_tokens）· ${tail}${usage}`, tone: "warn" };
        case "refusal":
          return { text: `✓ 完成（模型拒绝回答）· ${tail}${usage}`, tone: "warn" };
        default:
          return { text: `✓ 完成 · ${tail}${usage}`, tone: "dim" };
      }
    }
    case "error":
      if (meta.error?.kind === "aborted") return { text: `■ 已中断 · ${tail}`, tone: "dim" };
      return { text: `✗ 出错：${meta.error?.message ?? "未知错误"} · ${tail}`, tone: "error" };
  }
}

export function formatTotals(t: UsageTotals): string {
  return `本次对话 ${t.turns} 轮 · ${formatUsage(t)}`;
}

/** 工具摘要行：⚙ ReadFile(src/cli.tsx) ✓ 52 行 · 0.1s（spec 005 R21） */
export function describeTool(record: ToolRecord): { text: string; tone: "ok" | "error" | "denied" | "aborted" } {
  const head = `⚙ ${record.toolName}${record.inputSummary ? `(${record.inputSummary})` : ""}`;
  const secs = record.meta.durationMs !== undefined ? ` · ${formatSeconds(record.meta.durationMs)}` : "";
  if (record.meta.status === "error") return { text: `${head} ■ 已中断`, tone: "aborted" };
  if (record.denied) return { text: `${head} ⊘ 已拒绝`, tone: "denied" };
  if (record.isError)
    return { text: `${head} ✗ ${record.resultSummary ?? "失败"}${secs}${record.autoAllowedBy ? "（已自动允许）" : ""}`, tone: "error" };
  const auto = record.autoAllowedBy ? "（已自动允许）" : "";
  return { text: `${head} ✓ ${record.resultSummary ?? "完成"}${secs}${auto}`, tone: "ok" };
}

/** /permissions 的输出（spec 006 R6 / R16） */
export function formatPermissions(store: PermissionStore | PermissionSystem): string {
  if (store instanceof PermissionSystem) return store.format();
  const where = store.isPersistent ? store.filePath : `${store.filePath ?? "内存"}（文件损坏，规则只在本次运行有效）`;
  const rules = store.list();
  if (!rules.length) return `本项目没有总是允许规则（${where}）`;
  const lines = rules.map((r, i) => {
    const t = new Date(r.createdAt);
    const when = Number.isNaN(t.getTime()) ? r.createdAt : `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")} ${formatClock(r.createdAt).slice(0, 5)}`;
    return `  ${i + 1}. ${r.key}  ·  ${when}${r.conversationId ? ` · ${r.conversationId}` : ""} · 本次自动允许 ${r.hits} 次`;
  });
  return [`本项目的总是允许规则（${where}）：`, ...lines, "  撤销：/permissions revoke <编号>    全部撤销：/permissions clear"].join("\n");
}

/**
 * 确认行文字（spec 006 §4.3）：放不下时从右往左省略——规则说明 → a 的文字（保留 a）；y / n 一定可见。
 * maxWidth 是这一行可用的显示宽度（已扣掉 “? ” 和警告）。
 */
export function confirmLabel(toolName: string, alwaysLabel: string | null, maxWidth: number, permissionChoices = false): string {
  const label = alwaysLabel && alwaysLabel.length > 30 ? `${alwaysLabel.slice(0, 29)}…` : alwaysLabel;
  const head = `允许执行 ${toolName}？ `;
  if (permissionChoices) {
    const candidates = [`${head}y 本次 / s 本会话 / p 永久 / n 拒绝`, "y 本次 / s 会话 / p 永久 / n 拒绝", "y / s / p / n"];
    return candidates.find((candidate) => stringWidth(candidate) <= maxWidth) ?? candidates.at(-1)!;
  }
  const candidates = alwaysLabel
    ? [`${head}y 允许 / a 总是允许 ${label} / n 拒绝`, `${head}y 允许 / a 总是允许 / n 拒绝`, `${head}y 允许 / a / n 拒绝`, "y 允许 / a / n 拒绝", "y / a / n"]
    : [`${head}y 允许 / n 拒绝`, "y 允许 / n 拒绝", "y / n"];
  return candidates.find((c) => stringWidth(c) <= maxWidth) ?? candidates.at(-1)!;
}

/** /tools 的输出：按 category 分组（spec 005 R23a） */
export function formatTools(registry: ToolRegistry): string {
  const lines: string[] = [];
  for (const [category, tools] of registry.byCategory()) {
    lines.push(`[${category}]`);
    for (const t of tools) {
      const flags = [t.readOnly ? "只读" : "需确认", t.destructive ? "破坏性" : "", `可并发：${t.concurrencyLabel}`].filter(Boolean);
      lines.push(`  ${t.name.padEnd(10)} ${flags.join(" · ")}`);
    }
  }
  return lines.join("\n") || "（没有注册任何工具）";
}
