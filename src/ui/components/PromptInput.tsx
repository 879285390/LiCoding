import { Box, Text, useInput } from "ink";
import { useEffect, useState } from "react";
import type { CommandCompletion } from "../../commands/index.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/** 每帧 200ms（每秒 5 帧）。ink-spinner 默认 80ms，每次都会重画动态区，会把总帧率推过 spec 003 R10 的上限 */
const SPINNER_INTERVAL_MS = 200;

function Spinner() {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setFrame((f) => (f + 1) % SPINNER_FRAMES.length), SPINNER_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);
  return <>{SPINNER_FRAMES[frame]}</>;
}

interface Props {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (v: string) => void;
  /** 有值表示正在生成，显示该文字（如 "生成中 · 3s（Esc 中断）"） */
  busyLabel?: string;
  /** 上方是否留一行空行（终端太矮时关闭，见 layoutBudget） */
  gap: boolean;
  /** 是否画边框（边框占 3 行，终端太矮时关闭） */
  border: boolean;
  /** 空闲时是否在输入框下方留出右下角那一行（spec 004） */
  footer: boolean;
  /** 右下角显示的文字（会话 ID 或模式状态）。undefined 表示放不下，不显示 */
  rightLabel?: string;
  /** confirm：等待用户确认工具调用（显示 ? 而不是转圈，文字高亮）；warning：红色警告（破坏性操作） */
  busyTone?: "normal" | "confirm";
  warning?: string;
  commandCompletions?: CommandCompletion[];
}

/**
 * 自研单行输入框。
 * 不用 ink-text-input 的原因：它只把 key.return（\r）当作提交，
 * 而终端在某些时序下会把回车转换成 \n（Ink 解析为 "enter"），导致回车被当成文本插入。
 * 这里把 \r 和 \n 都视为提交，并支持光标左右移动。
 */
export function PromptInput({ value, onChange, onSubmit, busyLabel, gap, border, footer, rightLabel, busyTone = "normal", warning, commandCompletions = [] }: Props) {
  const [cursor, setCursor] = useState(0);
  const [completionMenu, setCompletionMenu] = useState<CommandCompletion[]>([]);
  const [completionSelection, setCompletionSelection] = useState(0);
  // 外部清空 value 时，光标不能越界
  const pos = Math.min(cursor, value.length);

  useInput(
    (input, key) => {
      if (completionMenu.length && (key.upArrow || key.downArrow)) {
        setCompletionSelection((current) => (current + (key.downArrow ? 1 : -1) + completionMenu.length) % completionMenu.length);
        return;
      }
      if (completionMenu.length && key.return) {
        const choice = completionMenu[completionSelection];
        if (choice) {
          const completed = `/${choice.insert} `;
          onChange(completed);
          setCursor(completed.length);
        }
        setCompletionMenu([]);
        return;
      }
      if (completionMenu.length && key.escape) {
        setCompletionMenu([]);
        return;
      }
      if (key.tab) {
        if (commandCompletions.length === 1) {
          const completed = `/${commandCompletions[0]!.insert} `;
          onChange(completed);
          setCursor(completed.length);
          setCompletionMenu([]);
        } else if (commandCompletions.length > 1) {
          setCompletionMenu(commandCompletions);
          setCompletionSelection(0);
        }
        return;
      }
      if (key.return || input.includes("\r") || input.includes("\n")) {
        // 一个数据块里可能是「文字 + 回车」（如粘贴），先把回车前的文字收进来
        const before = input.split(/[\r\n]/)[0] ?? "";
        const finalValue = value.slice(0, pos) + (key.return ? "" : before) + value.slice(pos);
        setCursor(0);
        setCompletionMenu([]);
        onSubmit(finalValue);
        return;
      }
      if (key.leftArrow) return setCursor(Math.max(0, pos - 1));
      if (key.rightArrow) return setCursor(Math.min(value.length, pos + 1));
      if (key.backspace || key.delete) {
        setCompletionMenu([]);
        if (pos === 0) return;
        onChange(value.slice(0, pos - 1) + value.slice(pos));
        return setCursor(pos - 1);
      }
      // 忽略其他控制键（上下箭头、Tab、Ctrl 组合等）
      if (key.upArrow || key.downArrow || key.ctrl || key.meta || key.escape) return;
      if (!input) return;
      setCompletionMenu([]);
      onChange(value.slice(0, pos) + input + value.slice(pos));
      setCursor(pos + input.length);
    },
    { isActive: busyLabel === undefined },
  );

  if (busyLabel !== undefined) {
    // 状态行严格只占 1 行：截断而不是折行
    return (
      <Box marginTop={gap ? 1 : 0} justifyContent="space-between">
        <Box flexShrink={1}>
          <Text wrap="truncate-end">
            {busyTone === "confirm" ? (
              <>
                <Text color="yellow">?</Text>
                {/* 警告放在最前面：状态行被截断时，最先保住的是警告和按键提示 */}
                {warning && <Text color="red"> {warning}</Text>}
                <Text> {busyLabel}</Text>
              </>
            ) : (
              <>
                <Text color="cyan">
                  <Spinner />
                </Text>
                <Text dimColor> {busyLabel}</Text>
              </>
            )}
          </Text>
        </Box>
        {rightLabel && (
          <Box flexShrink={0} marginLeft={2}>
            <Text dimColor>{rightLabel}</Text>
          </Box>
        )}
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Box
        marginTop={gap ? 1 : 0}
        borderStyle={border ? "round" : undefined}
        borderColor="gray"
        paddingX={border ? 1 : 0}
      >
        <Text color="cyan">{"> "}</Text>
        {value.length === 0 ? (
          <Text>
            <Text inverse> </Text>
            <Text dimColor>输入问题，/help 查看命令</Text>
          </Text>
        ) : (
          <Text>
            {value.slice(0, pos)}
            <Text inverse>{value[pos] ?? " "}</Text>
            {value.slice(pos + 1)}
          </Text>
        )}
      </Box>
      {completionMenu.length > 0 && (
        <Box flexDirection="column" marginLeft={2}>
          {completionMenu.slice(0, 6).map((item, index) => (
            <Text key={`${item.name}-${index}`} color={index === completionSelection ? "cyan" : undefined}>
              {index === completionSelection ? "> " : "  "} /{item.insert}  {item.description}
            </Text>
          ))}
          {completionMenu.length > 6 && <Text dimColor>  …… 还有 {completionMenu.length - 6} 项</Text>}
        </Box>
      )}
      {/* 右下角：会话 ID（spec 004） */}
      {footer && rightLabel && (
        <Box justifyContent="flex-end">
          <Text dimColor>{rightLabel}</Text>
        </Box>
      )}
    </Box>
  );
}
