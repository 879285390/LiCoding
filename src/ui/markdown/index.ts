/**
 * Markdown 渲染入口（spec 007）：切块输出 → 屏幕行（ANSI 字符串）。
 * App 的流式渲染和单元检查都走这里，保证两边一致。
 */
import { MarkdownStream, type StreamOutput } from "./blocks.js";
import { isKnownLanguage } from "./highlight.js";
import { codeLabelRow, codeLineRow, renderMarkdown } from "./render.js";
import { seg, toAnsi, type Row } from "./style.js";
import { wrapSegments } from "./wrap.js";

export { MarkdownStream };

/** 一条回复里的渲染状态：负责段落间距（空行延后输出，回复末尾的空行不输出） */
export class MarkdownRenderer {
  private started = false;
  private gapPending = false;

  /** 把切块输出渲染成屏幕行（width 是正文可用宽度） */
  render(outputs: StreamOutput[], width: number): Row[] {
    const rows: Row[] = [];
    const content = (r: Row[]) => {
      if (!r.length) return;
      if (this.started && this.gapPending) rows.push([]);
      this.gapPending = false;
      this.started = true;
      rows.push(...r);
    };
    for (const o of outputs) {
      switch (o.kind) {
        case "gap":
          this.gapPending = true;
          break;
        case "line": {
          const indent = Math.min(o.indent, Math.floor(width / 2));
          const body = renderMarkdown(o.markdown, width - indent);
          content(indent ? body.map((r): Row => [seg(" ".repeat(indent)), ...r]) : body);
          break;
        }
        case "table":
          content(renderMarkdown(o.markdown, width));
          break;
        case "codeStart":
          content([codeLabelRow(o.lang)]);
          break;
        case "codeLine":
          rows.push(codeLineRow(o.linesSoFar, isKnownLanguage(o.lang) ? o.lang : undefined, width));
          break;
        case "codeEnd":
          break;
      }
    }
    return rows;
  }
}

/** 一次性渲染整段 Markdown（与流式使用同一条代码路径，B1） */
export function renderAll(markdown: string, width: number): string[] {
  const stream = new MarkdownStream();
  const renderer = new MarkdownRenderer();
  return [...renderer.render(stream.push(markdown), width), ...renderer.render(stream.end(), width)].map(toAnsi);
}

/** 动态区：未完成的内容按纯文本折行，取最后 maxRows 行（R19） */
export function pendingRows(text: string, width: number, maxRows: number): string[] {
  if (!text || maxRows <= 0) return [];
  const rows = text.split("\n").flatMap((l) => wrapSegments([{ text: l, style: {} }], width));
  return rows.slice(-maxRows).map(toAnsi);
}
