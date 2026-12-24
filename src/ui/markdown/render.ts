/**
 * Markdown 渲染（spec 007 R1–R10）：marked 的 token → 已折好的屏幕行（片段）。
 * 只用 marked 的 lexer；渲染和折行自己做，Ink 不再参与折行。
 */
import { marked, type Token, type Tokens } from "marked";
import stringWidth from "string-width";
import { CODE_COLOR, highlightLastLine, isKnownLanguage } from "./highlight.js";
import { merge, rowWidth, seg, type Row, type Seg, type Style } from "./style.js";
import { wrapSegments } from "./wrap.js";

const DIM: Style = { dim: true };

// ───────────── 行内 ─────────────

function inline(tokens: Token[] | undefined, base: Style = {}): Seg[] {
  const out: Seg[] = [];
  for (const t of tokens ?? []) {
    switch (t.type) {
      case "text": {
        const tt = t as Tokens.Text;
        if (tt.tokens?.length) out.push(...inline(tt.tokens, base));
        else out.push(seg(decodeEntities(tt.text), base));
        break;
      }
      case "escape":
        out.push(seg((t as Tokens.Escape).text, base));
        break;
      case "strong":
        out.push(...inline((t as Tokens.Strong).tokens, merge(base, { bold: true })));
        break;
      case "em":
        out.push(...inline((t as Tokens.Em).tokens, merge(base, { italic: true })));
        break;
      case "del":
        out.push(...inline((t as Tokens.Del).tokens, merge(base, { strike: true })));
        break;
      case "codespan":
        out.push(seg(decodeEntities((t as Tokens.Codespan).text), merge(base, { color: CODE_COLOR })));
        break;
      case "br":
        out.push(seg("\n", base));
        break;
      case "link": {
        const link = t as Tokens.Link;
        const text = inline(link.tokens, merge(base, { underline: true, color: "blue" }));
        out.push(...text);
        // 文字和 url 相同时只显示一次（R7）
        if (text.map((s) => s.text).join("") !== link.href) out.push(seg(` (${link.href})`, merge(base, DIM)));
        break;
      }
      case "image": {
        const img = t as Tokens.Image;
        out.push(seg(`[图片: ${img.text || img.href}]`, merge(base, DIM)), seg(` (${img.href})`, merge(base, DIM)));
        break;
      }
      default:
        // html 标签等：原样显示（R10）
        out.push(seg("raw" in t ? String(t.raw) : "", base));
    }
  }
  return out;
}

const ENTITY: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const decodeEntities = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (m) => ENTITY[m] ?? m);

// ───────────── 块 ─────────────

/** 带前缀折行：第一行用 first 前缀，后续行用 rest 前缀 */
function wrapWithPrefix(segs: Seg[], width: number, first: Seg[], rest: Seg[]): Row[] {
  const prefixWidth = Math.max(rowWidth(first), rowWidth(rest));
  return wrapSegments(segs, width - prefixWidth).map((row, i) => [...(i === 0 ? first : rest), ...row]);
}

/** 代码行：不折行，超宽截断并以 … 结尾（Q4） */
export function truncateRow(row: Row, width: number): Row {
  if (rowWidth(row) <= width) return row;
  const out: Row = [];
  let used = 0;
  for (const s of row) {
    let text = "";
    for (const ch of s.text) {
      const w = stringWidth(ch);
      if (used + w > width - 1) break;
      text += ch;
      used += w;
    }
    if (text) out.push({ text, style: s.style });
    if (used >= width - 1 || text.length < s.text.length) break;
  }
  out.push(seg("…", DIM));
  return out;
}

export const codeLabelRow = (lang: string | undefined): Row => [seg(lang || "code", DIM)];

/** 渲染代码块中的一行（流式逐行固定时使用，R18） */
export function codeLineRow(linesSoFar: string[], lang: string | undefined, width: number): Row {
  const body = highlightLastLine(linesSoFar, lang);
  return [seg("│ ", DIM), ...truncateRow(body, width - 2)];
}

function renderCode(t: Tokens.Code, width: number): Row[] {
  const lines = t.text.replace(/\n$/, "").split("\n");
  const rows: Row[] = [codeLabelRow(t.lang || undefined)];
  // 一次性渲染时，逐行高亮的结果与流式一致（B1）
  for (let i = 0; i < lines.length; i++) rows.push(codeLineRow(lines.slice(0, i + 1), isKnownLanguage(t.lang) ? t.lang : undefined, width));
  return rows;
}

function renderList(t: Tokens.List, width: number): Row[] {
  const rows: Row[] = [];
  const start = typeof t.start === "number" ? t.start : 1;
  t.items.forEach((item, i) => {
    let marker = t.ordered ? `${start + i}. ` : "• ";
    const tokens = [...item.tokens];
    if (tokens[0]?.type === "checkbox") {
      marker = (tokens.shift() as { checked?: boolean }).checked ? "☑ " : "☐ ";
    }
    const indent = " ".repeat(stringWidth(marker));
    const blockRows = renderBlocks(tokens, width - indent.length, { tight: true });
    blockRows.forEach((row, j) =>
      rows.push([seg(j === 0 ? marker : indent, j === 0 && !t.ordered && !item.task ? { color: "cyan" } : {}), ...row]),
    );
  });
  return rows;
}

function renderTable(t: Tokens.Table, width: number): Row[] {
  const cols = t.header.length;
  const cell = (c: Tokens.TableCell) => inline(c.tokens);
  const natural = Array.from({ length: cols }, (_, i) =>
    Math.max(3, rowWidth(cell(t.header[i]!)), ...t.rows.map((r) => (r[i] ? rowWidth(cell(r[i])) : 0))),
  );
  const border = cols + 1; // │ 的数量
  const padding = cols * 2; // 每格左右各 1 个空格
  const available = width - border - padding;
  if (available < cols * 3) return rawRows(t.raw, width); // 列太多放不下（Q5）

  // 列宽：先按自然宽度；超出时从最宽的列开始收缩，每列至少 3（单元格内容折行，R9）
  const widths = [...natural];
  while (widths.reduce((a, b) => a + b, 0) > available) {
    const i = widths.indexOf(Math.max(...widths));
    if (widths[i]! <= 3) return rawRows(t.raw, width);
    widths[i]!--;
  }

  const line = (l: string, m: string, r: string): Row => [seg(l + widths.map((w) => "─".repeat(w + 2)).join(m) + r, DIM)];
  const rowOf = (cells: Tokens.TableCell[], header: boolean): Row[] => {
    const wrapped = widths.map((w, i) => (cells[i] ? wrapSegments(inline(cells[i]!.tokens, header ? { bold: true } : {}), w) : [[]]));
    const height = Math.max(...wrapped.map((c) => c.length));
    const out: Row[] = [];
    for (let h = 0; h < height; h++) {
      const r: Row = [seg("│", DIM)];
      widths.forEach((w, i) => {
        const content = wrapped[i]![h] ?? [];
        const pad = w - rowWidth(content);
        const align = t.align[i];
        const left = align === "right" ? pad : align === "center" ? Math.floor(pad / 2) : 0;
        r.push(seg(" ".repeat(1 + left)), ...content, seg(" ".repeat(1 + pad - left)), seg("│", DIM));
      });
      out.push(r);
    }
    return out;
  };
  return [
    line("┌", "┬", "┐"),
    ...rowOf(t.header, true),
    line("├", "┼", "┤"),
    ...t.rows.flatMap((r) => rowOf(r, false)),
    line("└", "┴", "┘"),
  ];
}

function rawRows(raw: string, width: number): Row[] {
  return raw.replace(/\n$/, "").split("\n").flatMap((l) => wrapSegments([seg(l)], width));
}

function renderBlocks(tokens: Token[], width: number, opts: { tight?: boolean } = {}): Row[] {
  const rows: Row[] = [];
  let first = true;
  for (const t of tokens) {
    if (t.type === "space" || t.type === "def") continue;
    // 块与块之间空一行；列表项内部（tight）不空行
    if (!first && !opts.tight) rows.push([]);
    first = false;
    switch (t.type) {
      case "heading": {
        const h = t as Tokens.Heading;
        const style: Style = h.depth <= 2 ? { bold: true, color: "cyan" } : { bold: true };
        rows.push(...wrapSegments(inline(h.tokens, style), width));
        break;
      }
      case "paragraph":
        rows.push(...wrapSegments(inline((t as Tokens.Paragraph).tokens), width));
        break;
      case "text": {
        const tt = t as Tokens.Text;
        rows.push(...wrapSegments(tt.tokens ? inline(tt.tokens) : [seg(tt.text)], width));
        break;
      }
      case "code":
        rows.push(...renderCode(t as Tokens.Code, width));
        break;
      case "list":
        rows.push(...renderList(t as Tokens.List, width));
        break;
      case "blockquote": {
        const inner = renderBlocks((t as Tokens.Blockquote).tokens, width - 2);
        rows.push(...inner.map((r): Row => [seg("▎ ", DIM), ...r.map((s) => ({ ...s, style: merge(s.style, DIM) }))]));
        break;
      }
      case "hr":
        rows.push([seg("─".repeat(width), DIM)]);
        break;
      case "table":
        rows.push(...renderTable(t as Tokens.Table, width));
        break;
      default:
        // html 块等：原样显示（R10）
        rows.push(...rawRows("raw" in t ? String(t.raw) : "", width));
    }
  }
  return rows;
}

/**
 * 渲染一个完整的 Markdown 块（或多个块）为屏幕行。
 * 任何异常都回退为原文显示，绝不丢内容（R10）。
 */
export function renderMarkdown(markdown: string, width: number): Row[] {
  try {
    return renderBlocks(marked.lexer(markdown, { gfm: true }), width);
  } catch {
    return rawRows(markdown, width);
  }
}

export { wrapWithPrefix };
