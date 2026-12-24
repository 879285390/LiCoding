/**
 * 工具注册表（spec 005）：register 注册；每次请求 API 前通过 definitions() 遍历全部工具。
 * 顺序固定为注册顺序 —— 工具列表在请求的最前面，顺序一变 prompt caching 就全部失效。
 */
import type { ToolDefinition } from "../providers/types.js";
import type { Tool } from "./types.js";

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(tool: Tool): this {
    if (this.tools.has(tool.name)) throw new Error(`工具名重复：${tool.name}`);
    this.tools.set(tool.name, tool);
    return this;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  /** 按注册顺序返回 */
  list(): Tool[] {
    return [...this.tools.values()];
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /** 发给 API 的工具定义（中立格式，由 Provider 转成自家格式） */
  definitions(): ToolDefinition[] {
    return this.list().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputJsonSchema }));
  }

  /** 按 category 分组（/tools 命令使用），分组顺序为首次出现的顺序 */
  byCategory(): Map<string, Tool[]> {
    const groups = new Map<string, Tool[]>();
    for (const t of this.list()) groups.set(t.category, [...(groups.get(t.category) ?? []), t]);
    return groups;
  }
}
