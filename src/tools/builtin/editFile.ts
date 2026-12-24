import fs from "node:fs/promises";
import { z } from "zod";
import { defineTool } from "../defineTool.js";
import { checkWritable, displayPath, isBinary, resolvePath } from "../util/fsUtil.js";

export const editFileTool = defineTool({
  name: "EditFile",
  description:
    "精确替换文件中的一段文本。old_string 必须与文件内容逐字一致（包括缩进和换行），" +
    "并且在文件中只出现一次；需要替换所有出现位置时设置 replace_all=true。" +
    "编辑之前应先用 ReadFile 读取文件。访问初始工作目录以外的位置时，会先询问用户是否把相应目录加入本轮工作目录。",
  inputSchema: z.object({
    file_path: z.string().min(1).describe("要编辑的文件路径；相对路径以工作目录为基准"),
    old_string: z.string().min(1).describe("要被替换的原文，必须与文件内容逐字一致"),
    new_string: z.string().describe("替换后的新内容"),
    replace_all: z.boolean().default(false).describe("是否替换所有出现位置，默认 false（要求只出现一次）"),
  }),
  workspacePath: (input, context) => resolvePath(context.cwd, input.file_path),
  readOnly: false,
  destructive: false, // 只改指定片段
  concurrencySafe: false,
  category: "file",
  permissionKey: () => ({ key: "EditFile(*)", label: "工作目录内的所有编辑" }),
  validateFn: (input, context) => {
    if (input.old_string === input.new_string) return "old_string 和 new_string 相同，没有需要修改的内容";
    return checkWritable(context.cwd, input.file_path, context.workspaceDirs);
  },
  executeFn: async (context, input) => {
    const abs = resolvePath(context.cwd, input.file_path);
    const shown = displayPath(context.cwd, abs);
    let buf: Buffer;
    try {
      buf = await fs.readFile(abs);
    } catch {
      return { content: `文件不存在：${shown}`, isError: true, summary: "文件不存在" };
    }
    if (isBinary(buf)) return { content: `这是二进制文件，无法编辑：${shown}`, isError: true, summary: "二进制文件" };

    const text = buf.toString("utf8");
    const count = text.split(input.old_string).length - 1;
    if (count === 0) {
      return { content: `在 ${shown} 中没有找到 old_string，请先用 ReadFile 确认原文（包括缩进）`, isError: true, summary: "未找到原文" };
    }
    if (count > 1 && !input.replace_all) {
      return {
        content: `old_string 在 ${shown} 中出现了 ${count} 次，无法确定替换哪一处。请提供更多上下文让它唯一，或者设置 replace_all=true`,
        isError: true,
        summary: `出现 ${count} 次`,
      };
    }
    // 用 split/join 而不是 String.replace：new_string 里的 $& 之类不会被当成替换模式
    await fs.writeFile(abs, text.split(input.old_string).join(input.new_string), "utf8");
    return { content: `已编辑 ${shown}：替换 ${count} 处`, summary: `替换 ${count} 处` };
  },
});
