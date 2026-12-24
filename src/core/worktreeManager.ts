import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isPathWithinRoots, realPathFor } from "../tools/util/fsUtil.js";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const COPY_FILES = [
  ".env", ".env.local", ".env.development.local", ".npmrc",
  ".licode/config.json", ".licode/permissions.local.yaml", ".licode/hooks.local.yaml",
  ".licoding/config.json", ".licoding/permissions.local.yaml", ".licoding/hooks.local.yaml",
];
const DEPENDENCY_DIRS = ["node_modules", ".venv", "vendor"];

interface WorktreeState {
  name: string;
  path: string;
  baseHead: string;
  createdAt: number;
  ignoredBaseline?: Record<string, string>;
}

export interface WorktreeHandle {
  path: string;
  name: string;
  restored: boolean;
  initialHead?: string;
}

export interface WorktreeFinish {
  removed: boolean;
  preserved: boolean;
  reason: string;
}

export class WorktreeError extends Error {}

export class WorktreeManager {
  readonly repoRoot?: string;
  readonly worktreeRoot?: string;
  private readonly stateRoot?: string;
  private readonly commonGitDir?: string;

  constructor(startDirectory: string) {
    const root = findGitRoot(startDirectory);
    if (!root) return;
    this.repoRoot = root;
    this.worktreeRoot = path.join(root, ".licode", "worktrees");
    this.stateRoot = path.join(this.worktreeRoot, ".state");
    this.commonGitDir = findCommonGitDir(root);
  }

  startCleanup(): void {
    if (!this.repoRoot) return;
    const timer = setInterval(() => {
      void this.cleanupExpired().catch((error) => console.error(`[worktree] 清理失败：${(error as Error).message}`));
    }, 24 * 60 * 60 * 1000);
    timer.unref();
  }

  create(name: string): WorktreeHandle {
    const safeName = validateWorktreeName(name);
    if (!this.repoRoot || !this.worktreeRoot || !this.stateRoot || !this.commonGitDir) {
      throw new WorktreeError("当前工作目录不在 Git 仓库中，无法创建 Worktree。");
    }
    const target = path.resolve(this.worktreeRoot, ...safeName.split("/"));
    this.assertManagedPath(target);
    if (fs.existsSync(target)) {
      const stat = fs.statSync(target);
      if (!stat.isDirectory() || !isWorktreeGitFile(target, this.commonGitDir)) {
        throw new WorktreeError(`目标目录已存在，但不是本仓库登记的 Worktree：${target}`);
      }
      const state = this.readState(safeName);
      return { path: target, name: safeName, restored: true, ...(state?.baseHead ? { initialHead: state.baseHead } : {}) };
    }

    const baseHead = git(this.repoRoot, ["rev-parse", "HEAD"]).trim();
    const branch = `licode/${safeName}`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      git(this.repoRoot, ["worktree", "add", "-b", branch, target, baseHead]);
    } catch (error) {
      if (!git(this.repoRoot, ["branch", "--list", branch]).trim()) throw error;
      git(this.repoRoot, ["worktree", "add", target, branch]);
    }
    const state: WorktreeState = { name: safeName, path: target, baseHead, createdAt: Date.now() };
    this.writeState(state);
    this.initializeEnvironment(target);
    state.ignoredBaseline = this.localConfigHashes(target);
    this.writeState(state);
    return { path: target, name: safeName, restored: false, initialHead: baseHead };
  }

  finish(handle: WorktreeHandle): WorktreeFinish {
    if (!this.repoRoot || !this.worktreeRoot || !this.stateRoot || !this.commonGitDir) {
      return { removed: false, preserved: true, reason: "无法验证 Worktree 所属仓库，已保留。" };
    }
    try {
      this.assertManagedPath(handle.path);
      if (!isWorktreeGitFile(handle.path, this.commonGitDir)) return { removed: false, preserved: true, reason: "Worktree 元数据不匹配，已保留。" };
      const status = git(handle.path, ["status", "--porcelain", "--untracked-files=all"]).trim();
      if (status) return { removed: false, preserved: true, reason: "存在未提交修改或未跟踪文件，已保留。" };
      const state = this.readState(handle.name);
      if (this.hasIgnoredUserChanges(handle.path, state?.ignoredBaseline ?? {})) {
        return { removed: false, preserved: true, reason: "存在新增或修改的忽略文件，已保留。" };
      }
      const initialHead = handle.initialHead ?? state?.baseHead;
      if (!initialHead) return { removed: false, preserved: true, reason: "缺少初始提交记录，无法确认分支改动是否已合入，已保留。" };
      const ahead = Number(git(handle.path, ["rev-list", "--count", `${initialHead}..HEAD`]).trim());
      if (ahead > 0) return { removed: false, preserved: true, reason: "存在未合入的提交，已保留。" };
      git(this.repoRoot, ["worktree", "remove", handle.path]);
      this.removeState(handle.name);
      return { removed: true, preserved: false, reason: "工作区干净且没有未合入提交，已自动清理。" };
    } catch (error) {
      return { removed: false, preserved: true, reason: `安全检查或清理失败，已保留：${(error as Error).message}` };
    }
  }

  private initializeEnvironment(target: string): void {
    if (!this.repoRoot || !this.commonGitDir) return;
    for (const relative of COPY_FILES) {
      const source = path.join(this.repoRoot, relative);
      const destination = path.join(target, relative);
      try {
        const stat = fs.lstatSync(source);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024 || fs.existsSync(destination)) continue;
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(destination, stat.mode & 0o777);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "EEXIST") {
          console.error(`[worktree] 无法复制本地配置 ${relative}：${(error as Error).message}`);
        }
      }
    }
    for (const relative of DEPENDENCY_DIRS) {
      const source = path.join(this.repoRoot, relative);
      const destination = path.join(target, relative);
      try {
        if (!fs.statSync(source).isDirectory() || fs.existsSync(destination)) continue;
        fs.symlinkSync(source, destination, "dir");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[worktree] 无法链接依赖目录 ${relative}：${(error as Error).message}`);
      }
    }
    try {
      const hooksPath = git(this.repoRoot, ["rev-parse", "--git-path", "hooks"]).trim();
      const absoluteHooksPath = path.isAbsolute(hooksPath) ? hooksPath : path.resolve(this.repoRoot, hooksPath);
      const enabled = git(this.repoRoot, ["config", "--bool", "extensions.worktreeConfig"], true).trim() === "true";
      if (!enabled) git(this.repoRoot, ["config", "extensions.worktreeConfig", "true"]);
      git(target, ["config", "--worktree", "core.hooksPath", absoluteHooksPath]);
    } catch (error) {
      console.error(`[worktree] 无法设置 Worktree 专属 Git hooks：${(error as Error).message}`);
    }
  }

  private localConfigHashes(target: string): Record<string, string> {
    const hashes: Record<string, string> = {};
    for (const relative of COPY_FILES) {
      const file = path.join(target, relative);
      try {
        if (fs.lstatSync(file).isFile()) hashes[relative] = hashFile(file);
      } catch { /* file was not copied */ }
    }
    return hashes;
  }

  private hasIgnoredUserChanges(target: string, baseline: Record<string, string>): boolean {
    const ignored = git(target, ["ls-files", "--others", "--ignored", "--exclude-standard"]).split(/\r?\n/).filter(Boolean);
    const generatedRoots = ["node_modules", ".venv", "vendor", "dist", "target", ".licode/context", ".licode/memory", ".licode/worktrees", ".licoding/context"];
    for (const relative of ignored) {
      const normalized = relative.split(path.sep).join("/");
      if (generatedRoots.some((root) => normalized === root || normalized.startsWith(`${root}/`))) continue;
      const expected = baseline[normalized];
      if (expected && hashFile(path.join(target, normalized)) === expected) continue;
      return true;
    }
    return false;
  }

  private async cleanupExpired(): Promise<void> {
    if (!this.repoRoot || !this.worktreeRoot || !this.stateRoot || !this.commonGitDir || !fs.existsSync(this.stateRoot)) return;
    let files: string[];
    try { files = fs.readdirSync(this.stateRoot).filter((file) => file.endsWith(".json")); } catch { return; }
    for (const file of files) {
      try {
        const state = JSON.parse(fs.readFileSync(path.join(this.stateRoot, file), "utf8")) as WorktreeState;
        if (!isValidState(state) || Date.now() - state.createdAt < RETENTION_MS) continue;
        const expected = path.resolve(this.worktreeRoot, ...validateWorktreeName(state.name).split("/"));
        if (path.resolve(state.path) !== expected) continue;
        this.assertManagedPath(expected);
        if (!isWorktreeGitFile(expected, this.commonGitDir)) continue;
        const registered = git(this.repoRoot, ["worktree", "list", "--porcelain"])
          .split(/\r?\n/).filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9));
        if (!registered.some((entry) => path.resolve(entry) === expected)) continue;
        if (git(expected, ["status", "--porcelain", "--untracked-files=all"]).trim()) continue;
        if (this.hasIgnoredUserChanges(expected, state.ignoredBaseline ?? {})) continue;
        const branchHead = git(expected, ["rev-parse", "HEAD"]).trim();
        if (!gitSucceeds(this.repoRoot, ["merge-base", "--is-ancestor", branchHead, "HEAD"])) continue;
        git(this.repoRoot, ["worktree", "remove", expected]);
        fs.rmSync(path.join(this.stateRoot, file), { force: true });
      } catch (error) {
        console.error(`[worktree] 过期目录保留：${file}（${(error as Error).message}）`);
      }
    }
  }

  private assertManagedPath(target: string): void {
    if (!this.worktreeRoot || !this.repoRoot || !isPathWithinRoots(this.worktreeRoot, [this.repoRoot]) || !isPathWithinRoots(target, [this.worktreeRoot])) {
      throw new WorktreeError(`Worktree 路径越界：${target}`);
    }
    const realRoot = realPathFor(this.worktreeRoot);
    const realTarget = realPathFor(target);
    const relative = path.relative(realRoot, realTarget);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new WorktreeError(`Worktree 符号链接越界：${target}`);
  }

  private stateFile(name: string): string {
    if (!this.stateRoot) throw new WorktreeError("Worktree 状态目录不可用");
    return path.join(this.stateRoot, `${Buffer.from(name).toString("hex")}.json`);
  }

  private readState(name: string): WorktreeState | undefined {
    try {
      const state = JSON.parse(fs.readFileSync(this.stateFile(name), "utf8")) as WorktreeState;
      return isValidState(state) && state.name === name ? state : undefined;
    } catch { return undefined; }
  }

  private writeState(state: WorktreeState): void {
    const file = this.stateFile(state.name);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
  }

  private removeState(name: string): void {
    try { fs.rmSync(this.stateFile(name), { force: true }); } catch { /* best-effort metadata cleanup */ }
  }
}

export function validateWorktreeName(name: string): string {
  if (name.length < 1 || name.length > 80) throw new WorktreeError("Worktree 名称长度必须是 1 到 80 个字符。");
  const segments = name.split("/");
  if (segments.some((segment) =>
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(segment) ||
    segment.includes("..") || segment.endsWith(".") || segment.toLowerCase().endsWith(".lock") || segment.includes("@{"),
  )) {
    throw new WorktreeError("Worktree 名称仅允许字母、数字、点、下划线、连字符和用于嵌套的斜杠；每段须以字母或数字开头。\n");
  }
  return segments.join("/");
}

function findGitRoot(start: string): string | undefined {
  let current = path.resolve(start);
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function findCommonGitDir(repoRoot: string): string | undefined {
  const dotGit = path.join(repoRoot, ".git");
  try {
    if (fs.statSync(dotGit).isDirectory()) return realPathFor(dotGit);
    const text = fs.readFileSync(dotGit, "utf8");
    const gitDirLine = /^gitdir:\s*(.+)$/m.exec(text)?.[1];
    if (!gitDirLine) return undefined;
    const perWorktree = path.resolve(repoRoot, gitDirLine);
    const commonLine = fs.readFileSync(path.join(perWorktree, "commondir"), "utf8").trim();
    return realPathFor(path.resolve(perWorktree, commonLine));
  } catch { return undefined; }
}

function isWorktreeGitFile(target: string, commonGitDir: string): boolean {
  try {
    const gitFile = path.join(target, ".git");
    if (!fs.lstatSync(gitFile).isFile()) return false;
    const gitDirLine = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitFile, "utf8"))?.[1];
    if (!gitDirLine) return false;
    const gitDir = realPathFor(path.resolve(target, gitDirLine));
    const worktreesRoot = realPathFor(path.join(commonGitDir, "worktrees"));
    const relative = path.relative(worktreesRoot, gitDir);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative) || !fs.statSync(gitDir).isDirectory()) return false;
    const backLink = fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").trim();
    return realPathFor(path.resolve(gitDir, backLink)) === realPathFor(gitFile);
  } catch { return false; }
}

function git(cwd: string, args: string[], allowFailure = false): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  } catch (error) {
    if (allowFailure) return "";
    const e = error as Error & { stderr?: Buffer | string };
    throw new WorktreeError(e.stderr?.toString().trim() || e.message);
  }
}

function gitSucceeds(cwd: string, args: string[]): boolean {
  try {
    execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore", timeout: 30_000 });
    return true;
  } catch { return false; }
}

function isValidState(value: unknown): value is WorktreeState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<WorktreeState>;
  return typeof state.name === "string" && typeof state.path === "string" && typeof state.baseHead === "string" && /^[0-9a-f]{40,64}$/i.test(state.baseHead) && typeof state.createdAt === "number" && (state.ignoredBaseline === undefined || (typeof state.ignoredBaseline === "object" && state.ignoredBaseline !== null));
}

function hashFile(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
