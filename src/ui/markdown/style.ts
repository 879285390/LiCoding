/**
 * 带样式的文字片段（spec 007）。
 * 渲染器只产生片段，不直接拼 ANSI 码；折行在片段上进行，最后每一行再转成 ANSI 字符串。
 * 这样折行处的样式关闭 / 重新打开天然正确（R16）。
 * 颜色只用终端 16 色基础色，跟随终端主题（Q3）。
 */
import stringWidth from "string-width";

export type Color = "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "gray";

export interface Style {
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: Color;
}

export interface Seg {
  text: string;
  style: Style;
}

export type Row = Seg[];

const COLOR_CODE: Record<Color, number> = { red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, gray: 90 };

export const seg = (text: string, style: Style = {}): Seg => ({ text, style });

export function merge(a: Style, b: Style): Style {
  return { ...a, ...b };
}

function open(s: Style): string {
  const codes: number[] = [];
  if (s.bold) codes.push(1);
  if (s.dim) codes.push(2);
  if (s.italic) codes.push(3);
  if (s.underline) codes.push(4);
  if (s.strike) codes.push(9);
  if (s.color) codes.push(COLOR_CODE[s.color]);
  return codes.length ? `\x1b[${codes.join(";")}m` : "";
}

/** 一行片段 → ANSI 字符串；每个片段独立开关样式，行尾一定是复位状态 */
export function toAnsi(row: Row): string {
  return row.map((s) => (open(s.style) ? `${open(s.style)}${s.text}\x1b[0m` : s.text)).join("");
}

export const rowWidth = (row: Row): number => row.reduce((w, s) => w + stringWidth(s.text), 0);
export const rowText = (row: Row): string => row.map((s) => s.text).join("");
