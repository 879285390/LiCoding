/**
 * “总是允许”规则（spec 006）。
 *
 * - 规则按项目（工作目录的真实路径）分组，写入 ~/.licoding/permissions.json，长期有效（Q2 / Q7 方案 A）
 * - 文件权限 600、目录 700；写入时加文件锁 → 重新读取 → 合并 → 写临时文件 → 改名替换（R15）
 * - 文件损坏：不启用任何规则、不覆盖文件，之后新增的规则只在本次运行有效（R14）
 */
import fs from "node:fs";
import path from "node:path";

export interface PermissionRule {
  key: string;
  createdAt: string;
  /** 创建规则时的会话 ID（R16） */
  conversationId?: string;
}

interface RulesFile {
  version: 1;
  projects: Record<string, PermissionRule[]>;
}

const RULE_KEY_RE = /^([A-Za-z][A-Za-z0-9_]*)\((.+)\)$/;
const LOCK_STALE_MS = 2000;
const LOCK_RETRY_MS = 5;
const LOCK_MAX_WAIT_MS = 3000;

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class PermissionStore {
  private rules: PermissionRule[] = [];
  private hits = new Map<string, number>();
  /** false：只在内存里（文件损坏，或者没有文件路径） */
  private persistent: boolean;
  /** 加载时文件损坏的原因（R14），用于启动时提示 */
  readonly loadError: string | null = null;
  readonly project: string;

  /**
   * @param file 规则文件路径；null 表示只在内存里（单元检查使用）
   * @param projectDir 工作目录
   * @param knownTools 已注册的工具名；文件里其他工具的规则会被忽略（P11）
   */
  constructor(
    private file: string | null,
    projectDir: string,
    private knownTools: string[],
  ) {
    this.project = realpath(projectDir);
    this.persistent = file !== null;
    if (!file) return;
    const loaded = this.readFile();
    if (!loaded.ok) {
      this.loadError = loaded.error;
      this.persistent = false;
      return;
    }
    this.rules = this.validRules(loaded.data.projects[this.project] ?? []);
  }

  /** 规则文件路径（只在内存里时为 null） */
  get filePath(): string | null {
    return this.file;
  }

  /** 规则会不会写进文件（文件损坏时为 false） */
  get isPersistent(): boolean {
    return this.persistent;
  }

  list(): (PermissionRule & { hits: number })[] {
    return this.rules.map((r) => ({ ...r, hits: this.hits.get(r.key) ?? 0 }));
  }

  /** 查找规则；命中时计数（只在内存里，不写文件） */
  match(key: string): PermissionRule | undefined {
    const rule = this.rules.find((r) => r.key === key);
    if (rule) this.hits.set(key, (this.hits.get(key) ?? 0) + 1);
    return rule;
  }

  add(key: string, conversationId?: string): { persisted: boolean } {
    const rule: PermissionRule = { key, createdAt: new Date().toISOString(), conversationId };
    if (!this.rules.some((r) => r.key === key)) this.rules.push(rule);
    return { persisted: this.update((list) => (list.some((r) => r.key === key) ? list : [...list, rule])) };
  }

  /** 撤销第 index 条（从 1 开始）；返回被撤销的规则 */
  revoke(index: number): PermissionRule | undefined {
    const rule = this.rules[index - 1];
    if (!rule) return undefined;
    this.rules.splice(index - 1, 1);
    this.update((list) => list.filter((r) => r.key !== rule.key));
    return rule;
  }

  /** 清空当前项目的规则（其他项目不受影响）；返回清空的条数 */
  clear(): number {
    const n = this.rules.length;
    this.rules = [];
    this.update(() => []);
    return n;
  }

  // ───────────── 持久化 ─────────────

  /** 加锁 → 重新读取 → 修改当前项目的规则 → 原子写回。返回是否写入成功 */
  private update(mutate: (list: PermissionRule[]) => PermissionRule[]): boolean {
    if (!this.persistent || !this.file) return false;
    const unlock = this.lock();
    try {
      const loaded = this.readFile();
      if (!loaded.ok) {
        // 运行过程中文件被改坏了：不覆盖，降级为只在内存里
        this.persistent = false;
        return false;
      }
      const data = loaded.data;
      const next = mutate(data.projects[this.project] ?? []);
      if (next.length) data.projects[this.project] = next;
      else delete data.projects[this.project];
      this.writeAtomic(data);
      // 顺便同步其他进程新加的规则
      this.rules = this.validRules(next);
      return true;
    } catch {
      this.persistent = false;
      return false;
    } finally {
      unlock();
    }
  }

  private readFile(): { ok: true; data: RulesFile } | { ok: false; error: string } {
    let text: string;
    try {
      text = fs.readFileSync(this.file!, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, data: { version: 1, projects: {} } };
      return { ok: false, error: (e as Error).message };
    }
    try {
      const data = JSON.parse(text) as RulesFile;
      if (typeof data !== "object" || data === null || typeof data.projects !== "object" || data.projects === null || Array.isArray(data.projects)) {
        return { ok: false, error: "缺少 projects 字段" };
      }
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: `不是合法的 JSON：${(e as Error).message}` };
    }
  }

  private writeAtomic(data: RulesFile) {
    const dir = path.dirname(this.file!);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file!);
  }

  /** 简单的文件锁：独占创建 .lock 文件；超过 2 秒的锁视为残留并清除 */
  private lock(): () => void {
    const lockFile = `${this.file}.lock`;
    fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
    const start = Date.now();
    for (;;) {
      try {
        fs.closeSync(fs.openSync(lockFile, "wx", 0o600));
        return () => fs.rmSync(lockFile, { force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          if (Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE_MS) fs.rmSync(lockFile, { force: true });
        } catch {
          // 锁刚被释放
        }
        if (Date.now() - start > LOCK_MAX_WAIT_MS) throw new Error("等待规则文件锁超时");
        sleepSync(LOCK_RETRY_MS);
      }
    }
  }

  /** 过滤掉格式不对、工具未注册的规则（P11） */
  private validRules(list: unknown): PermissionRule[] {
    if (!Array.isArray(list)) return [];
    return list.filter((r): r is PermissionRule => {
      if (typeof r !== "object" || r === null || typeof (r as PermissionRule).key !== "string") return false;
      const m = RULE_KEY_RE.exec((r as PermissionRule).key);
      return !!m && this.knownTools.includes(m[1]!);
    });
  }
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
