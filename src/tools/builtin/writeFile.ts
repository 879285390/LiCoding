import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineTool } from "../defineTool.js";
import { checkWritable, displayPath, exists, resolvePath } from "../util/fsUtil.js";

export const writeFileTool = defineTool({
  name: "WriteFile",
  description:
    "把内容写入文件：文件不存在时创建（自动创建上级目录），已存在时整体覆盖。" +
    "只修改已有文件的一部分时，应使用 EditFile。访问初始工作目录以外的位置时，会先询问用户是否把相应目录加入本轮工作目录。",
  inputSchema: z.object({
    file_path: z.string().min(1).describe("要写入的文件路径；相对路径以工作目录为基准"),
    content: z.string().describe("要写入的完整内容"),
  }),
  workspacePath: (input, context) => resolvePath(context.cwd, input.file_path),
  readOnly: false,
  destructive: true, // 会覆盖已有文件
  concurrencySafe: false,
  category: "file",
  validateFn: (input, context) => checkWritable(context.cwd, input.file_path, context.workspaceDirs),
  // 只对“新建文件”提供总是允许；覆盖已有文件会丢失内容，必须逐次确认（spec 006 Q6）
  permissionKey: (input, context) =>
    existsSync(resolvePath(context.cwd, input.file_path)) ? null : { key: "WriteFile(新建文件)", label: "新建文件" },
  executeFn: async (context, input) => {
    const abs = resolvePath(context.cwd, input.file_path);
    const existed = await exists(abs);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, input.content, "utf8");
    const bytes = Buffer.byteLength(input.content, "utf8");
    const lines = input.content === "" ? 0 : input.content.split("\n").length - (input.content.endsWith("\n") ? 1 : 0);
    return {
      content: `已${existed ? "覆盖" : "创建"}文件 ${displayPath(context.cwd, abs)}（${lines} 行，${bytes} 字节）`,
      summary: `${existed ? "覆盖" : "创建"} ${lines} 行`,
    };
  },
});
