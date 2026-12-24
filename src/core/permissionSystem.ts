import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import { isPathWithinRoots, realPathFor } from "../tools/util/fsUtil.js";

export type PermissionMode = "strict" | "default" | "allow";
export type PermissionAction = "allow" | "deny";
export type PermissionScope = "session" | "local" | "project" | "user";

export interface PermissionRule {
  match: string;
  action: PermissionAction;
  scope: PermissionScope;
}

interface RulesConfig {
  mode?: PermissionMode;
  rules: { match: string; action: PermissionAction }[];
}

interface LoadedLayer {
  scope: Exclude<PermissionScope, "session">;
  file: string;
  config: RulesConfig;
}

const TOOL_MATCH = /^([A-Za-z][A-Za-z0-9_]*)\((.*)\)$/s;

function isMode(value: unknown): value is PermissionMode {
  return value === "strict" || value === "default" || value === "allow";
}

function isAction(value: unknown): value is PermissionAction {
  return value === "allow" || value === "deny";
}

function globRegex(pattern: string, shellPattern: boolean): RegExp {
  let source = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i++;
      }
    } else if (ch === "*") {
      source += shellPattern ? ".*" : "[^/]*";
    } else if (ch === "?") {
      source += shellPattern ? "." : "[^/]";
    } else {
      source += ch.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

function matches(ruleText: string, toolName: string, values: string[]): boolean {
  return matchRuleExpression(ruleText, toolName, values);
}

export function matchRuleExpression(ruleText: string, toolName: string, values: string[]): boolean {
  const parsed = TOOL_MATCH.exec(ruleText);
  if (!parsed || parsed[1] !== toolName) return false;
  const pattern = parsed[2]!;
  const negative = pattern.startsWith("!");
  const target = negative ? pattern.slice(1) : pattern;
  const matched = values.some((value) => matchValuePattern(target, value, toolName === "Bash"));
  return negative ? !matched : matched;
}

export function validateRuleExpression(ruleText: string): void {
  const parsed = TOOL_MATCH.exec(ruleText);
  if (!parsed || !parsed[2]) throw new Error("必须采用 Tool(pattern) 格式");
  const pattern = parsed[2]!.startsWith("!") ? parsed[2]!.slice(1) : parsed[2]!;
  if (!pattern) throw new Error("匹配模式不能为空");
  if (pattern.startsWith("!") || (pattern.startsWith("=") && pattern.length === 1)) throw new Error("反向和精确匹配必须包含有效模式");
  const regex = /^\/([\s\S]*)\/([imsu]*)$/.exec(pattern);
  if (regex) new RegExp(regex[1]!, regex[2]);
  else if (!pattern.startsWith("=")) globRegex(pattern, parsed[1] === "Bash");
}

function matchValuePattern(pattern: string, value: string, shellPattern: boolean): boolean {
  if (pattern.startsWith("=")) return value === pattern.slice(1);
  const regex = /^\/([\s\S]*)\/([imsu]*)$/.exec(pattern);
  if (regex) return new RegExp(regex[1]!, regex[2]).test(value);
  if (!/[*?]/.test(pattern)) return value === pattern;
  return globRegex(pattern, shellPattern).test(value);
}

export function ruleSubjectValues(toolName: string, input: unknown, cwd: string, realPath?: string): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const values: string[] = [];
  const record = input as Record<string, unknown>;
  if (toolName === "Bash" && typeof record.command === "string") values.push(record.command.trim());
  for (const key of ["file_path", "path", "working_directory"]) {
    if (typeof record[key] !== "string" || !record[key]) continue;
    values.push(realPath ?? realPathFor(path.resolve(cwd, record[key] as string)));
    values.push(record[key] as string);
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === "description" || ["file_path", "path", "working_directory", "content", "old_string", "new_string"].includes(key)) continue;
    if (typeof value === "string" && value.trim()) values.push(value.trim());
  }
  if (!values.length) values.push("*");
  return [...new Set(values)];
}

export class PermissionSystem {
  readonly project: string;
  readonly loadErrors: string[] = [];
  readonly userFile: string;
  readonly projectFile: string;
  readonly localFile: string;
  private layers: LoadedLayer[];
  private sessionRules: { match: string; action: PermissionAction }[] = [];
  private sessionMode?: PermissionMode;

  constructor(projectDir: string, private knownTools: string[], userConfigDir = path.join(os.homedir(), ".licoding")) {
    this.project = realPathFor(projectDir);
    this.userFile = path.join(userConfigDir, "permissions.yaml");
    this.projectFile = path.join(this.project, ".licoding", "permissions.yaml");
    this.localFile = path.join(this.project, ".licoding", "permissions.local.yaml");
    this.layers = [
      this.loadLayer("user", this.userFile),
      this.loadLayer("project", this.projectFile),
      this.loadLayer("local", this.localFile),
    ];
  }

  get mode(): PermissionMode {
    return this.sessionMode ?? this.config("local").mode ?? this.config("project").mode ?? this.config("user").mode ?? "default";
  }

  get filePath(): string {
    return this.localFile;
  }

  get isPersistent(): boolean {
    return !this.loadErrors.some((error) => error.startsWith(`${this.localFile}:`));
  }

  evaluate(
    toolName: string,
    input: unknown,
    cwd: string,
    readOnly: boolean,
    realPath?: string,
  ): { decision: "allow" | "deny" | "confirm"; rule?: PermissionRule; mode: PermissionMode } {
    const mode = this.mode;
    if (mode === "strict") return { decision: "confirm", mode };
    if (mode === "allow") return { decision: "allow", mode };

    const values = ruleSubjectValues(toolName, input, cwd, realPath);
    const sources = [
      { scope: "session" as const, rules: this.sessionRules },
      ...[...this.layers].reverse().map((layer) => ({ scope: layer.scope, rules: layer.config.rules })),
    ];
    for (const source of sources) {
      const matchesInLayer = source.rules
        .map((rule, index) => ({ rule, index, parsed: TOOL_MATCH.exec(rule.match) }))
        .filter(({ rule }) => matches(rule.match, toolName, values))
        .sort((a, b) => specificity(b.rule.match) - specificity(a.rule.match) || b.index - a.index);
      const found = matchesInLayer[0]?.rule;
      if (found) {
        const rule: PermissionRule = { ...found, scope: source.scope };
        return { decision: found.action, rule, mode };
      }
    }
    return { decision: readOnly ? "allow" : "confirm", mode };
  }

  addSessionRule(match: string, action: PermissionAction = "allow"): void {
    this.assertKnownRule(match);
    this.upsert(this.sessionRules, { match, action });
  }

  exactRuleFor(toolName: string, input: unknown, cwd: string): string {
    const values = ruleSubjectValues(toolName, input, cwd);
    const subject = toolName === "Bash" && values.length ? values[0]! : values[0] ?? "*";
    return `${toolName}(${subject.replace(/[)]/g, "\\)")})`;
  }

  clearSession(): void {
    this.sessionRules = [];
    this.sessionMode = undefined;
  }

  addPermanentRule(match: string, action: PermissionAction = "allow"): { persisted: boolean } {
    this.assertKnownRule(match);
    const layer = this.layers.find((item) => item.scope === "local")!;
    const previous = [...layer.config.rules];
    this.upsert(layer.config.rules, { match, action });
    const persisted = this.writeLayer(layer);
    if (!persisted) layer.config.rules = previous;
    return { persisted };
  }

  setMode(mode: PermissionMode, scope: "session" | "user" | "project" | "local" = "session"): boolean {
    if (scope === "session") {
      this.sessionMode = mode;
      return true;
    }
    const layer = this.layers.find((item) => item.scope === scope)!;
    const previous = layer.config.mode;
    layer.config.mode = mode;
    const persisted = this.writeLayer(layer);
    if (!persisted) layer.config.mode = previous;
    return persisted;
  }

  list(): PermissionRule[] {
    return [
      ...this.sessionRules.map((rule) => ({ ...rule, scope: "session" as const })),
      ...[...this.layers].reverse().flatMap((layer) => layer.config.rules.map((rule) => ({ ...rule, scope: layer.scope }))),
    ];
  }

  revoke(index: number): PermissionRule | undefined {
    const rules = this.list();
    const target = rules[index - 1];
    if (!target) return undefined;
    if (target.scope === "session") {
      this.sessionRules = this.sessionRules.filter((rule) => rule.match !== target.match || rule.action !== target.action);
    } else {
      const layer = this.layers.find((item) => item.scope === target.scope)!;
      layer.config.rules = layer.config.rules.filter((rule) => rule.match !== target.match || rule.action !== target.action);
      this.writeLayer(layer);
    }
    return target;
  }

  clear(): number {
    const before = this.sessionRules.length + this.config("local").rules.length + this.config("project").rules.length;
    this.sessionRules = [];
    for (const scope of ["local", "project"] as const) {
      const layer = this.layers.find((item) => item.scope === scope)!;
      layer.config.rules = [];
      this.writeLayer(layer);
    }
    return before;
  }

  format(): string {
    const rows = this.list();
    const header = `权限模式：${this.mode}（session > local > project > user；放行模式仍受黑名单和路径沙箱约束）`;
    if (!rows.length) return `${header}\n没有权限规则。`;
    return [header, ...rows.map((rule, index) => `  ${index + 1}. ${rule.action} ${rule.match} · ${rule.scope}`), "  修改模式：/permissions mode <strict|default|allow> [session|user|project|local]", "  撤销规则：/permissions revoke <编号>；清空项目级规则：/permissions clear"].join("\n");
  }

  private config(scope: Exclude<PermissionScope, "session">): RulesConfig {
    return this.layers.find((layer) => layer.scope === scope)!.config;
  }

  private loadLayer(scope: LoadedLayer["scope"], file: string): LoadedLayer {
    const layer: LoadedLayer = { scope, file, config: { rules: [] } };
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return layer;
      this.loadErrors.push(`${file}: ${(error as Error).message}`);
      return layer;
    }
    try {
      const data = parse(text) as unknown;
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("根节点必须是 mapping");
      const raw = data as { mode?: unknown; rules?: unknown };
      if (raw.mode !== undefined && !isMode(raw.mode)) throw new Error("mode 必须是 strict、default 或 allow");
      if (raw.rules !== undefined && !Array.isArray(raw.rules)) throw new Error("rules 必须是列表");
      const rules = (raw.rules ?? []).map((rule, index) => {
        if (!rule || typeof rule !== "object" || Array.isArray(rule)) throw new Error(`rules[${index}] 必须是 mapping`);
        const item = rule as { match?: unknown; action?: unknown };
        const parsed = typeof item.match === "string" ? TOOL_MATCH.exec(item.match) : null;
        if (!parsed || !this.knownTools.includes(parsed[1]!) || !isAction(item.action)) {
          throw new Error(`rules[${index}] 必须使用已注册工具名和 allow/deny action`);
        }
        validateRuleExpression(item.match as string);
        return { match: item.match as string, action: item.action };
      });
      layer.config = { ...(raw.mode ? { mode: raw.mode as PermissionMode } : {}), rules };
    } catch (error) {
      this.loadErrors.push(`${file}: ${(error as Error).message}`);
    }
    return layer;
  }

  private writeLayer(layer: LoadedLayer): boolean {
    if (this.loadErrors.some((error) => error.startsWith(`${layer.file}:`))) return false;
    try {
      fs.mkdirSync(path.dirname(layer.file), { recursive: true, mode: 0o700 });
      const temp = `${layer.file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(temp, stringify(layer.config), { mode: 0o600 });
      fs.renameSync(temp, layer.file);
      return true;
    } catch {
      return false;
    }
  }

  private assertKnownRule(match: string): void {
    const parsed = TOOL_MATCH.exec(match);
    if (!parsed || !this.knownTools.includes(parsed[1]!)) throw new Error(`无效权限规则：${match}`);
    validateRuleExpression(match);
  }

  private upsert(rules: { match: string; action: PermissionAction }[], rule: { match: string; action: PermissionAction }): void {
    const index = rules.findIndex((item) => item.match === rule.match);
    if (index >= 0) rules[index] = rule;
    else rules.push(rule);
  }
}

function specificity(rule: string): number {
  return rule.replace(/[*?]/g, "").length;
}

export function getHardBlockedCommand(command: string): string | null {
  const patterns: [RegExp, string][] = [
    [/(?:^|[;&|]+\s*)\s*(?:\S+\/)?(?:sudo|su|rm|rmdir|unlink|shred|dd|mkfs(?:\.\w+)?|chmod|chown|chflags|killall|shutdown|reboot)\b/i, "命中不可配置的高危命令黑名单"],
    [/\bgit\s+push\b(?=[^\n]*(?:--force(?:-with-lease)?\b|\s-f(?:\s|$)))/i, "禁止 force push"],
    [/\bgit\s+reset\b(?=[^\n]*\s--hard\b)/i, "禁止 git reset --hard"],
    [/\bgit\s+clean\b(?=[^\n]*(?:\s-f|\s--force)\b)/i, "禁止 git clean 强制删除"],
    [/\bDROP\s+(?:DATABASE|SCHEMA|TABLE)\b/i, "命中数据库删除命令黑名单"],
  ];
  return patterns.find(([pattern]) => pattern.test(command))?.[1] ?? null;
}
