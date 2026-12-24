import { Box, Static, useApp, useBoxMetrics, useInput, useStdout, type DOMElement } from "ink";
import { useCallback, useEffect, useRef, useState } from "react";
import { COMMAND_REGISTRY, tryRunCommand } from "../commands/index.js";
import type { Agent, ConfirmDecision, ConfirmRequest, TurnStats } from "../core/agent.js";
import type { AssistantRecord, MessageRecord } from "../core/message.js";
import { PermissionSystem } from "../core/permissionSystem.js";
import { ConfirmPreview, LiveTail, ReasoningDisclosure, ReasoningStream, TranscriptView, type TranscriptItem } from "./components/MessageView.js";
import { PromptInput } from "./components/PromptInput.js";
import stringWidth from "string-width";
import { confirmLabel, formatTotals } from "./format.js";
import { MarkdownRenderer, MarkdownStream, pendingRows } from "./markdown/index.js";
import { toAnsi } from "./markdown/style.js";
import { hardWrap, layoutBudget, splitCommittable, tailRows } from "./streamBuffer.js";
import { listSessionSummaries } from "../core/sessionLog.js";
import path from "node:path";

/** 会话日志写入失败的提示通道：失败可能发生在 App 挂载之前，所以带一个 pending 缓存（spec 004 R11） */
export interface LogErrorNotifier {
  pending: string | null;
  listener: ((text: string) => void) | null;
  reported: boolean;
}

/** 多个 token 合并成一次界面更新的间隔（spec 003 R10） */
const FLUSH_MS = 50;
/** 正文前缀 “● ” / 缩进占 2 列 */
const PREFIX_COLS = 2;

/** 动态区里正在变化的内容（只放少量、高度有上限的东西） */
interface Live {
  /** 正文还没写完的那一小段 */
  tail: string;
  /** 本条回复是否还没有固定过任何一行（决定尾部是否带 “● ” 前缀） */
  first: boolean;
  /** 思考内容（正文开始后清空，并折叠成一行写入历史） */
  reasoning: string;
}
const EMPTY_LIVE: Live = { tail: "", first: true, reasoning: "" };

/** 左下角状态行显示的阶段（spec 005 R20） */
type Phase =
  | { kind: "generating"; since: number }
  | { kind: "preparing"; name: string }
  | { kind: "executing"; label: string; since: number }
  | { kind: "confirm"; request: ConfirmRequest };

function useTerminalSize(onResize?: (size: { rows: number; columns: number }) => void) {
  // Ink 的类型声明为通用 WritableStream；实际是 process.stdout（TTY 时带 rows / columns）
  const stdout = useStdout().stdout as NodeJS.WriteStream;
  const read = () => ({ rows: stdout.rows || 24, columns: stdout.columns || 80 });
  const [size, setSize] = useState(read);
  useEffect(() => {
    const handler = () => {
      const next = read();
      setSize(next);
      onResize?.(next);
    };
    stdout.on("resize", handler);
    return () => {
      stdout.off("resize", handler);
    };
  }, [stdout]);
  return size;
}

export function App({
  agent,
  cwd,
  logErrors,
  startupNotices = [],
  markdown = true,
}: {
  agent: Agent;
  cwd: string;
  logErrors?: LogErrorNotifier;
  /** 启动时显示在横幅下方的提示（如已加载的总是允许规则，spec 006 R11） */
  startupNotices?: string[];
  /** 是否渲染 Markdown（spec 007）；关闭时与 spec 006 完成时的输出完全一致 */
  markdown?: boolean;
}) {
  const { exit } = useApp();
  const nextKey = useRef(1);
  const abortRef = useRef<AbortController | null>(null);
  const liveRegionRef = useRef<DOMElement | null>(null);
  const reasoningToggleRef = useRef<DOMElement | null>(null);
  const mouseTargetRef = useRef({ x: 0, y: 0, width: 0, height: 0, enabled: false });

  // 终端尺寸变化写入会话日志（spec 004）：渲染类问题排查时需要知道当时的终端尺寸
  const size = useTerminalSize((next) => agent.logEvent("terminal_resize", next));
  const [completedReasoning, setCompletedReasoning] = useState<string | null>(null);
  const [reasoningExpanded, setReasoningExpanded] = useState(false);
  const liveMetrics = useBoxMetrics(liveRegionRef);
  const reasoningMetrics = useBoxMetrics(reasoningToggleRef);
  mouseTargetRef.current = {
    x: reasoningMetrics.left,
    y: size.rows - liveMetrics.height + reasoningMetrics.top,
    width: reasoningMetrics.width,
    height: reasoningMetrics.height,
    enabled: Boolean(completedReasoning) && liveMetrics.hasMeasured && reasoningMetrics.hasMeasured,
  };
  // 流式循环在 async 函数里运行，需要读取“当前”的终端尺寸
  const sizeRef = useRef(size);
  sizeRef.current = size;

  const { name, model } = agent.providerInfo;
  // 历史区：交给 <Static>，每个条目只写一次，之后不再重画
  const [items, setItems] = useState<TranscriptItem[]>([
    { key: "banner", kind: "banner", text: `${name} · ${model}\n${cwd}` },
    ...startupNotices.map((text, i): TranscriptItem => ({ key: `s${i}`, kind: "notice", text })),
  ]);
  const [live, setLive] = useState<Live>(EMPTY_LIVE);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "generating", since: Date.now() });
  /** 正在等待用户确认时，用它把 y / n / Esc 的回答交给 Agent */
  const confirmRef = useRef<((decision: ConfirmDecision) => void) | null>(null);
  const [now, setNow] = useState(Date.now());
  const [input, setInput] = useState("");
  const [devMode, setDevMode] = useState(false);
  const [debugMode, setDebugMode] = useState(agent.debugMode);
  const [apiCalls, setApiCalls] = useState(agent.apiCalls);
  const [planMode, setPlanMode] = useState(false);
  const [planPending, setPlanPending] = useState(false);
  const planPendingRef = useRef(false);
  const approvePlanRef = useRef<() => void>(() => {});
  planPendingRef.current = planPending;

  const busy = startedAt !== null;

  useEffect(() => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    if (!stdin.isTTY || !stdout.isTTY) return;

    let pending = "";
    const onData = (chunk: Buffer | string) => {
      pending += chunk.toString();
      const pattern = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
      let consumed = 0;
      for (let match = pattern.exec(pending); match; match = pattern.exec(pending)) {
        consumed = pattern.lastIndex;
        const button = Number(match[1]);
        if (match[4] !== "M" || (button & 3) !== 0 || (button & 64) !== 0) continue;
        const target = mouseTargetRef.current;
        const x = Number(match[2]) - 1;
        const y = Number(match[3]) - 1;
        if (target.enabled && x >= target.x && x < target.x + target.width && y >= target.y && y < target.y + target.height) {
          setReasoningExpanded((expanded) => !expanded);
        }
      }
      pending = pending.slice(consumed);
      if (pending.length > 64) pending = pending.slice(-64);
    };

    stdout.write("\x1b[?1000h\x1b[?1006h");
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
      stdout.write("\x1b[?1000l\x1b[?1006l");
    };
  }, []);

  // 会话日志写入失败：只提示一次
  useEffect(() => {
    if (!logErrors) return;
    if (logErrors.pending) {
      append(notice(logErrors.pending));
      logErrors.pending = null;
    }
    logErrors.listener = (text) => append(notice(text));
    return () => {
      logErrors.listener = null;
    };
  }, [logErrors]);

  // 生成中计时：每秒刷新一次（spec 003 Q3）
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [busy]);

  const append = useCallback((...newItems: TranscriptItem[]) => {
    if (newItems.length) setItems((prev) => [...prev, ...newItems]);
  }, []);
  const key = (prefix: string) => `${prefix}${nextKey.current++}`;
  const notice = (text: string): TranscriptItem => ({ key: key("n"), kind: "notice", text });
  const recordItem = (record: MessageRecord, contentShown?: boolean, turn?: TurnStats): TranscriptItem => ({
    key: record.meta.id,
    kind: "record",
    record,
    contentShown,
    turn,
  });

  useInput((ch, k) => {
    // 等待确认时：y 允许 / n 拒绝 / Esc 拒绝并中断本轮（spec 005 R9a）
    if (confirmRef.current) {
      if (ch === "y" || ch === "Y") confirmRef.current("allow");
      else if ((ch === "a" || ch === "A") && phase.kind === "confirm" && phase.request.alwaysAllow) confirmRef.current("always");
      else if ((ch === "s" || ch === "S") && phase.kind === "confirm" && phase.request.permissionChoices) confirmRef.current("session");
      else if ((ch === "p" || ch === "P") && phase.kind === "confirm" && phase.request.permissionChoices) confirmRef.current("permanent");
      else if (ch === "n" || ch === "N") confirmRef.current("deny");
      else if (k.escape) {
        abortRef.current?.abort();
        confirmRef.current("abort");
      }
      return;
    }
    if (planPendingRef.current) {
      if (ch === "y" || ch === "Y") {
        planPendingRef.current = false;
        setPlanPending(false);
        approvePlanRef.current();
      } else if (ch === "n" || ch === "N" || k.escape) {
        planPendingRef.current = false;
        setPlanPending(false);
      }
      return;
    }
    if (busy && (ch === "b" || ch === "B") && agent.promoteActiveSubAgent()) {
      append(notice("子 Agent 已转入后台，完成后会自动注入主对话。"));
      return;
    }
    if (k.escape && busy) abortRef.current?.abort();
  });

  const handleSubmit = async (raw: string, approvedPlan = false) => {
    const text = raw.trim();
    setInput("");
    if (!text || busy) return;

    if (text.startsWith("/")) await agent.refreshSkills();
    const handled = await tryRunCommand(text, {
      clearHistory: () => {
        agent.clear();
        setCompletedReasoning(null);
        setReasoningExpanded(false);
        setApiCalls(agent.apiCalls);
        planPendingRef.current = false;
        setPlanPending(false);
      },
      usageTotals: () => agent.usageTotals(),
      compactHistory: () => agent.compactHistory(),
      apiCallsChanged: () => setApiCalls(agent.apiCalls),
      getMode: () => planMode ? "plan" : "do",
      refreshStatus: () => setApiCalls(agent.apiCalls),
      getStatus: () => {
        const info = agent.providerInfo;
        return `模式：${planMode ? "PLAN" : "DEFAULT"}\n模型：${info.name} · ${info.model}\n会话：${agent.conversationId}\nAPI 调用：${agent.apiCalls}\nDebug：${debugMode ? "开启" : "关闭"}\n${formatTotals(agent.usageTotals())}`;
      },
      getSessionInfo: () => {
        const sessions = listSessionSummaries(path.join(cwd, ".licode", "sessions"));
        const current = sessions.find((session) => session.id === agent.conversationId);
        const rows = sessions.slice(0, 10).map((session) =>
          `${session.id}${session.ended ? " · 已结束" : " · 可恢复"} · ${session.messageCount} 条 · ${session.title}`,
        );
        return [`当前会话：${agent.conversationId}${current ? ` · ${current.messageCount} 条` : ""}`, ...rows].join("\n");
      },
      getMemoryInfo: () => agent.memoryIndex() || "暂无自动记忆。",
      listSkills: () => agent.skillCatalog(),
      getAgentInfo: () => agent.describeSubAgents(),
      sendUserMessage: (message) => { void handleSubmit(message); },
      toggleDevMode: () => {
        const enabled = !devMode;
        setDevMode(enabled);
        return enabled;
      },
      toggleDebugMode: () => {
        const enabled = agent.toggleDebugMode();
        setDebugMode(enabled);
        return enabled;
      },
      setMode: (mode) => {
        setPlanMode(mode === "plan");
        planPendingRef.current = false;
        setPlanPending(false);
      },
      listTools: () => agent.toolRegistry,
      permissions: {
        store: () => agent.permissions,
        revoke: (i) => agent.revokePermission(i),
        clear: () => agent.clearPermissions(),
        setMode: (mode, scope) => agent.permissions instanceof PermissionSystem ? agent.permissions.setMode(mode, scope) : false,
      },
      exit: () => exit(),
      showMessage: (t) => append(notice(t)),
    });
    if (handled) return;

    setCompletedReasoning(null);
    setReasoningExpanded(false);

    const controller = new AbortController();
    abortRef.current = controller;

    // ── 本轮的流式状态（只在这个闭包里使用）──
    let reasoning = "";
    let reasoningFolded = false;
    let planNeedsApproval = false;
    let buffer = ""; // 正文中还没固定的部分（Markdown 模式下：还没交给切块器的新文本）
    let firstCommitted = false;
    // Markdown 模式（spec 007）：每一段正文（两次工具调用之间）用一套新的切块器和渲染器
    const newMd = () => ({ stream: new MarkdownStream(), renderer: new MarkdownRenderer() });
    let md = markdown ? newMd() : null;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    /** 把若干行正文固定到历史区 */
    const lineItems = (lines: string[], preWrapped = false): TranscriptItem[] =>
      lines.map((line) => {
        const item: TranscriptItem = { key: key("l"), kind: "assistant-line", text: line, first: !firstCommitted, preWrapped };
        firstCommitted = true;
        return item;
      });

    const foldItems = (): TranscriptItem[] => {
      if (!reasoning || reasoningFolded) return [];
      reasoningFolded = true;
      setCompletedReasoning(reasoning);
      setReasoningExpanded(false);
      return [];
    };

    /** 合并更新：把缓冲里能固定的行推进历史区，其余放动态区 */
    const flush = () => {
      flushTimer = null;
      const { rows, columns } = sizeRef.current;
      const budget = layoutBudget(rows);
      const out: TranscriptItem[] = [];
      const width = Math.max(10, columns - PREFIX_COLS);
      if (buffer && md) {
        // Markdown：完成的块整块渲染后固定；代码块逐行固定；未完成的块留在动态区
        out.push(...foldItems());
        const rows = md.renderer.render(md.stream.push(buffer), width);
        buffer = "";
        out.push(...lineItems(rows.map(toAnsi), true));
      } else if (buffer) {
        out.push(...foldItems()); // 正文开始了：思考折叠成一行，放在正文前面
        const { commit, tail } = splitCommittable(buffer, width, budget.tailRows);
        out.push(...lineItems(commit));
        buffer = tail;
      }
      append(...out);
      setLive({ tail: md ? md.stream.pendingText : buffer, first: !firstCommitted, reasoning: reasoningFolded ? "" : reasoning });
    };
    const scheduleFlush = () => {
      flushTimer ??= setTimeout(flush, FLUSH_MS);
    };

    /** 把缓冲里的正文全部固定（工具调用开始、等待确认、回复结束时调用），返回需要追加的条目 */
    const flushAll = (): TranscriptItem[] => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = null;
      if (md) {
        const width = Math.max(10, sizeRef.current.columns - PREFIX_COLS);
        const outputs = [...md.stream.push(buffer), ...md.stream.end()];
        const rows = md.renderer.render(outputs, width);
        buffer = "";
        md = newMd();
        setLive(EMPTY_LIVE);
        const items = rows.length ? [...foldItems(), ...lineItems(rows.map(toAnsi), true)] : foldItems();
        return items;
      }
      const lines = buffer ? buffer.split("\n") : [];
      while (lines.length && lines[lines.length - 1] === "") lines.pop(); // 去掉结尾空行
      buffer = "";
      setLive(EMPTY_LIVE);
      return [...foldItems(), ...lineItems(lines)];
    };

    /** 收尾：剩余正文全部固定，然后写元信息行（整轮统计） */
    const finish = (record: AssistantRecord, turn: TurnStats) => {
      append(...flushAll(), recordItem(record, true, turn));
    };

    /** 执行前确认：把状态行切换成询问，等待 y / n / Esc */
    const confirm = (request: ConfirmRequest) =>
      new Promise<ConfirmDecision>((resolve) => {
        append(...flushAll());
        confirmRef.current = (decision) => {
          confirmRef.current = null;
          setPhase({ kind: "generating", since: Date.now() });
          resolve(decision);
        };
        setPhase({ kind: "confirm", request });
      });

    try {
      for await (const event of agent.runTurn(text, controller.signal, {
        confirm,
        toolPolicy: approvedPlan ? "all" : planMode ? "read_only" : "all",
        mode: planMode ? "plan" : "do",
        planApproved: approvedPlan,
        devMode,
      })) {
        switch (event.type) {
          case "api_request_start":
            setApiCalls(event.count);
            break;
          case "message_start":
            append(recordItem(event.user));
            setStartedAt(Date.parse(event.assistant.meta.createdAt));
            setPhase({ kind: "generating", since: Date.parse(event.assistant.meta.createdAt) });
            setNow(Date.now());
            break;
          case "tool_call_start":
            // 模型开始输出工具调用：已生成的正文先固定，状态行显示“准备参数”
            append(...flushAll());
            setPhase({ kind: "preparing", name: event.name });
            break;
          case "tool_exec_start": {
            const range = event.total > 1 ? `[${event.from === event.to ? event.from : `${event.from}-${event.to}`}/${event.total}] ` : "";
            const what =
              event.calls.length === 1
                ? `${event.calls[0]!.name}(${event.calls[0]!.inputSummary})`
                : [...new Set(event.calls.map((c) => c.name))].map((n) => `${n} ×${event.calls.filter((c) => c.name === n).length}`).join("、");
            // 被“总是允许”规则放行时，状态行显示命中的规则（spec 006 R4）
            const rule = event.calls.length === 1 ? event.calls[0]!.autoAllowedBy : undefined;
            setPhase({ kind: "executing", label: range + what + (rule ? ` · 规则：${rule}` : ""), since: Date.now() });
            setNow(Date.now());
            break;
          }
          case "permission_rule_added":
            append(
              notice(
                event.persisted
                  ? `✓ 已添加规则：${event.key}（已写入权限配置，/permissions 查看或撤销）`
                  : `✓ 已添加规则：${event.key}（配置不可写，仅本次运行有效）`,
              ),
            );
            break;
          case "tool_exec_end":
            append({ key: event.record.meta.id, kind: "record", record: event.record });
            break;
          case "request_start":
            // 工具执行完再次请求模型：新的一段正文重新带 “● ” 前缀，思考内容重新折叠
            firstCommitted = false;
            reasoning = "";
            reasoningFolded = false;
            setPhase({ kind: "generating", since: Date.now() });
            break;
          case "reasoning":
            reasoning += event.text;
            scheduleFlush();
            break;
          case "text":
            buffer += event.text;
            scheduleFlush();
            break;
          case "message_end":
            finish(event.record, event.turn);
            if (planMode && !approvedPlan && event.record.meta.status === "complete" && event.record.content.trim()) {
              planNeedsApproval = true;
            }
            break;
        }
      }
    } finally {
      if (flushTimer) clearTimeout(flushTimer);
      confirmRef.current = null;
      setLive(EMPTY_LIVE);
      setStartedAt(null);
      abortRef.current = null;
      if (planNeedsApproval) {
        planPendingRef.current = true;
        setPlanPending(true);
      }
    }
  };

  approvePlanRef.current = () => {
    void handleSubmit("用户已批准上一条计划，请按计划开始实施。", true);
  };

  // ── 动态区：按终端高度预算渲染，任何一帧都 ≤ rows − 1（spec 003 R6）──
  const budget = layoutBudget(size.rows);
  const reasoningRows = live.reasoning ? tailRows(live.reasoning, size.columns, budget.reasoningRows) : [];
  const tailRowsToShow = !live.tail
    ? []
    : markdown
      ? pendingRows(live.tail, Math.max(10, size.columns - PREFIX_COLS), budget.tailRows)
      : budget.tailRows > 0
        ? hardWrap(live.tail, Math.max(10, size.columns - PREFIX_COLS)).slice(-budget.tailRows)
        : [];
  const secondsSince = (t: number) => `${Math.max(0, Math.floor((now - t) / 1000))}s`;
  const confirming = busy && phase.kind === "confirm" ? phase.request : null;
  const modeLabel = planMode ? "[PLAN]" : "[DEFAULT]";
  const fullDevStatus = `dev · API ${apiCalls} · ${modeLabel}`;
  const devStatus = devMode ? (size.columns >= stringWidth(fullDevStatus) + 4 ? fullDevStatus : modeLabel) : undefined;
  // 确认预览：完整参数，按高度预算截取；放不下时注明省略字数（spec 005 R9b）
  const previewRows = (() => {
    if (!confirming || budget.reasoningRows <= 0) return [];
    const all = confirming.preview.split("\n").flatMap((l) => hardWrap(l, Math.max(10, size.columns - PREFIX_COLS)));
    if (all.length <= budget.reasoningRows) return all;
    const kept = all.slice(0, budget.reasoningRows - 1);
    const omitted = all.slice(budget.reasoningRows - 1).join("").length;
    return [...kept, `… 已省略 ${omitted} 字（完整内容见会话日志）`];
  })();
  const busyLabel = planPending
    ? "y 确认执行计划 / n 取消"
    : !busy
    ? undefined
    : confirming
      ? confirming.toolName === "AddWorkspaceDirectory"
        ? `y 加入本轮 / n 拒绝：${confirming.inputSummary}`
        : // 状态行只有一行，按键提示必须完整可见：有预览时不重复参数；终端太矮没有预览时才带上摘要
        previewRows.length
        ? confirmLabel(
            confirming.toolName,
            confirming.alwaysAllow?.label ?? null,
            // 扣掉 “? ” 和红色警告的宽度（spec 006 §4.3：放不下时从右往左省略，y / n 一定可见）
            size.columns -
              2 -
              (confirming.destructive ? stringWidth(" ⚠ 破坏性操作") : 0) -
              (devStatus ? stringWidth(devStatus) + 2 : 0),
            confirming.permissionChoices,
          )
        : confirming.permissionChoices
          ? `y 本次 / s 本会话 / p 永久 / n 拒绝：${confirming.toolName}(${confirming.inputSummary})`
          : `${confirming.alwaysAllow ? "y 允许 / a 总是 / n 拒绝" : "y 允许 / n 拒绝"}：${confirming.toolName}(${confirming.inputSummary})`
      : phase.kind === "preparing"
        ? `${phase.name} · 准备参数`
        : phase.kind === "executing"
          ? `${phase.label} · 执行中 ${secondsSince(phase.since)}${agent.hasActiveForegroundSubAgent() ? "（b 转后台 / Esc 中断）" : "（Esc 中断）"}`
          : `生成中 · ${secondsSince(phase.kind === "generating" ? phase.since : now)}（Esc 中断）`;
  // 右下角状态：dev / plan 模式优先于会话 ID。
  const conversationId = agent.conversationId;
  const statusLabel = debugMode ? `debug ${modeLabel}` : `${modeLabel} ${conversationId}`;
  const idFits = confirming
    ? false // 确认期间把整行空间留给警告和按键提示
    : busyLabel
    ? budget.footer && size.columns >= 2 + stringWidth(busyLabel) + 2 + stringWidth(statusLabel)
    : budget.footer && size.columns >= stringWidth(statusLabel);
  const rightLabel = devStatus ?? (idFits ? statusLabel : debugMode ? "debug" : modeLabel);

  return (
    <>
      <Static items={items}>{(item) => <TranscriptView key={item.key} item={item} devMode={devMode} />}</Static>
      <Box ref={liveRegionRef} flexDirection="column">
        {confirming && previewRows.length > 0 && (
          <ConfirmPreview
            title={confirming.toolName === "AddWorkspaceDirectory" ? "确认加入本轮工作目录：" : `确认执行 ${confirming.toolName}：`}
            rows={previewRows}
            gap={budget.gaps}
          />
        )}
        {completedReasoning && !confirming && (
          <ReasoningDisclosure
            text={completedReasoning}
            expanded={reasoningExpanded}
            toggleRef={reasoningToggleRef}
          />
        )}
        {!confirming && reasoningRows.length > 0 && <ReasoningStream rows={reasoningRows} gap={budget.gaps} />}
        {tailRowsToShow.length > 0 && <LiveTail rows={tailRowsToShow} first={live.first} gap={budget.gaps} />}
        <PromptInput
          value={input}
          onChange={setInput}
          onSubmit={handleSubmit}
          busyLabel={busyLabel}
          gap={budget.gaps}
          border={budget.inputBorder}
          footer={budget.footer}
          rightLabel={rightLabel}
          commandCompletions={COMMAND_REGISTRY.completions(input)}
          busyTone={confirming || planPending ? "confirm" : "normal"}
          warning={confirming?.destructive ? "⚠ 破坏性操作" : undefined}
        />
      </Box>
    </>
  );
}
