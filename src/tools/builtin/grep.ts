import fs from "node:fs/promises";
import { z } from "zod";
import { defineTool } from "../defineTool.js";
import { checkPathAccess, displayPath, isBinary, listFiles, resolvePath } from "../util/fsUtil.js";

const MAX_RESULTS = 200;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINE_CHARS = 300;

export const grepTool = defineTool({
  name: "Grep",
  description:
    "在文件内容中搜索正则表达式（JavaScript 正则语法）。output_mode 为 files 时返回包含匹配的文件列表，" +
    `为 content 时返回“文件:行号:内容”。最多 ${MAX_RESULTS} 条；跳过二进制文件和超过 1MB 的文件；` +
    "默认忽略 node_modules、.git、dist。",
  inputSchema: z.object({
    pattern: z.string().min(1).describe("正则表达式，如 \"function\\\\s+\\\\w+\""),
    path: z.string().optional().describe("在哪个目录或文件里搜索，默认工作目录"),
    glob: z.string().optional().describe("只搜索匹配这个 glob 的文件，如 \"*.ts\"、\"src/**/*.tsx\""),
    ignore_case: z.boolean().default(false).describe("是否忽略大小写"),
    output_mode: z.enum(["files", "content"]).default("files").describe("files：只列文件；content：列出匹配的行"),
  }),
  workspacePath: (input, context) => resolvePath(context.cwd, input.path ?? "."),
  readOnly: true,
  destructive: false,
  concurrencySafe: true,
  category: "search",
  validateFn: (input, context) => {
    const pathError = checkPathAccess(context.cwd, input.path ?? ".", context.workspaceDirs);
    if (pathError) return pathError;
    try {
      new RegExp(input.pattern, input.ignore_case ? "i" : "");
      return null;
    } catch (e) {
      return `正则表达式不合法：${(e as Error).message}`;
    }
  },
  executeFn: async (context, input) => {
    const re = new RegExp(input.pattern, input.ignore_case ? "i" : "");
    const target = resolvePath(context.cwd, input.path ?? ".");
    const stat = await fs.stat(target).catch(() => null);
    if (!stat) return { content: `路径不存在：${displayPath(context.cwd, target)}`, isError: true, summary: "路径不存在" };

    const pattern = input.glob ? (input.glob.includes("/") ? input.glob : `**/${input.glob}`) : "**/*";
    const files = stat.isFile() ? [target] : (await listFiles(target, pattern)).map((f) => f.path).sort();

    const results: string[] = [];
    let matchedFiles = 0;
    let truncated = false;
    for (const file of files) {
      if (context.signal.aborted) break;
      const fstat = await fs.stat(file).catch(() => null);
      if (!fstat || fstat.size > MAX_FILE_BYTES) continue;
      const buf = await fs.readFile(file).catch(() => null);
      if (!buf || isBinary(buf)) continue;

      const lines = buf.toString("utf8").split("\n");
      let fileMatched = false;
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i]!)) continue;
        fileMatched = true;
        if (input.output_mode === "files") break;
        if (results.length >= MAX_RESULTS) {
          truncated = true;
          break;
        }
        const line = lines[i]!.length > MAX_LINE_CHARS ? `${lines[i]!.slice(0, MAX_LINE_CHARS)}…` : lines[i];
        results.push(`${displayPath(context.cwd, file)}:${i + 1}:${line}`);
      }
      if (fileMatched) {
        matchedFiles++;
        if (input.output_mode === "files") {
          if (results.length >= MAX_RESULTS) truncated = true;
          else results.push(displayPath(context.cwd, file));
        }
      }
      if (truncated) break;
    }

    if (context.signal.aborted) return { content: "搜索已被用户中断", isError: true, summary: "已中断" };
    if (results.length === 0) return { content: `没有找到匹配 /${input.pattern}/ 的内容`, summary: "无匹配" };
    const more = truncated ? `\n\n[结果超过 ${MAX_RESULTS} 条，已截断，请缩小范围]` : "";
    const summary = input.output_mode === "files" ? `${matchedFiles} 个文件` : `${results.length} 处匹配`;
    return { content: results.join("\n") + more, summary };
  },
});
