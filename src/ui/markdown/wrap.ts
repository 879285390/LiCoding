/**
 * 带避头尾规则的折行（spec 007 R11–R16）。
 *
 * 根因：Ink 的 wrap-ansi 只在空格处断行，没有空格的长串在第 N 列硬切，
 * 于是“、”跑到行首、英文单词被切开。这里自己折行：
 * - 中文字符之间可以断行（R14）
 * - 英文单词 / 数字 / 路径作为整体，不切开；只有比一行还宽时才硬切（R13）
 * - 行首禁止出现收尾标点：把上一行最后一个字带下来（R11）
 * - 行尾禁止出现开括号：把它移到下一行（R12）
 * - 每行宽度 ≤ width（R15）；样式按片段保留（R16）
 */
import stringWidth from "string-width";
import type { Row, Seg, Style } from "./style.js";

/** 行首禁止的字符（收尾标点） */
export const NO_START = new Set([..."、。，．,.：:；;！!？?）)］]｝}】」』》〉”’…‥%‰℃ー"]);
/** 行尾禁止的字符（开括号、左引号） */
export const NO_END = new Set([..."（(［[｛{【「『《〈“‘"]);

/** 一个不可再分的排版单位 */
interface Unit {
  text: string;
  style: Style;
  width: number;
  kind: "word" | "space" | "char" | "newline";
}

/** 单词：字母、数字、路径符号，以及半角括号和上下标数字（O(n)、f(x)、O(n²) 作为整体不切开） */
const WORD_RE = /[A-Za-z0-9_\-./:@#%&=?+~$\\()\[\]²³¹⁰⁴-⁹₀-₉]+/y;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function toUnits(segs: Seg[]): Unit[] {
  const units: Unit[] = [];
  for (const { text, style } of segs) {
    let i = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\n") {
        units.push({ text: "\n", style, width: 0, kind: "newline" });
        i++;
        continue;
      }
      if (ch === " " || ch === "\t") {
        units.push({ text: " ", style, width: 1, kind: "space" });
        i++;
        continue;
      }
      WORD_RE.lastIndex = i;
      const m = WORD_RE.exec(text);
      if (m) {
        units.push({ text: m[0], style, width: stringWidth(m[0]), kind: "word" });
        i += m[0].length;
        continue;
      }
      // 其他字符（中文、标点、emoji）逐个字形
      const { segment } = graphemes.segment(text.slice(i))[Symbol.iterator]().next().value!;
      units.push({ text: segment, style, width: stringWidth(segment), kind: "char" });
      i += segment.length;
    }
  }
  return units;
}

/** 把一个超宽的单词按宽度切成若干段；切点不落在收尾标点前面（避免下一段以 ? : 等开头） */
function splitWord(u: Unit, width: number): Unit[] {
  const chars = [...graphemes.segment(u.text)].map((g) => g.segment);
  const out: Unit[] = [];
  let cur: string[] = [];
  let w = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const sw = stringWidth(ch);
    if (w + sw > width && cur.length) {
      // 下一段会以收尾标点开头：把当前段最后一个字符一起带过去
      if (NO_START.has(ch) && cur.length > 1) {
        const moved = cur.pop()!;
        w -= stringWidth(moved);
        out.push({ ...u, text: cur.join(""), width: w });
        cur = [moved];
        w = stringWidth(moved);
      } else {
        out.push({ ...u, text: cur.join(""), width: w });
        cur = [];
        w = 0;
      }
    }
    cur.push(ch);
    w += sw;
  }
  if (cur.length) out.push({ ...u, text: cur.join(""), width: w });
  return out;
}

/** 从单词末尾拆出最后一个字符（避头尾时只需要带下一个字） */
function splitLastChar(u: Unit): [Unit, Unit] {
  const parts = [...graphemes.segment(u.text)].map((g) => g.segment);
  const last = parts.pop()!;
  const head = parts.join("");
  return [
    { ...u, text: head, width: stringWidth(head) },
    { ...u, text: last, width: stringWidth(last), kind: "char" },
  ];
}

const firstChar = (u: Unit) => [...u.text][0] ?? "";
const lastChar = (u: Unit) => [...u.text].at(-1) ?? "";

/** 合并相邻同样式的单位，得到一行片段 */
function toRow(units: Unit[]): Row {
  const row: Seg[] = [];
  for (const u of units) {
    const last = row.at(-1);
    if (last && last.style === u.style) last.text += u.text;
    else row.push({ text: u.text, style: u.style });
  }
  return row;
}

/**
 * 把片段折成若干行。
 * @param width 可用宽度（已扣除前缀）
 */
export function wrapSegments(segs: Seg[], width: number): Row[] {
  const w = Math.max(4, width);
  const rows: Unit[][] = [];
  let line: Unit[] = [];
  let used = 0;

  const pushLine = () => {
    // 行尾的空格不保留
    while (line.length && line.at(-1)!.kind === "space") used -= line.pop()!.width;
    rows.push(line);
    line = [];
    used = 0;
  };

  const queue = toUnits(segs);
  while (queue.length) {
    const u = queue.shift()!;
    if (u.kind === "newline") {
      pushLine();
      continue;
    }
    if (u.kind === "space" && line.length === 0 && rows.length > 0) continue; // 续行开头不留空格
    if (used + u.width <= w) {
      line.push(u);
      used += u.width;
      continue;
    }
    // 放不下
    if (u.kind === "space") {
      pushLine();
      continue;
    }
    if (u.kind === "word" && u.width > w) {
      // 比一行还宽的单词：先填满当前行剩余空间，再按整行切（R13）
      const room = w - used;
      const parts = room >= 2 ? splitWord(u, room) : [];
      if (parts.length > 1) {
        const first = parts[0]!;
        line.push(first);
        used += first.width;
        queue.unshift({ ...u, text: u.text.slice(first.text.length), width: u.width - first.width });
        pushLine();
      } else {
        if (line.length) pushLine();
        queue.unshift(...splitWord(u, w));
        const head = queue.shift()!;
        line.push(head);
        used = head.width;
        pushLine();
      }
      continue;
    }

    // 普通换行点：u 放到下一行，并处理避头尾
    const carry: Unit[] = [u];
    // R11：下一行会以收尾标点开头 → 从上一行往回带字，直到下一行的开头不是收尾标点
    if (NO_START.has(firstChar(u))) {
      // 行尾的空格不算字（续行开头的空格会被丢掉，带下去也没用）
      while (line.length && line.at(-1)!.kind === "space") used -= line.pop()!.width;
      for (let guard = 0; guard < 8 && NO_START.has(firstChar(carry[0]!)); guard++) {
        const prev = line.at(-1);
        if (!prev || prev.kind === "space") break;
        const carryWidth = carry.reduce((n, c) => n + c.width, 0);
        if (prev.kind === "word" && line.length > 1 && prev.width + carryWidth <= w) {
          // 整个单词能和标点一起放进下一行：整体带下去，不拆开（O(n³)，不会变成 O(n / ³)，）
          line.pop();
          used -= prev.width;
          carry.unshift(prev);
        } else if (prev.kind === "word" && [...prev.text].length > 1) {
          // 放不下（或这一行只有这一个单词）：只拆出最后一个字符带下去
          line.pop();
          used -= prev.width;
          const [head, last] = splitLastChar(prev);
          line.push(head);
          used += head.width;
          carry.unshift(last);
        } else if (line.length > 1) {
          line.pop();
          used -= prev.width;
          carry.unshift(prev);
        } else break; // 这一行只剩一个字，再带就空了：放弃（极端情况）
      }
    }
    // R12：行尾是开括号 → 移到下一行
    while (line.length > 1 && NO_END.has(lastChar(line.at(-1)!))) {
      const prev = line.pop()!;
      used -= prev.width;
      carry.unshift(prev);
    }
    pushLine();
    queue.unshift(...carry);
  }
  if (line.length || rows.length === 0) pushLine();
  return rows.map(toRow);
}
