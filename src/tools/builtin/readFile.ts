import fs from "node:fs/promises";
import { z } from "zod";
import { defineTool } from "../defineTool.js";
import { checkPathAccess, displayPath, isBinary, resolvePath } from "../util/fsUtil.js";

const DEFAULT_LIMIT = 2000;
const MAX_LINE_CHARS = 2000;

export const readFileTool = defineTool({
  name: "ReadFile",
  description:
    "读取文件内容。路径参数必须使用绝对路径。" +
    "默认读取前 2000 行；大文件使用 offset 和 limit 参数，只读取需要的部分。" +
    "优先使用此工具，而不是 Bash cat/head/tail。编辑文件之前必须先用此工具读取一遍。不能读取目录和二进制文件。",
  inputSchema: z.object({
    file_path: z.string().min(1).describe("要读取文件的绝对路径"),
    offset: z.number().int().min(1).optional().describe("从第几行开始读取（从 1 开始），默认 1"),
    limit: z.number().int().min(1).optional().describe(`最多读取多少行，默认 ${DEFAULT_LIMIT}`),
  }),
  workspacePath: (input, context) => resolvePath(context.cwd, input.file_path),
  validateFn: (input, context) => checkPathAccess(context.cwd, input.file_path, context.workspaceDirs),
  readOnly: true,
  destructive: false,
  concurrencySafe: true,
  category: "file",
  executeFn: async (context, input) => {
    const abs = resolvePath(context.cwd, input.file_path);
    const shown = displayPath(context.cwd, abs);
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      return { content: `文件不存在：${shown}`, isError: true, summary: "文件不存在" };
    }
    if (stat.isDirectory()) return { content: `这是一个目录，不是文件：${shown}`, isError: true, summary: "是目录" };

    const buf = await fs.readFile(abs);
    if (isBinary(buf)) return { content: `这是二进制文件，无法按文本读取：${shown}`, isError: true, summary: "二进制文件" };

    const text = buf.toString("utf8");
    if (text.length === 0) return { content: `（文件为空：${shown}）`, summary: "空文件" };

    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop(); // 末尾换行不算一行
    const start = (input.offset ?? 1) - 1;
    const limit = input.limit ?? DEFAULT_LIMIT;
    const slice = lines.slice(start, start + limit);
    if (slice.length === 0) {
      return { content: `offset 超出范围：文件共 ${lines.length} 行`, isError: true, summary: "offset 超出范围" };
    }

    const width = String(start + slice.length).length;
    const body = slice
      .map((line, i) => {
        const clipped = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…[本行已截断]` : line;
        return `${String(start + i + 1).padStart(width)}→${clipped}`;
      })
      .join("\n");
    const rest = lines.length - (start + slice.length);
    const tail = rest > 0 ? `\n\n[还有 ${rest} 行未显示，可以用 offset=${start + slice.length + 1} 继续读取]` : "";
    return { content: body + tail, summary: `${slice.length} 行` };
  },
});
