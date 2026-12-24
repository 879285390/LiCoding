import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { ChatMessage, ToolDefinition } from "../providers/types.js";
import type { Tool, ToolContext, ToolResult } from "../tools/types.js";
import { ToolRegistry } from "../tools/registry.js";
import { COMMAND_REGISTRY } from "../commands/index.js";
import { isPathWithinRoots } from "../tools/util/fsUtil.js";
import { truncateResult } from "../tools/defineTool.js";

export type SkillMode = "shared" | "isolated";

export interface SkillDefinition {
  name: string;
  description: string;
  allowedTools?: string[];
  mode: SkillMode;
  history: number;
  model?: string;
  body: string;
  directory: string;
  sourceFile: string;
  fingerprint: string;
}

interface ActiveSkill {
  definition: SkillDefinition;
  args: string;
}

type IsolatedRunner = (skill: SkillDefinition, args: string, context: ToolContext) => Promise<string>;

export class SkillManager {
  private definitions = new Map<string, SkillDefinition>();
  private active = new Map<string, ActiveSkill>();
  private skillToolNames = new Map<string, string[]>();
  private errors: string[] = [];
  private readonly builtInRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../skills");
  private isolatedRunner?: IsolatedRunner;

  constructor(
    private registry: ToolRegistry,
    private userRoot: string,
    private projectRoot: string,
  ) {}

  setIsolatedRunner(runner: IsolatedRunner): void {
    this.isolatedRunner = runner;
  }

  get loadErrors(): string[] {
    return [...this.errors];
  }

  async refresh(): Promise<void> {
    const before = this.definitions;
    const next = new Map<string, SkillDefinition>();
    this.errors = [];
    for (const root of [this.builtInRoot, this.userRoot, this.projectRoot]) {
      for (const file of findSkillFiles(root)) {
        try {
          const skill = parseSkillFile(file);
          next.set(skill.name.toLowerCase(), skill);
        } catch (error) {
          this.errors.push(`${file}: ${(error as Error).message}`);
        }
      }
    }
    this.definitions = next;

    for (const [name, current] of [...this.active]) {
      const updated = next.get(name);
      if (!updated) {
        await this.unload(name);
        this.active.delete(name);
        continue;
      }
      if (before.get(name)?.fingerprint !== updated.fingerprint || current.definition.fingerprint !== updated.fingerprint) {
        await this.unloadTools(name);
        this.active.set(name, { definition: updated, args: current.args });
        await this.loadTools(updated);
      }
    }

    for (const name of before.keys()) {
      if (!next.has(name)) COMMAND_REGISTRY.unregisterDynamic(name);
    }
    for (const skill of next.values()) this.registerSlashCommand(skill);
  }

  catalog(): string {
    const rows = [...this.definitions.values()].map((skill) => `- ${skill.name}: ${skill.description}`);
    return rows.length
      ? ["可用 Skill（需要时调用 LoadSkill 加载完整 SOP）：", ...rows].join("\n")
      : "当前没有已安装的 Skill。";
  }

  activeInstructions(): string {
    return [...this.active.values()].map(({ definition, args }) => {
      const body = renderSkillBody(definition.body, args);
      return `## ${definition.name}（${definition.mode === "shared" ? "共享对话" : "独立对话"}）\n${body}`;
    }).join("\n\n");
  }

  activeModel(): string | undefined {
    return [...this.active.values()].reverse().find((skill) => skill.definition.model)?.definition.model;
  }

  async load(name: string, args: string, context: ToolContext): Promise<ToolResult> {
    await this.refresh();
    const skill = this.definitions.get(name.toLowerCase());
    if (!skill) return { content: `未找到 Skill：${name}。可用 Skill：${[...this.definitions.values()].map((item) => item.name).join(", ") || "无"}`, isError: true };

    await this.unloadTools(skill.name);
    this.active.set(skill.name.toLowerCase(), { definition: skill, args });
    try {
      const loadedTools = await this.loadTools(skill);
      if (context.readOnlyMode) {
        return { content: `已加载 Skill：${skill.name}。当前是计划模式，独立执行已暂停；请只输出计划并等待批准。\n\n${renderSkillBody(skill.body, args)}`, summary: `Skill ${skill.name} 已加载（计划模式）` };
      }
      if (skill.mode === "isolated") {
        if (!this.isolatedRunner) return { content: "独立 Skill 执行器未启用。", isError: true };
        const summary = await this.isolatedRunner(skill, args, context);
        return { content: `Skill ${skill.name} 已在独立对话执行完成。\n结果摘要：\n${summary}`, summary: "独立 Skill 已完成" };
      }
      return {
        content: `已加载 Skill：${skill.name}\n\n${renderSkillBody(skill.body, args)}\n\n${loadedTools.length ? `已加载专属工具：${loadedTools.join(", ")}` : "该 Skill 没有专属工具。"}`,
        summary: `Skill ${skill.name} 已加载`,
      };
    } catch (error) {
      return { content: `加载 Skill ${skill.name} 失败：${(error as Error).message}`, isError: true };
    }
  }

  async activate(name: string, args: string): Promise<SkillDefinition> {
    await this.refresh();
    const skill = this.definitions.get(name.toLowerCase());
    if (!skill) throw new Error(`未找到 Skill：${name}`);
    await this.unloadTools(skill.name);
    this.active.set(skill.name.toLowerCase(), { definition: skill, args });
    await this.loadTools(skill);
    return skill;
  }

  clearActive(): void {
    for (const [name] of this.active) {
      void this.unloadTools(name);
    }
    this.active.clear();
  }

  isToolAllowed(name: string): boolean {
    if (name === "LoadSkill") return true;
    const active = [...this.active.values()];
    if (!active.length || active.some((skill) => skill.definition.allowedTools === undefined)) return true;
    const union = new Set(active.flatMap((skill) => skill.definition.allowedTools ?? []));
    return union.has(name);
  }

  filterTools(tools: ToolDefinition[]): ToolDefinition[] {
    return tools.filter((tool) => this.isToolAllowed(tool.name));
  }

  validateWhitelists(baseToolNames: string[]): void {
    const known = new Set(baseToolNames);
    for (const skill of this.definitions.values()) {
      for (const name of skillToolNamesOnDisk(skill)) known.add(name);
    }
    const issues = [...this.definitions.values()].flatMap((skill) =>
      (skill.allowedTools ?? []).filter((name) => !known.has(name)).map((name) => `${skill.name}: ${name}`),
    );
    if (issues.length) throw new Error(`Skill 工具白名单包含未注册工具：${issues.join("、")}`);
  }

  knownToolNames(): string[] {
    const names = new Set(this.registry.names());
    for (const skill of this.definitions.values()) {
      for (const name of skillToolNamesOnDisk(skill)) names.add(name);
    }
    return [...names];
  }

  private registerSlashCommand(skill: SkillDefinition): void {
    const owner = skill.name.toLowerCase();
    COMMAND_REGISTRY.unregisterDynamic(owner);
    COMMAND_REGISTRY.registerDynamic({
      name: skill.name,
      description: `运行 Skill：${skill.description}`,
      usage: `/${skill.name} [参数]`,
      parameterHint: "Skill 输入参数",
      type: "prompt",
      handler: (args, context) => {
        context.sendUserMessage?.(`请调用 LoadSkill 工具执行名为 ${skill.name} 的 Skill。用户输入参数：${args || "（无）"}`);
      },
    }, owner);
  }

  private async unload(name: string): Promise<void> {
    await this.unloadTools(name);
    COMMAND_REGISTRY.unregisterDynamic(name);
  }

  private async unloadTools(name: string): Promise<void> {
    for (const toolName of this.skillToolNames.get(name.toLowerCase()) ?? []) this.registry.unregister(toolName);
    this.skillToolNames.delete(name.toLowerCase());
  }

  private async loadTools(skill: SkillDefinition): Promise<string[]> {
    const specs = readToolSpecs(skill);
    const names: string[] = [];
    for (const spec of specs) {
      const tool = createScriptTool(skill, spec);
      this.registry.register(tool);
      names.push(tool.name);
    }
    this.skillToolNames.set(skill.name.toLowerCase(), names);
    return names;
  }
}

export function renderSkillBody(body: string, input: string): string {
  return body.replace(/\{\{\s*(?:input|args)\s*\}\}/g, input);
}

function findSkillFiles(root: string): string[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return []; }
  const result: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const dir = path.join(root, entry.name);
      const candidate = ["SKILL.md", "skill.md"].map((name) => path.join(dir, name)).find((file) => fs.existsSync(file));
      if (candidate) result.push(candidate);
    } else if (entry.isFile() && entry.name.endsWith(".md") && entry.name.toLowerCase() !== "readme.md") {
      result.push(path.join(root, entry.name));
    }
  }
  return result;
}

function parseSkillFile(file: string): SkillDefinition {
  const source = fs.readFileSync(file, "utf8");
  const match = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!match) throw new Error("缺少 YAML frontmatter");
  const metadata = parseYaml(match[1]!) as Record<string, unknown>;
  if (!metadata || typeof metadata !== "object") throw new Error("frontmatter 必须是对象");
  const name = metadata.name;
  const description = metadata.description;
  if (typeof name !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name)) throw new Error("name 不合法");
  if (typeof description !== "string" || !description.trim()) throw new Error("缺少一句话 description");
  const allowed = metadata.tools ?? metadata.allowedTools;
  if (allowed !== undefined && (!Array.isArray(allowed) || allowed.some((tool) => typeof tool !== "string"))) throw new Error("tools 必须是字符串数组");
  const mode = metadata.mode ?? metadata.execution ?? "shared";
  if (mode !== "shared" && mode !== "isolated") throw new Error("mode 只能是 shared 或 isolated");
  const history = metadata.history ?? metadata.historyCount ?? 0;
  if (!Number.isInteger(history) || (history as number) < 0 || (history as number) > 50) throw new Error("history 必须是 0 到 50 的整数");
  if (metadata.model !== undefined && typeof metadata.model !== "string") throw new Error("model 必须是字符串");
  const directory = path.dirname(file);
  const fingerprint = createHash("sha256").update(source);
  const toolsDir = path.join(directory, "tools");
  try {
    for (const toolFile of fs.readdirSync(toolsDir).filter((name) => /\.(json|mjs|js)$/.test(name)).sort()) {
      const toolPath = path.join(toolsDir, toolFile);
      if (!isPathWithinRoots(toolPath, [directory])) continue;
      fingerprint.update(toolFile).update(fs.readFileSync(toolPath));
    }
  } catch { /* Skills without a tools directory are valid */ }
  return {
    name,
    description: description.trim(),
    ...(allowed ? { allowedTools: allowed as string[] } : {}),
    mode,
    history: history as number,
    ...(typeof metadata.model === "string" ? { model: metadata.model } : {}),
    body: match[2]!.trim(),
    directory,
    sourceFile: file,
    fingerprint: fingerprint.digest("hex"),
  };
}

interface ScriptToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  script: string;
  readOnly: boolean;
  destructive: boolean;
  category: string;
  concurrencySafe: boolean;
}

function skillToolNamesOnDisk(skill: SkillDefinition): string[] {
  return readToolSpecs(skill).map((spec) => spec.name);
}

function readToolSpecs(skill: SkillDefinition): ScriptToolSpec[] {
  const dir = path.join(skill.directory, "tools");
  let files: string[];
  try { files = fs.readdirSync(dir).filter((name) => name.endsWith(".json")); }
  catch { return []; }
  return files.map((file) => {
    const schemaPath = path.join(dir, file);
    if (!isPathWithinRoots(schemaPath, [skill.directory])) throw new Error(`工具 schema 超出 Skill 目录：${schemaPath}`);
    const raw = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
    const inputSchema = (raw.inputSchema ?? raw.schema) as Record<string, unknown>;
    if (!inputSchema || typeof inputSchema !== "object" || inputSchema.type !== "object") throw new Error(`工具 schema 必须是 object：${schemaPath}`);
    const stem = path.basename(file, ".json");
    const script = [stem + ".mjs", stem + ".js"].map((name) => path.join(dir, name)).find((candidate) => fs.existsSync(candidate));
    if (!script) throw new Error(`缺少工具实现脚本：${stem}.mjs`);
    if (!isPathWithinRoots(script, [skill.directory])) throw new Error(`工具实现超出 Skill 目录：${script}`);
    return {
      name: typeof raw.name === "string" ? raw.name : stem,
      description: typeof raw.description === "string" ? raw.description : "Skill 专属工具",
      inputSchema,
      script,
      readOnly: raw.readOnly === true,
      destructive: raw.destructive === true,
      category: typeof raw.category === "string" ? raw.category : "skill",
      concurrencySafe: raw.concurrencySafe === true,
    };
  });
}

function createScriptTool(skill: SkillDefinition, spec: ScriptToolSpec): Tool {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(spec.name)) throw new Error(`工具名不合法：${spec.name}`);
  const props = (spec.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(spec.inputSchema.required) ? spec.inputSchema.required as string[] : []);
  const summaryKey = [...required].find((key) => props[key]?.type === "string");
  return {
    name: spec.name,
    description: spec.description,
    category: spec.category,
    readOnly: spec.readOnly,
    destructive: spec.destructive,
    inputJsonSchema: spec.inputSchema,
    concurrencyLabel: spec.concurrencySafe ? "是" : "否",
    parse(raw) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "参数必须是 JSON 对象" };
      const input = raw as Record<string, unknown>;
      for (const key of required) if (!(key in input)) return { ok: false, error: `缺少必填参数：${key}` };
      for (const [key, definition] of Object.entries(props)) {
        if (key in input && !matchesSchema(input[key], definition)) return { ok: false, error: `参数类型不匹配：${key}` };
      }
      return { ok: true, input };
    },
    validate: () => null,
    workspacePath: () => null,
    isConcurrencySafe: () => spec.concurrencySafe,
    async execute(context, input): Promise<ToolResult> {
      try {
        const moduleUrl = pathToFileURL(spec.script).href + "?v=" + fs.statSync(spec.script).mtimeMs;
        const mod = await import(moduleUrl) as { execute?: (ctx: ToolContext, input: unknown) => Promise<ToolResult> | ToolResult; default?: (ctx: ToolContext, input: unknown) => Promise<ToolResult> | ToolResult };
        const execute = mod.execute ?? mod.default;
        if (!execute) throw new Error("脚本必须导出 execute(context, input)");
        const result = await execute(context, input);
        if (!result || typeof result.content !== "string") throw new Error("脚本必须返回包含 content 字符串的结果");
        return { ...result, content: truncateResult(result.content) };
      } catch (error) {
        return { content: `Skill 工具执行失败：${(error as Error).message}`, isError: true };
      }
    },
    summarizeInput(input) {
      const value = summaryKey ? String((input as Record<string, unknown>)[summaryKey] ?? "") : "";
      return value.length > 40 ? value.slice(0, 39) + "…" : value;
    },
    previewInput(input) { return JSON.stringify(input, null, 2); },
    permissionKey() { return { key: `${spec.name}(*)`, label: spec.name }; },
  };
}

function matchesSchema(value: unknown, schema: Record<string, unknown>): boolean {
  if (Array.isArray(schema.enum) && !(schema.enum as unknown[]).includes(value)) return false;
  switch (schema.type) {
    case "string": return typeof value === "string";
    case "number": case "integer": return typeof value === "number" && Number.isFinite(value) && (schema.type !== "integer" || Number.isInteger(value));
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return !!value && typeof value === "object" && !Array.isArray(value);
    default: return true;
  }
}
