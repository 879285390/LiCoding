/**
 * 内置工具注册入口（spec 005）。
 * 新增工具：在 builtin/ 下新建一个文件，用 defineTool 定义，然后在这里加一行 register。
 */
import { bashTool } from "./builtin/bash.js";
import { editFileTool } from "./builtin/editFile.js";
import { globTool } from "./builtin/glob.js";
import { grepTool } from "./builtin/grep.js";
import { readFileTool } from "./builtin/readFile.js";
import { writeFileTool } from "./builtin/writeFile.js";
import { ToolRegistry } from "./registry.js";

export function createDefaultRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(readFileTool)
    .register(writeFileTool)
    .register(editFileTool)
    .register(globTool)
    .register(grepTool)
    .register(bashTool);
}

export { defineTool } from "./defineTool.js";
export { ToolRegistry } from "./registry.js";
export type { Tool, ToolContext, ToolResult, ToolSpec } from "./types.js";
