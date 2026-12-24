/**
 * 工具工厂（spec 005）：所有工具都通过 defineTool 创建。
 * 工厂统一负责：格式校验、业务校验、异常转错误结果、结果截断、参数摘要、JSON Schema 转换。
 * 每个工具只需要写自己的 executeFn。
 */
import { z } from "zod";
import type { Tool, ToolResult, ToolSpec } from "./types.js";

/** 回传给模型的结果最大长度（spec 005 R6） */
export const MAX_RESULT_CHARS = 30_000;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const SUMMARY_MAX = 40;

export function truncateResult(content: string, max = MAX_RESULT_CHARS): string {
  if (content.length <= max) return content;
  return `${content.slice(0, max)}\n\n[结果已截断：原长度 ${content.length} 字符，只保留前 ${max} 字符]`;
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((i) => `${i.path.length ? i.path.join(".") : "(参数)"}：${i.message}`)
    .join("；");
}

export function defineTool<S extends z.ZodObject>(spec: ToolSpec<S>): Tool {
  if (!NAME_RE.test(spec.name)) throw new Error(`工具名不合法：${spec.name}（只允许字母开头的字母、数字、下划线）`);

  // 发给 API 的参数说明：io: "input" 让带默认值的字段成为可选；去掉 $schema，部分 API 不接受
  const { $schema: _ignored, ...inputJsonSchema } = z.toJSONSchema(spec.inputSchema, { io: "input" }) as Record<
    string,
    unknown
  >;

  // 参数摘要取第一个必填的字符串字段（如 file_path、command、pattern）
  const required = new Set((inputJsonSchema.required as string[] | undefined) ?? []);
  const props = (inputJsonSchema.properties ?? {}) as Record<string, { type?: string }>;
  const summaryKey = Object.keys(props).find((k) => required.has(k) && props[k]?.type === "string");

  return {
    name: spec.name,
    description: spec.description,
    category: spec.category,
    readOnly: spec.readOnly,
    destructive: spec.destructive,
    inputJsonSchema,
    concurrencyLabel:
      typeof spec.concurrencySafe === "function" ? "按输入判断" : spec.concurrencySafe ? "是" : "否",

    parse(rawInput) {
      const result = spec.inputSchema.safeParse(rawInput);
      return result.success
        ? { ok: true, input: result.data }
        : { ok: false, error: `参数不合法：${formatZodError(result.error)}` };
    },

    validate(input, context) {
      try {
        return spec.validateFn?.(input as z.infer<S>, context) ?? null;
      } catch (err) {
        return `参数校验出错：${(err as Error).message}`;
      }
    },

    workspacePath(input, context) {
      try {
        return spec.workspacePath?.(input as z.infer<S>, context) ?? null;
      } catch {
        return null;
      }
    },

    isConcurrencySafe(input) {
      try {
        const v = spec.concurrencySafe;
        return typeof v === "function" ? v(input as z.infer<S>) : v;
      } catch {
        return false; // 判断出错时按“不可并发”处理，保守
      }
    },

    async execute(context, input): Promise<ToolResult> {
      try {
        const result = await spec.executeFn(context, input as z.infer<S>);
        return { ...result, content: truncateResult(result.content) };
      } catch (err) {
        const e = err as Error;
        return { content: `工具执行出错：${e.message}`, isError: true, summary: "执行出错" };
      }
    },

    summarizeInput(input) {
      if (!summaryKey) return "";
      const value = String((input as Record<string, unknown>)[summaryKey] ?? "").replace(/\s+/g, " ");
      return value.length > SUMMARY_MAX ? `${value.slice(0, SUMMARY_MAX - 1)}…` : value;
    },

    permissionKey(input, context) {
      if (!spec.permissionKey) return { key: `${spec.name}(*)`, label: spec.name };
      try {
        return spec.permissionKey(input as z.infer<S>, context);
      } catch {
        return null; // 判断出错时不提供“总是允许”，保守
      }
    },

    previewInput(input) {
      return Object.entries(input as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join("\n");
    },
  };
}
