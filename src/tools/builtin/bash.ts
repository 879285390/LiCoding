import { spawn } from "node:child_process";
import { z } from "zod";
import { defineTool } from "../defineTool.js";
import type { PermissionKey } from "../types.js";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
/** 进程输出最多保留这么多字符（防止内存暴涨；最终回传给模型的还会再按 30000 截断） */
const MAX_CAPTURE_CHARS = 1_000_000;

/** 只读命令白名单（第一个词）：只用来判断能否并发，Bash 依然每次都需要用户确认（spec 005 Q8） */
const READ_ONLY_COMMANDS = new Set(["ls", "pwd", "cat", "head", "tail", "wc", "echo", "which", "whoami", "date", "file", "stat", "du", "df", "tree"]);
const READ_ONLY_GIT = new Set(["status", "log", "diff", "show", "branch", "remote"]);
/** 出现这些符号就不再是单一的只读命令：串联、管道、重定向、子命令、变量展开 */
const UNSAFE_CHARS = /[;&|<>`$\n]/;

export function isReadOnlyCommand(command: string): boolean {
  const cmd = command.trim();
  if (!cmd || UNSAFE_CHARS.test(cmd)) return false;
  const [first, second] = cmd.split(/\s+/);
  if (first === "git") return second !== undefined && READ_ONLY_GIT.has(second);
  return READ_ONLY_COMMANDS.has(first!);
}

/** 高危命令：永远逐次确认，不提供“总是允许”（spec 006 Q5） */
const NEVER_ALWAYS = new Set(["rm", "mv", "dd", "chmod", "chown", "sudo", "curl", "wget"]);
const NEVER_ALWAYS_GIT = new Set(["push", "reset", "clean"]);
/** 子命令：不以 - 开头，不含 / 和 .（排除选项和路径，如 -s、./src、a.txt） */
const isSubcommand = (w: string | undefined): w is string => !!w && !w.startsWith("-") && !/[/.]/.test(w);
/**
 * 子命令工具（spec 006 v3）：只有这些命令的“第一个词 + 子命令”代表同一类操作，可以按前缀匹配。
 * 其他命令（尤其是 python / node / bash / sh / npx 这类解释器）一律按完整命令精确匹配：
 * 允许过 `python a.py` 不代表允许 `python -c "任意代码"`。
 */
const SUBCOMMAND_TOOLS = new Set([
  "git", "npm", "pnpm", "yarn", "bun", "deno", "cargo", "go", "docker", "kubectl",
  "make", "pip", "pip3", "uv", "poetry", "brew", "gradle", "mvn", "dotnet", "swift",
]);
const RUN_SCRIPT_TOOLS = new Set(["npm", "pnpm", "yarn"]);

/**
 * “总是允许”的规则键（spec 006 §4.1 v3）。
 * - 子命令工具按前缀：npm test -- --watch → Bash(npm test)；git status -s → Bash(git status)；npm run build → Bash(npm run build)
 * - 其他命令按完整命令：python a.py → Bash(python a.py)
 * - 含组合符号的命令、高危命令返回 null（只能逐次确认）
 */
export function bashPermissionKey(command: string): PermissionKey | null {
  const cmd = command.trim();
  if (!cmd || UNSAFE_CHARS.test(cmd)) return null;
  const words = cmd.split(/\s+/);
  const [first, second, third] = words as [string, string | undefined, string | undefined];
  if (NEVER_ALWAYS.has(first)) return null;
  if (first === "git" && second && NEVER_ALWAYS_GIT.has(second)) return null;

  let label: string;
  if (SUBCOMMAND_TOOLS.has(first) && isSubcommand(second)) {
    const prefix = [first, second];
    if (RUN_SCRIPT_TOOLS.has(first) && second === "run" && isSubcommand(third)) prefix.push(third);
    label = prefix.join(" ");
  } else {
    label = words.join(" "); // 完整命令（多个空格归一）
  }
  return { key: `Bash(${label})`, label };
}

export const bashTool = defineTool({
  name: "Bash",
  description:
    "在工作目录下用用户的 shell 执行命令，返回合并后的标准输出、标准错误和退出码。可用 working_directory 选择本轮已授权的其他目录。" +
    "这是低优先级的通用工具：只有任务确实需要运行 shell 命令且没有专用工具可用时才调用。运行测试、构建、git 等操作可用 Bash；列文件用 Glob，搜索内容用 Grep，读取用 ReadFile，写入用 WriteFile，编辑用 EditFile。不要用 Bash 执行 ls、find、grep、rg、cat、head、tail、sed 或 awk。" +
    `不要运行需要交互输入的命令。默认超时 ${DEFAULT_TIMEOUT_MS / 1000} 秒。`,
  inputSchema: z.object({
    command: z.string().min(1).describe("要执行的命令"),
    description: z.string().min(1).optional().describe("说明这条命令要做什么；每次调用时应填写"),
    timeout_ms: z
      .number()
      .int()
      .min(1)
      .max(MAX_TIMEOUT_MS)
      .optional()
      .describe(`超时时间（毫秒），默认 ${DEFAULT_TIMEOUT_MS}，最大 ${MAX_TIMEOUT_MS}`),
    working_directory: z.string().optional().describe("可选：命令的工作目录；相对路径以初始工作目录为基准，未授权目录会先询问用户"),
  }),
  workspacePath: (input, context) => input.working_directory ? path.resolve(context.cwd, input.working_directory) : null,
  readOnly: false,
  destructive: true, // 命令可能做任何事
  concurrencySafe: (input) => isReadOnlyCommand(input.command),
  permissionKey: (input) => bashPermissionKey(input.command),
  category: "shell",
  executeFn: (context, input) =>
    new Promise((resolve) => {
      const timeoutMs = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;
      const shell = process.env.SHELL || "/bin/bash";
      // detached：子进程成为新进程组的组长，结束时可以连同它启动的子进程一起结束
      const child = spawn(shell, ["-c", input.command], {
        cwd: input.working_directory ? path.resolve(context.cwd, input.working_directory) : context.cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
      });

      let output = "";
      let captured = 0;
      const onData = (chunk: Buffer) => {
        if (captured >= MAX_CAPTURE_CHARS) return;
        const s = chunk.toString("utf8");
        output += s.slice(0, MAX_CAPTURE_CHARS - captured);
        captured += s.length;
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);

      let stoppedBy: "timeout" | "abort" | null = null;
      const killGroup = () => {
        try {
          process.kill(-child.pid!, "SIGTERM");
          setTimeout(() => {
            try {
              process.kill(-child.pid!, "SIGKILL");
            } catch {
              // 已经退出
            }
          }, 2000).unref();
        } catch {
          // 已经退出
        }
      };
      const timer = setTimeout(() => {
        stoppedBy = "timeout";
        killGroup();
      }, timeoutMs);
      const onAbort = () => {
        stoppedBy = "abort";
        killGroup();
      };
      context.signal.addEventListener("abort", onAbort, { once: true });
      if (context.signal.aborted) onAbort();

      const finish = (code: number | null, error?: Error) => {
        clearTimeout(timer);
        context.signal.removeEventListener("abort", onAbort);
        const out = output.trimEnd() || "（没有输出）";
        if (error) return resolve({ content: `命令启动失败：${error.message}`, isError: true, summary: "启动失败" });
        if (stoppedBy === "timeout")
          return resolve({ content: `${out}\n\n[命令超时（${timeoutMs}ms），已结束]`, isError: true, summary: "超时" });
        if (stoppedBy === "abort") return resolve({ content: `${out}\n\n[已被用户中断]`, isError: true, summary: "已中断" });
        resolve({ content: `${out}\n\n[退出码 ${code}]`, isError: code !== 0, summary: `退出码 ${code}` });
      };
      child.on("error", (err) => finish(null, err));
      child.on("close", (code) => finish(code));
    }),
});
