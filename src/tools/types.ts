/**
 * 工具系统的类型（spec 005）。
 * 工具的 9 个属性按用户定义：name、description、inputSchema、readOnly、destructive、
 * concurrencySafe、category、executeFn、validateFn。
 */
import type { z } from "zod";

/** 执行工具时的上下文 */
export interface ToolContext {
  /** 初始工作目录：相对路径以它为基准 */
  cwd: string;
  conversationId?: string;
  /** 用户在本次对话中确认加入的目录，生命周期与当前对话一致 */
  workspaceDirs?: string[];
  /** 用户按 Esc 时触发，工具应尽快停止 */
  signal: AbortSignal;
  /** 由调用工具的 UI 确认高风险子操作 */
  confirm?: (request: { toolName: string; inputSummary: string; preview: string; destructive: boolean }) => Promise<boolean>;
  /** 独立 Skill 可选使用的近期对话历史 */
  history?: import("../providers/types.js").ChatMessage[];
  readOnlyMode?: boolean;
}

/** 工具执行结果 */
export interface ToolResult {
  /** 回传给模型的内容 */
  content: string;
  /** 是否为错误结果（模型会看到，并可以据此重试） */
  isError?: boolean;
  /** 界面上的结果摘要，如 "52 行"、"退出码 1" */
  summary?: string;
}

/** 用 defineTool 定义工具时传入的规格（用户定义的 9 个属性） */
export interface ToolSpec<S extends z.ZodObject> {
  /** 工具名，只允许 ^[A-Za-z][A-Za-z0-9_]*$ */
  name: string;
  /** 给模型看的用途说明 */
  description: string;
  /** 输入格式：zod object，每个字段用 .describe() 写说明 */
  inputSchema: S;
  /** 是否只读。false 时执行前需要用户确认 */
  readOnly: boolean;
  /** 是否可能造成不可恢复的破坏。true 时确认提示带红色警告 */
  destructive: boolean;
  /** 能否和其他调用并发执行；函数形式按具体输入判断 */
  concurrencySafe: boolean | ((input: z.infer<S>) => boolean);
  /** 分类：file / search / shell …（用于 /tools 分组） */
  category: string;
  /** 执行 */
  executeFn: (context: ToolContext, input: z.infer<S>) => Promise<ToolResult>;
  /**
   * 业务校验（可选）：返回错误信息或 null。
   * 第二个参数 context 是可选的补充（路径类校验需要知道工作目录）。
   */
  validateFn?: (input: z.infer<S>, context: Pick<ToolContext, "cwd" | "workspaceDirs">) => string | null;
  /** 对路径类工具声明本次访问的目标；目标超出已授权目录时，Agent 会先询问是否加入其父目录 */
  workspacePath?: (input: z.infer<S>, context: Pick<ToolContext, "cwd">) => string | null;
  /**
   * 可选（spec 006）：“总是允许”时，这次调用属于哪一类。
   * 返回 { key: 规则键, label: 给用户看的说明 }；返回 null 表示这次调用不提供“总是允许”，只能逐次确认。
   * 不写时默认按工具名：{ key: "工具名(*)", label: "工具名" }。
   */
  permissionKey?: (input: z.infer<S>, context: Pick<ToolContext, "cwd">) => PermissionKey | null;
}

/** “总是允许”规则的键（spec 006） */
export interface PermissionKey {
  /** 规则键，如 "Bash(npm test)"、"EditFile(*)" */
  key: string;
  /** 确认行里显示的说明，如 "npm test" */
  label: string;
}

/** 工厂产出的工具（注册表里保存的就是它） */
export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly category: string;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  /** 发给 API 的参数 JSON Schema（由 inputSchema 转换） */
  readonly inputJsonSchema: Record<string, unknown>;
  /** 描述 concurrencySafe 的取值，供 /tools 展示 */
  readonly concurrencyLabel: "是" | "否" | "按输入判断";
  /** ① 格式校验 */
  parse(rawInput: unknown): { ok: true; input: unknown } | { ok: false; error: string };
  /** ② 业务校验（input 必须是 parse 成功的结果） */
  validate(input: unknown, context: Pick<ToolContext, "cwd" | "workspaceDirs">): string | null;
  workspacePath(input: unknown, context: Pick<ToolContext, "cwd">): string | null;
  /** 这次调用能否并发（input 必须是 parse 成功的结果） */
  isConcurrencySafe(input: unknown): boolean;
  /** ④ 执行：异常、超长结果都已在这里统一处理，不会抛出 */
  execute(context: ToolContext, input: unknown): Promise<ToolResult>;
  /** 界面上的参数摘要，如 "src/cli.tsx" */
  summarizeInput(input: unknown): string;
  /** 确认时显示的完整参数预览 */
  previewInput(input: unknown): string;
  /** 这次调用的“总是允许”规则键；null 表示只能逐次确认（spec 006） */
  permissionKey(input: unknown, context: Pick<ToolContext, "cwd">): PermissionKey | null;
}
