import { z } from "zod";
import { defineTool } from "../defineTool.js";
import { checkPathAccess, displayPath, listFiles, resolvePath } from "../util/fsUtil.js";

const MAX_RESULTS = 200;

export const globTool = defineTool({
  name: "Glob",
  description:
    "按文件名模式查找文件，例如 \"**/*.ts\"、\"src/**/*.test.tsx\"。" +
    `返回匹配的文件路径，按修改时间从新到旧排列，最多 ${MAX_RESULTS} 条。默认忽略 node_modules、.git、dist。`,
  inputSchema: z.object({
    pattern: z.string().min(1).describe("glob 模式，如 \"**/*.ts\""),
    path: z.string().optional().describe("在哪个目录下查找，默认工作目录"),
  }),
  workspacePath: (input, context) => resolvePath(context.cwd, input.path ?? "."),
  validateFn: (input, context) => checkPathAccess(context.cwd, input.path ?? ".", context.workspaceDirs),
  readOnly: true,
  destructive: false,
  concurrencySafe: true,
  category: "search",
  executeFn: async (context, input) => {
    const base = resolvePath(context.cwd, input.path ?? ".");
    const files = (await listFiles(base, input.pattern)).sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (files.length === 0) return { content: `没有找到匹配 ${input.pattern} 的文件`, summary: "0 个文件" };
    const shown = files.slice(0, MAX_RESULTS).map((f) => displayPath(context.cwd, f.path));
    const more = files.length > MAX_RESULTS ? `\n\n[共 ${files.length} 个，只显示最新的 ${MAX_RESULTS} 个，请缩小范围]` : "";
    return { content: shown.join("\n") + more, summary: `${files.length} 个文件` };
  },
});
