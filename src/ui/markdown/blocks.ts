/**
 * 流式切块（spec 007 R17–R19，实现时调整为“按行固定”，见验收记录）：
 *
 * - 普通行（段落、列表项、引用、标题、分割线）：读完一行就单独渲染并固定。
 *   列表编号、嵌套缩进都可以从这一行本身得到；段落里的单个换行按换行显示（模型的中文输出常用单换行分行）
 * - 表格：列宽依赖所有行，表格结束（遇到不以 | 开头的行）时整块渲染
 * - 代码块：每读完一行就输出（逐行高亮），遇到结束围栏时结束
 * - 空行：段落间距（连续空行只算一次；由渲染器决定是否输出）
 * - 未完成的只有“当前这一行”（或尚未结束的表格），由调用方在动态区显示最后几行
 *
 * 只按“完整的行”处理，所以输出与文本被切成多少块到达无关（B1）。
 */

export type StreamOutput =
  /** 一行普通 Markdown；indent：原文开头的空格数（嵌套列表、列表内的续行） */
  | { kind: "line"; markdown: string; indent: number }
  | { kind: "gap" }
  | { kind: "table"; markdown: string }
  | { kind: "codeStart"; lang: string | undefined }
  /** linesSoFar：代码块从开头到这一行（含），用于带上下文的逐行高亮 */
  | { kind: "codeLine"; linesSoFar: string[]; lang: string | undefined }
  | { kind: "codeEnd" };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const isTableLine = (line: string) => line.trimStart().startsWith("|");

export class MarkdownStream {
  private partial = ""; // 还没读到换行的最后一行
  private table: string[] | null = null;
  private fence: { char: string; size: number; lang: string | undefined; lines: string[] } | null = null;

  /** 追加文本，返回这次新完成的输出（按顺序） */
  push(text: string): StreamOutput[] {
    this.partial += text;
    const out: StreamOutput[] = [];
    let nl: number;
    while ((nl = this.partial.indexOf("\n")) >= 0) {
      const line = this.partial.slice(0, nl);
      this.partial = this.partial.slice(nl + 1);
      this.line(line, out);
    }
    return out;
  }

  /** 回复结束（或开始调用工具、等待确认）：剩下的内容全部输出 */
  end(): StreamOutput[] {
    const out: StreamOutput[] = [];
    if (this.partial) {
      this.line(this.partial, out);
      this.partial = "";
    }
    this.flushTable(out);
    if (this.fence) {
      out.push({ kind: "codeEnd" }); // 没有闭合的代码块（R10）
      this.fence = null;
    }
    return out;
  }

  /** 尚未完成的内容（原始 Markdown），给动态区显示 */
  get pendingText(): string {
    if (this.table) return [...this.table, this.partial].filter(Boolean).join("\n");
    return this.partial;
  }

  get inCodeBlock(): boolean {
    return this.fence !== null;
  }

  private line(line: string, out: StreamOutput[]) {
    if (this.fence) {
      const close = new RegExp(`^ {0,3}${this.fence.char === "`" ? "`" : "~"}{${this.fence.size},}\\s*$`);
      if (close.test(line)) {
        out.push({ kind: "codeEnd" });
        this.fence = null;
      } else {
        this.fence.lines.push(line);
        out.push({ kind: "codeLine", linesSoFar: [...this.fence.lines], lang: this.fence.lang });
      }
      return;
    }
    if (this.table) {
      if (isTableLine(line)) {
        this.table.push(line);
        return;
      }
      this.flushTable(out); // 表格结束，这一行继续按普通行处理
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      this.fence = { char: open[1]![0]!, size: open[1]!.length, lang: open[2] || undefined, lines: [] };
      out.push({ kind: "codeStart", lang: this.fence.lang });
      return;
    }
    if (line.trim() === "") {
      out.push({ kind: "gap" });
      return;
    }
    if (isTableLine(line)) {
      this.table = [line];
      return;
    }
    const expanded = line.replace(/^\t+/, (t) => "    ".repeat(t.length));
    const indent = expanded.length - expanded.trimStart().length;
    out.push({ kind: "line", markdown: expanded.trimStart(), indent });
  }

  private flushTable(out: StreamOutput[]) {
    if (this.table) out.push({ kind: "table", markdown: this.table.join("\n") });
    this.table = null;
  }
}
