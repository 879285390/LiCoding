/**
 * 流式输出的显示切分（纯函数，不依赖 React）。
 *
 * 设计原则（spec 003）：终端只能往后追加，滚出可见区域的内容无法再修改。
 * 因此正文“写完一行就固定”（推进 <Static>，只写一次）；
 * 动态区只保留还没写完的一小段和状态行，高度按终端行数严格限制。
 */
import stringWidth from "string-width";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** 按显示宽度硬切成若干段，每段宽度 ≤ width（中文按 2 列；不会切开一个字符或 emoji） */
export function hardWrap(line: string, width: number): string[] {
  if (width <= 0) return [line];
  const out: string[] = [];
  let cur = "";
  let w = 0;
  for (const { segment } of graphemes.segment(line)) {
    const sw = stringWidth(segment);
    if (w + sw > width && cur) {
      out.push(cur);
      cur = "";
      w = 0;
    }
    cur += segment;
    w += sw;
  }
  out.push(cur);
  return out;
}

/**
 * 把流式缓冲切成「可以固定的行」和「留在动态区的尾部」。
 * - 遇到 \n 的完整行：全部固定
 * - 尾部（还没写完的那一行）宽度超过 width × maxTailRows：按宽度切下整段固定，只留最后不满一行的部分
 *
 * 不变量：commit.join("\n") + (有换行 ? "\n" : "") + tail 能还原出原文；tail 宽度 ≤ width × max(1, maxTailRows)
 */
export function splitCommittable(
  buffer: string,
  width: number,
  maxTailRows: number,
): { commit: string[]; tail: string; tailIsContinuation: boolean } {
  const parts = buffer.split("\n");
  let tail = parts.pop() ?? "";
  const commit = parts;
  // 切下来的段和后面的尾部属于同一个逻辑行（视觉上是折行），供调用方决定前缀
  let tailIsContinuation = false;
  if (stringWidth(tail) > width * Math.max(1, maxTailRows)) {
    const chunks = hardWrap(tail, width);
    tail = chunks.pop() ?? "";
    commit.push(...chunks);
    tailIsContinuation = true;
  }
  return { commit, tail, tailIsContinuation };
}

/** 文本按宽度折行后的最后 maxRows 个屏幕行（只处理末尾一段，避免长文本每次全量计算） */
export function tailRows(text: string, width: number, maxRows: number): string[] {
  if (maxRows <= 0 || !text) return [];
  const recent = text.slice(-Math.max(1, width) * maxRows * 2);
  const rows = recent.split("\n").flatMap((line) => hardWrap(line, width));
  return rows.slice(-maxRows);
}

export interface LayoutBudget {
  /** 各块之间是否保留空行 */
  gaps: boolean;
  /** 正文未写完部分最多占几行（0 = 不显示） */
  tailRows: number;
  /** 思考预览最多几行（不含“✻ 思考中…”标题行；0 = 不显示整个思考预览） */
  reasoningRows: number;
  /** 输入框是否画边框（边框占 3 行） */
  inputBorder: boolean;
  /** 空闲时输入框下方是否显示右下角那一行（会话 ID，spec 004）；生成中 ID 和状态行在同一行，不占额外高度 */
  footer: boolean;
}

/**
 * 按终端行数分配动态区的高度，保证任何一帧都 ≤ rows − 1（Ink 在帧高 ≥ rows 时进入全屏重画，会留下残影）。
 *
 * 生成中的一帧：[空行] + 思考预览(标题 + reasoningRows) 或 正文尾部(tailRows) + [空行] + 状态行
 * 空闲时的一帧：[空行] + 输入框(有边框 3 行 / 无边框 1 行) + [右下角 ID 行]
 */
export function layoutBudget(rows: number): LayoutBudget {
  const avail = Math.max(1, rows - 1);
  const gaps = avail >= 10;
  const area = Math.max(0, avail - 1 - (gaps ? 2 : 0)); // 减去状态行和空行
  return {
    gaps,
    tailRows: Math.min(2, area),
    reasoningRows: area >= 2 ? Math.min(6, area - 1) : 0,
    inputBorder: rows >= 6,
    footer: rows >= 4,
  };
}

/** 按预算计算一帧的最大高度（供单元检查使用） */
export function maxFrameHeight(b: LayoutBudget): { busy: number; idle: number } {
  const gap = b.gaps ? 1 : 0;
  const middle = Math.max(b.tailRows, b.reasoningRows > 0 ? b.reasoningRows + 1 : 0);
  return {
    busy: (middle > 0 ? gap + middle : 0) + gap + 1,
    idle: gap + (b.inputBorder ? 3 : 1) + (b.footer ? 1 : 0),
  };
}
