/**
 * 代码高亮（spec 007 R4 / R18 / §4.4）。
 * highlight.js 输出带 <span class="hljs-xxx"> 的 HTML，这里解析成样式片段，再按类名映射成终端 16 色。
 *
 * 逐行高亮：highlight.js 11 去掉了 continuation，不能“接着上一行的状态”高亮。
 * 所以每一行都把代码块从开头（最多最近 300 行）到这一行一起高亮，只取最后一行的结果，
 * 这样多行注释、模板字符串等跨行结构也能正确着色。
 */
import hljs from "highlight.js/lib/common";
import type { Color, Row, Seg, Style } from "./style.js";

const CONTEXT_LINES = 300;

/** hljs 类名 → 样式（按第一个匹配的类名） */
const CLASS_STYLE: [RegExp, Style][] = [
  [/^hljs-(comment|quote)$/, { color: "gray", italic: true }],
  [/^hljs-(keyword|selector-tag|built_in|type|doctag)$/, { color: "magenta" }],
  [/^hljs-(string|regexp|addition|template-tag|template-variable)$/, { color: "green" }],
  [/^hljs-(number|literal|symbol|bullet|link)$/, { color: "yellow" }],
  [/^hljs-(title|section|name|selector-id|selector-class)$/, { color: "blue" }],
  [/^hljs-(attr|attribute|property|variable|params)$/, { color: "cyan" }],
  [/^hljs-(meta|meta-keyword)$/, { color: "gray" }],
  [/^hljs-deletion$/, { color: "red" }],
  [/^hljs-(strong)$/, { bold: true }],
  [/^hljs-(emphasis)$/, { italic: true }],
];

function styleFor(classes: string): Style {
  for (const cls of classes.split(/\s+/)) {
    // hljs 11 会输出 "hljs-title function_" 这样的组合，取 hljs- 开头的那个
    for (const [re, style] of CLASS_STYLE) if (re.test(cls)) return style;
  }
  return {};
}

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#x27;": "'", "&#39;": "'" };
const decode = (s: string) => s.replace(/&(lt|gt|amp|quot|#x27|#39);/g, (m) => ENTITIES[m] ?? m);

/** hljs 的 HTML → 按换行切分的片段行 */
function htmlToRows(html: string): Row[] {
  const rows: Row[] = [[]];
  const stack: Style[] = [{}];
  const re = /<span class="([^"]+)">|<\/span>|([^<]+)/g;
  for (const m of html.matchAll(re)) {
    if (m[1] !== undefined) {
      stack.push({ ...stack.at(-1), ...styleFor(m[1]) });
    } else if (m[0] === "</span>") {
      if (stack.length > 1) stack.pop();
    } else {
      const lines = decode(m[2]!).split("\n");
      lines.forEach((text, i) => {
        if (i > 0) rows.push([]);
        if (text) rows.at(-1)!.push({ text, style: stack.at(-1)! } satisfies Seg);
      });
    }
  }
  return rows;
}

export function isKnownLanguage(lang: string | undefined): boolean {
  return !!lang && !!hljs.getLanguage(lang);
}

/**
 * 高亮代码块中的最后一行。
 * @param lines 代码块从开头到当前行（含）的所有行
 */
export function highlightLastLine(lines: string[], lang: string | undefined): Row {
  const last = lines.at(-1) ?? "";
  if (!isKnownLanguage(lang)) return last ? [{ text: last, style: {} }] : [];
  try {
    const context = lines.slice(-CONTEXT_LINES).join("\n");
    const rows = htmlToRows(hljs.highlight(context, { language: lang!, ignoreIllegals: true }).value);
    return rows.at(-1) ?? [];
  } catch {
    return last ? [{ text: last, style: {} }] : [];
  }
}

export const CODE_COLOR: Color = "yellow";
