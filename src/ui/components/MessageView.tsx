import { Box, Text } from "ink";
import type { Ref } from "react";
import type { DOMElement } from "ink";
import type { TurnStats } from "../../core/agent.js";
import { assertNever, type AssistantRecord, type MessageRecord, type ToolRecord } from "../../core/message.js";
import { describeMeta, describeTool } from "../format.js";

/**
 * 历史区（<Static>）里的条目。
 * record 是会话记录；banner / notice / reasoning 是纯 UI 元素，不属于会话（spec 002 R18）。
 */
export type TranscriptItem =
  | { key: string; kind: "banner"; text: string }
  | { key: string; kind: "notice"; text: string }
  /** 流式过程中已经固定的一行正文（spec 003：正文只追加、写一次） */
  /** preWrapped：已经按避头尾规则折好的行（spec 007），交给 Ink 时只截断、不再折行 */
  | { key: string; kind: "assistant-line"; text: string; first: boolean; preWrapped?: boolean }
  /** contentShown：正文已经通过 assistant-line 显示过，这里只渲染元信息行 */
  | { key: string; kind: "record"; record: MessageRecord; contentShown?: boolean; turn?: TurnStats };

/**
 * 动态区：思考预览。rows 已按终端宽度和高度预算截好，每行强制截断为 1 行，
 * 保证整块高度 = 1 + rows.length（spec 003 R6）。
 */
export function ReasoningStream({ rows, gap }: { rows: string[]; gap: boolean }) {
  return (
    <Box marginTop={gap ? 1 : 0} flexDirection="column">
      <Text dimColor italic wrap="truncate-end">
        ✻ 思考中…
      </Text>
      {rows.map((row, i) => (
        <Text key={i} dimColor wrap="truncate-end">
          {row}
        </Text>
      ))}
    </Box>
  );
}

export function ReasoningDisclosure({
  text,
  expanded,
  toggleRef,
}: {
  text: string;
  expanded: boolean;
  toggleRef: Ref<DOMElement>;
}) {
  return (
    <Box flexDirection="column">
      {expanded && <Text dimColor wrap="wrap">{text}</Text>}
      <Box ref={toggleRef}>
        <Text color="cyan">✻ 已思考 {text.length} 字（点击{expanded ? "收起" : "展开"}）</Text>
      </Box>
    </Box>
  );
}

/** 动态区：正文还没写完的那一小段。rows 已截好，高度 = rows.length */
/** 动态区：确认前的参数预览（spec 005 R9b）。rows 已按高度预算截好 */
export function ConfirmPreview({ title, rows, gap }: { title: string; rows: string[]; gap: boolean }) {
  return (
    <Box marginTop={gap ? 1 : 0} flexDirection="column">
      <Text color="yellow" wrap="truncate-end">
        {title}
      </Text>
      {rows.map((row, i) => (
        <Text key={i} wrap="truncate-end">
          {"  "}
          {row}
        </Text>
      ))}
    </Box>
  );
}

export function LiveTail({ rows, first, gap }: { rows: string[]; first: boolean; gap: boolean }) {
  return (
    <Box marginTop={first && gap ? 1 : 0} flexDirection="column">
      {rows.map((row, i) => (
        <Text key={i} wrap="truncate-end">
          {first && i === 0 ? <Text color="cyan">{"● "}</Text> : "  "}
          {row}
        </Text>
      ))}
    </Box>
  );
}

/** 已固定的一行正文：第一行带 “● ” 前缀，后续行缩进对齐 */
function AssistantLine({ text, first, preWrapped }: { text: string; first: boolean; preWrapped?: boolean }) {
  return (
    <Box marginTop={first ? 1 : 0}>
      <Text color="cyan">{first ? "● " : "  "}</Text>
      <Box flexShrink={1}>
        <Text wrap={preWrapped ? "truncate-end" : "wrap"}>{text || " "}</Text>
      </Box>
    </Box>
  );
}

/** 回复下方的元信息行（不包含任何 ID，spec 002 R16） */
export function MetaLine({ record, turn }: { record: AssistantRecord; turn?: TurnStats }) {
  const { text, tone } = describeMeta(record, turn);
  return (
    <Box paddingLeft={2}>
      {tone === "error" ? (
        <Text color="red">{text}</Text>
      ) : tone === "warn" ? (
        <Text color="yellow">{text}</Text>
      ) : (
        <Text dimColor>{text}</Text>
      )}
    </Box>
  );
}

/** 工具摘要行（spec 005 R21） */
function ToolLine({ record, devMode }: { record: ToolRecord; devMode: boolean }) {
  const { text, tone } = describeTool(record);
  const color = tone === "error" ? "red" : tone === "denied" ? "yellow" : undefined;
  let params = "";
  if (devMode) {
    try {
      params = JSON.stringify(record.input, null, 2) ?? String(record.input);
    } catch {
      params = String(record.input);
    }
    if (params.length > 4000) params = `${params.slice(0, 4000)}\n…（参数已截断）`;
  }
  return (
    <Box paddingLeft={2} flexDirection="column">
      {color ? <Text color={color}>{text}</Text> : <Text dimColor>{text}</Text>}
      {devMode && params.split("\n").map((line, i) => <Text key={i} dimColor wrap="wrap">{i === 0 ? "  参数：" : "    "}{line}</Text>)}
    </Box>
  );
}

function RecordView({ record, contentShown, turn, devMode }: { record: MessageRecord; contentShown?: boolean; turn?: TurnStats; devMode: boolean }) {
  switch (record.role) {
    case "system":
      return null; // 系统提示词不展示
    case "user":
      return (
        <Box marginTop={1}>
          <Text color="gray">{"> "}</Text>
          <Text>{record.content}</Text>
        </Box>
      );
    case "assistant":
      return (
        <Box flexDirection="column">
          {!contentShown && record.content && <AssistantLine text={record.content} first />}
          <MetaLine record={record} turn={turn} />
        </Box>
      );
    case "tool":
      return <ToolLine record={record} devMode={devMode} />;
    default:
      return assertNever(record, "消息角色");
  }
}

export function TranscriptView({ item, devMode = false }: { item: TranscriptItem; devMode?: boolean }) {
  switch (item.kind) {
    case "banner":
      return (
        <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column">
          <Text color="cyan" bold>
            ✻ LiCoding
          </Text>
          <Text dimColor>{item.text}</Text>
        </Box>
      );
    case "notice":
      return (
        <Box marginTop={1}>
          <Text dimColor>{item.text}</Text>
        </Box>
      );
    case "assistant-line":
      return <AssistantLine text={item.text} first={item.first} preWrapped={item.preWrapped} />;
    case "record":
      return <RecordView record={item.record} contentShown={item.contentShown} turn={item.turn} devMode={devMode} />;
    default:
      return assertNever(item, "界面条目");
  }
}
