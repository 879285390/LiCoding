/** 工具共用的文件系统辅助函数 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import fg from "fast-glob";

/** 相对路径以工作目录为基准解析 */
export function resolvePath(cwd: string, p: string): string {
  return path.resolve(cwd, p);
}

/** 显示用：工作目录以内的显示相对路径，以外的显示绝对路径 */
export function displayPath(cwd: string, abs: string): string {
  const rel = path.relative(cwd, abs);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : abs;
}

/** abs 是否在 cwd 以内（含 cwd 本身）。按路径字面判断（spec 005 Q2） */
export function isInside(cwd: string, abs: string): boolean {
  const rel = path.relative(path.resolve(cwd), path.resolve(abs));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 是否位于初始工作目录或用户已确认加入的目录中 */
export function isInsideWorkspace(cwd: string, abs: string, workspaceDirs: string[] = []): boolean {
  return [cwd, ...workspaceDirs].some((dir) => isInside(dir, abs));
}

/** Resolve existing symlinks, preserving missing path components for new files. */
export function realPathFor(target: string): string {
  let pending = path.resolve(target).split(path.sep).filter(Boolean);
  let resolved = path.parse(path.resolve(target)).root;
  let symlinkHops = 0;
  while (pending.length) {
    const part = pending.shift()!;
    const candidate = path.join(resolved, part);
    try {
      const stat = fsSync.lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        if (++symlinkHops > 40) return path.join(path.parse(candidate).root, "__licoding_unresolved_path__", ...pending);
        const link = fsSync.readlinkSync(candidate);
        resolved = path.resolve(path.isAbsolute(link) ? link : path.resolve(resolved, link));
        pending = [...resolved.split(path.sep).filter(Boolean).slice(path.parse(resolved).root.split(path.sep).filter(Boolean).length), ...pending];
        resolved = path.parse(resolved).root;
      } else {
        resolved = candidate;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") {
        return path.join(path.parse(candidate).root, "__licoding_unresolved_path__", ...pending);
      }
      return path.resolve(candidate, ...pending);
    }
  }
  return resolved;
}

export function isPathWithinRoots(target: string, roots: string[]): boolean {
  const realTarget = realPathFor(target);
  return roots.some((root) => {
    const rel = path.relative(realPathFor(root), realTarget);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

export function checkPathAccess(cwd: string, targetPath: string, workspaceDirs: string[] = []): string | null {
  const abs = resolvePath(cwd, targetPath);
  return isPathWithinRoots(abs, [cwd, ...workspaceDirs]) ? null : `路径位于未授权工作目录之外：${realPathFor(abs)}`;
}

/** WriteFile / EditFile 的 validateFn 共用：只允许修改已授权工作目录以内的文件 */
export function checkWritable(cwd: string, filePath: string, workspaceDirs: string[] = []): string | null {
  const abs = resolvePath(cwd, filePath);
  return isPathWithinRoots(abs, [cwd, ...workspaceDirs]) ? null : `只允许修改工作目录以内的文件：${realPathFor(abs)}`;
}

/** 前 8KB 里有 NUL 字节就当作二进制文件 */
export function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Glob / Grep 默认忽略的目录 */
export const DEFAULT_IGNORE = ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/.licoding/context/**"];

/** 列出 base 下匹配 pattern 的文件（绝对路径 + 修改时间） */
export async function listFiles(base: string, pattern: string): Promise<{ path: string; mtimeMs: number }[]> {
  const entries = await fg(pattern, {
    cwd: base,
    absolute: true,
    onlyFiles: true,
    dot: true,
    ignore: DEFAULT_IGNORE,
    stats: true,
    suppressErrors: true,
    followSymbolicLinks: false,
  });
  return entries.map((e) => ({ path: e.path, mtimeMs: e.stats?.mtimeMs ?? 0 }));
}
