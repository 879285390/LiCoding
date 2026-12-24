# LiCoding

终端 AI 编程助手（TypeScript + Ink），支持 **DeepSeek**、**Anthropic Claude** 和 **OpenAI 兼容接口**。所有对话都使用 SSE 流式输出。

## 快速开始

```bash
npm install
npm run dev                  # 开发模式（tsx 直接运行源码）
npm run build && npm start   # 编译后运行
npm link                     # 全局安装 `licode` / `licoding` 命令
```

全局链接后，在任意目录运行 `licode` 即可启动，当前所在目录会作为 Agent 工作目录；`licoding` 也可用。首次运行时会自动生成配置文件 `~/.licoding/config.json`，然后退出。把 API Key 填进去后再运行一次即可。

## 配置文件 `~/.licoding/config.json`

```json
{
  "provider": "deepseek",
  "model": "",
  "thinking": true,
  "effort": "high",
  "providers": {
    "deepseek":  { "apiKey": "sk-...", "baseURL": "https://api.deepseek.com" },
    "anthropic": { "apiKey": "" },
    "openai":    { "apiKey": "", "baseURL": "" }
  }
}
```

### MCP Server

用户级和项目级配置都可以声明 `mcpServers` map。项目配置放在项目根目录的 `.licoding/config.json`，同名 Server 由项目配置覆盖用户配置。启动时会尝试连接全部 Server，并把发现的工具命名为 `MCP_<Server名>_<工具名>` 加入 `/tools`；单个 Server 连接失败只显示提示，不影响其他 Server。stdio 子进程和 HTTP 客户端会在退出时关闭。

```json
{
  "mcpServers": {
    "filesystem": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/project"],
      "env": { "TOKEN": "${FILESYSTEM_TOKEN}" }
    },
    "internal-api": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${MCP_TOKEN}" }
    }
  }
}
```

MCP 工具参数 schema 会转发给模型。所有 MCP 工具默认作为有副作用的工具处理，按当前权限档位执行确认；调用失败会作为工具错误返回给模型。环境变量只在 `env` 和 `headers` 的值里展开，变量未设置时该 Server 会连接失败并显示原因。

| 字段 | 说明 |
|---|---|
| `provider` | `deepseek` \| `anthropic` \| `openai` |
| `model` | 留空时使用默认模型：deepseek 为 `deepseek-v4-pro`，anthropic 为 `claude-opus-5-5`；openai 必须填写 |
| `thinking` | DeepSeek 思考模式开关 |
| `effort` | 思考深度 `low` \| `medium` \| `high` \| `xhigh` \| `max`。DeepSeek 只有三档：medium 按 high 处理，xhigh 按 max 处理 |
| `providers.<name>.apiKey` | 对应 Provider 的 API Key。anthropic 留空时，会改用 `ANTHROPIC_API_KEY` 或 `ant auth login` 的凭据 |
| `providers.<name>.baseURL` | 接口地址，可接代理，或通义千问、Kimi、Ollama 等兼容服务 |
| `mcpServers` | 可选 MCP Server map；项目级 `.licoding/config.json` 中同名配置覆盖用户级 |

> ⚠️ 这个文件明文保存 API Key。生成时权限已设为 600（只有你自己能读写），**不要把它复制进任何 git 仓库**。

### 用环境变量临时覆盖

优先级：**环境变量 > 配置文件 > 默认值**。

| 环境变量 | 覆盖的字段 |
|---|---|
| `LICODING_PROVIDER` / `LICODING_MODEL` / `LICODING_EFFORT` | 同名字段 |
| `LICODING_THINKING` | `thinking`（`on` / `off`） |
| `LICODING_MARKDOWN` | `markdown`（`on` / `off`，默认 on） |
| `LICODING_BASE_URL` | 当前 Provider 的 `baseURL` |
| `DEEPSEEK_API_KEY` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | 对应 Provider 的 `apiKey` |
| `LICODING_CONFIG` | 配置文件路径（测试用；会话日志写在它所在目录的 `sessions/` 下） |
| `LICODING_DEBUG_TTY` | 设为 `1` 时录制终端原始输出到 `<会话ID>.tty.log`（排查显示问题用） |

## Prompt 架构

- `src/core/prompt.ts` 按角色设定、行为准则、工具指南、代码质量、安全边界、任务模式和输出风格拼接静态 System Prompt；运行时模式指令单独追加。
- `src/core/promptPipeline.ts` 负责 API 槽位：静态提示词、环境上下文和模式指令进入 `system`；项目指令、自动记忆、System Reminder 与对话历史进入 `messages`；工具定义进入 `tools`。
- 项目指令从 `LiCODE.md`、`.licode/LiCODE.md` 和 `~/.licode/LiCODE.md` 加载；自动记忆索引来自项目和用户的 `.licode/memory/`。

## Skills

Skill 启动时只向模型展示名称和简介；模型调用 `LoadSkill` 后才读取完整 SOP、注册短命令并启用工具白名单。内置 Skill 位于 `skills/`，用户级和项目级目录分别为 `~/.licode/skills/` 和 `<项目>/.licode/skills/`，同名时项目级覆盖用户级、用户级覆盖内置。

入口文件为 `SKILL.md`，格式如下：

```markdown
---
name: review
description: 检查当前代码变更中的缺陷和回归风险
tools:
  - ReadFile
  - Grep
mode: shared
history: 5
---

按以下步骤执行……

用户输入：{{input}}
```

`mode` 可设为 `shared` 或 `isolated`；独立模式在子对话中运行，并将结果摘要返回主对话。可选 `model` 指定执行模型。目录型 Skill 可在 `tools/<名称>.json` 放 JSON Schema，并在同目录放导出 `execute(context, input)` 的 `.mjs` / `.js` 实现文件。

## Hooks

Hooks 在 Agent 生命周期事件上执行，配置按用户级、项目级、本地级顺序合并：`~/.licoding/hooks.yaml`、`.licoding/hooks.yaml`、`.licoding/hooks.local.yaml`。本地文件不提交到版本控制；任一配置无效时启动会集中报告错误并停止。

事件包括 `session_start`、`session_end`、`turn_start`、`turn_end`、`message_start`、`message_end`、`request_start`、`request_end`、`tool_before` 和 `tool_after`。条件可省略；指定时必须使用 `all` 或 `any` 其中一种，匹配表达式沿用权限规则的 `Tool(pattern)` 格式：普通文本精确匹配，`*` / `?` 做 glob 匹配，`=文本` 强制精确匹配，`/正则/flags` 使用正则，`!pattern` 表示反向匹配。生命周期范围可用 `Session(...)`、`Turn(...)`、`Message(...)`、`Request(...)` 和 `Event(...)`。

支持 `command`、`prompt`、`http` 和暂未接入执行器的 `subagent` 动作。`prompt` 内容注入后续模型请求；`tool_before` 上的 `prompt` 可以用 `block: true` 将拒绝原因作为工具结果交给模型。`once: true` 只在当前进程内生效；`async: true` 仅允许命令和 HTTP 动作，拦截事件不能异步。命令超时默认 10 秒，可用 `timeout_ms` 设置，范围 1–300000 毫秒。Hook 运行失败只写入 stderr 日志，不中断 Agent。

```yaml
hooks:
  - event: tool_before
    if:
      all:
        - 'Bash(rm *)'
    action:
      type: prompt
      block: true
      text: '禁止运行 rm 命令，请选择可恢复的清理方式。'

  - event: tool_after
    if:
      any:
        - 'EditFile(src/**/*.ts)'
    action:
      type: command
      command: npm run format
    async: true
    timeout_ms: 30000
```

## 子 Agent

`Agent` 是固定注册的委派工具。`type: defined` 使用预定义角色；`type: fork` 继承当前对话历史并强制后台运行。`execution` 可设 `foreground`、`background` 或 `auto`；`auto` 默认等待 30 秒，仍未完成就转后台。前台等待期间按 `b` 可手动转后台，按 Esc 可中断仍在前台运行的任务。Fork 使用当前工作目录、主模型和工具定义，并把可见工具收窄到后台白名单。

角色可设置 `isolation: worktree`，这会在仓库内 `.licode/worktrees/<名称>` 创建独立 Git 分支 `licode/<名称>`。工具执行、环境提示、项目指令、上下文压缩文件和项目记忆都以 Worktree 目录为工作根。可在 `Agent` 工具参数里传 `worktree_name` 复用既有目录；恢复时只检查本地文件系统，不运行 Git 命令。完成后，干净且没有新提交的目录会移除；含未提交文件或未合入提交时保留并返回路径。过期清理每天检查一次，只移除超过 30 天、工作区干净且提交已合入当前主工作区的目录。

创建时会复制有限的本地配置文件、为 Worktree 设置独立 Git hooks 路径，并尝试链接根目录中的 `node_modules`、`.venv` 和 `vendor`。其它忽略文件不会自动复制。Worktree 根目录已加入 `.gitignore`。

后台任务完成后，结果会注入发起它的会话中下一次请求的 System Reminder；`/agents` 可查看角色、任务状态和用量。任务和权限状态只存在当前进程，不跨会话持久化。所有子 Agent 都禁止调用 `Agent` 和 `LoadSkill`，避免嵌套任务及修改父会话的 Skill 状态；后台工具默认只开放只读工具，角色可通过 `background_allowlist` 显式扩展。子 Agent 不弹出交互式权限确认，未获自动授权的写入会被拒绝。

角色 Markdown 按插件、内置、用户、项目的顺序加载，同名由后加载者覆盖：插件的 `agents/`、应用包 `agents/`、`~/.licode/agents/`、项目 `.licode/agents/`。Frontmatter 示例：

```yaml
---
name: explorer
description: 只读探索代码结构
tools_allowlist: [ReadFile, Glob, Grep]
tools_denylist: []
background_allowlist: [ReadFile, Glob, Grep]
model: inherit # 也可用 haiku、sonnet、opus 或具体模型 ID
max_turns: 10
permission_mode: default # inherit、strict、default、allow
isolation: worktree # none 或 worktree
---
在这里写角色身份、职责和工作方式。
```

内置角色包括 `explorer`、`reviewer` 和 `implementer`。`implementer` 在独立 Worktree 中工作，并获准使用只读文件工具和文件编辑工具。定义式调用需要指定 `role`；Fork 可以不指定角色，或附加一个角色职责。

## 团队协作（实验性）

在用户配置中设置 `"team": { "enabled": true, "coordinator": { "enabled": true } }` 可注册仅主 Agent 可见的 `TeamLead` 管理工具。Coordinator 还必须在启动前设置 `LICODING_COORDINATOR=1`；两项条件缺一时不会启用。激活后主 Agent 仅保留只读工具、Bash 和 `TeamLead`。

团队数据位于 `~/.licode/teams/<小组名>/`，包括成员名册、共享任务 JSON 和每位成员的 JSONL 邮箱。邮箱/任务文件通过排他锁保护，并清理过期锁。`createMemberTeamTools` 提供成员侧任务和邮箱工具工厂；普通子 Agent 不会收到这些工具。

当前版本提供持久化数据层和 Lead 的小组/任务/消息管理，但成员任务的实际运行器、终端窗格唤醒、审批后恢复、成员上下文恢复和 Worktree 合并尚未接入。指定 `terminal` 后端会明确报错，不会静默改用同进程模式。

命令动作可通过 `LICODE_HOOK_EVENT` 和 `LICODE_HOOK_CONTEXT` 环境变量读取事件数据；HTTP 的 URL、headers、body 支持 `{{event}}`、`{{cwd}}`、`{{conversationId}}`、`{{turn}}`、`{{toolName}}`、`{{toolInput}}`、`{{toolOutput}}`、`{{messageRole}}` 和 `{{messageText}}` 占位符。

## 交互

- `Enter` 发送，`Esc` 中断当前回复，子 Agent 前台运行时按 `b` 可手动转后台，`Ctrl+C` 退出
- `/agents` 查看可用角色和任务状态
- `/debug` 开启或关闭模型请求日志；开启后每次 Provider API 请求的完整输入、流式输出、最终消息和错误会按 JSONL 写入当前项目 `.licode/debug/`。日志显式包含 `toolCalls`（工具名和完整参数）、`toolResults`（工具名、返回内容和错误状态），并用调用 ID 组成 `toolExecutions` 关联调用与结果。也可启动前设置 `LICODING_DEBUG=1` 默认开启。
- `/help` `/clear` `/compact` `/session` `/memory` `/permission` `/status` `/review` `/do` `/plan`；加载 Skill 后也可用 `/<skill-name>` 快捷执行。
- `/plan` 下只允许只读探索，不执行 Bash 或修改操作。计划完成后按 `y` 批准执行本计划，按 `n` 取消；批准后只对该次执行放开修改权限，之后仍保持计划模式。
- 开发模式开启后，右下角显示 `dev · API N`；`N` 按当前对话累计，`/clear` 后归零。工具调用记录会附带参数，长参数最多显示 4,000 字符。
- DeepSeek 思考模式下，思考过程实时以暗色显示，回复完成后折叠成 `✻ 已思考 N 字`
- 回复按 **Markdown 渲染**：标题、加粗 / 斜体 / 删除线、行内代码、代码块（语法高亮）、列表、引用、链接、表格；中文折行遵守避头尾规则（“、。，）”等不出现在行首）。配置文件里设 `"markdown": false` 或环境变量 `LICODING_MARKDOWN=off` 可以关闭
- 每条回复下方有一行元信息：

  ```
  ✓ 完成 · 14:32:05 · 2.3s · in 120 (缓存 64) · out 30 (思考 12)
  ```

  | 显示 | 含义 |
  |---|---|
  | `✓ 完成` | 正常完成 |
  | `✓ 完成（被截断：达到 max_tokens）`（黄） | 输出达到长度上限，可以回复“继续” |
  | `✓ 完成（模型拒绝回答）`（黄） | 模型拒绝了这个请求 |
  | `■ 已中断` | 按了 Esc；这一轮不会发给模型 |
  | `✗ 出错：…`（红） | API 报错；这一轮不会发给模型 |

## 工具

模型可以调用以下工具完成编程任务（`/tools` 查看）：

| 工具 | 用途 | 分类 | 执行前确认 |
|---|---|---|---|
| ReadFile | 读文件（带行号，可分段） | file | 否 |
| WriteFile | 写入 / 新建文件（会覆盖） | file | **是**（⚠ 破坏性） |
| EditFile | 精确替换文件中的一段 | file | **是** |
| Bash | 在工作目录执行命令 | shell | **是**（⚠ 破坏性） |
| Glob | 按文件名模式查找文件 | search | 否 |
| Grep | 按正则搜索文件内容 | search | 否 |

- **确认**：需要确认的工具执行前，左下角显示 `? 允许执行 Bash？ y 允许 / n 拒绝`，上方显示完整参数。按 `y` 执行，按 `n` 拒绝（模型会收到拒绝结果并调整），按 `Esc` 拒绝并中断本轮
- **范围**：ReadFile、WriteFile、EditFile、Glob、Grep 和 Bash 默认在初始工作目录工作；访问外部目录时会先询问是否把该目录加入本轮工作目录，批准后本轮后续工具都可使用。`/clear` 后新增目录授权清除
- **进度**：左下角依次显示 `准备参数` → `执行中` → `生成中`；每次调用结束后，历史区留一行摘要，如 `⚙ ReadFile(src/cli.tsx) ✓ 52 行 · 0.1s`
- **并发**：同一次回复里相邻的可并发调用（如多个 ReadFile）会同时执行

### 权限系统

权限判断按硬黑名单、路径沙箱、权限档位、规则和用户确认执行。危险命令黑名单不可通过配置放行；内置文件工具会解析符号链接后确认目标仍在初始或本会话已授权的目录内。越界访问会先询问是否把目录加入当前对话，`/clear` 后授权清除。

权限档位可用 `/permissions mode <strict|default|allow> [session|user|project|local]` 设置，省略层级时只对本次对话生效。`strict` 每次询问，`default` 先看规则、未命中时只读操作自动放行而修改和命令需要询问，`allow` 跳过显式规则并自动放行，但黑名单和内置文件工具路径沙箱仍生效。

配置文件按优先级存放于用户级 `~/.licoding/permissions.yaml`、项目级 `.licoding/permissions.yaml`、本地级 `.licoding/permissions.local.yaml`；本地级高于项目级，项目级高于用户级。示例：

```yaml
mode: default
rules:
  - match: "Bash(git status *)"
    action: allow
  - match: "WriteFile(**/secrets.*)"
    action: deny
```

规则用 `工具名(模式)` 声明，支持 `*`、`**` 和 `?`。确认时按 `y` 仅允许本次，`s` 允许本会话，`p` 永久写入本地 YAML；按 `n` 拒绝后 Agent 会把拒绝结果交给模型继续调整。`/permissions` 查看规则，`/permissions revoke <编号>` 撤销，`/permissions clear` 清除会话、本地和项目级规则。

注意：Bash 命令目前不是由操作系统级沙箱运行。黑名单只拦截已知危险命令，不能保证任意脚本或其他命令不会读写工作目录外的文件；严格限制 shell 的文件访问需要后续接入 OS 沙箱。

### 新增工具

每个工具一个文件，用工厂 `defineTool` 创建，然后在 `src/tools/index.ts` 里注册一行：

```ts
// src/tools/builtin/listDir.ts
export const listDirTool = defineTool({
  name: "ListDir",
  description: "列出目录内容",                       // 给模型看的用途说明
  inputSchema: z.object({ path: z.string().describe("目录路径") }),
  readOnly: true,                                    // false 时执行前需要确认
  destructive: false,                                // true 时确认提示带红色警告
  concurrencySafe: true,                             // 也可以是 (input) => boolean
  category: "file",
  validateFn: (input) => null,                       // 可选：返回错误信息或 null
  executeFn: async (context, input) => ({ content: "...", summary: "3 项" }),
});

// src/tools/index.ts
registry.register(listDirTool);
```

工厂会统一处理参数校验、异常、超长结果截断，并把 `inputSchema` 转成 JSON Schema 发给 API。

## 会话 ID 与日志

界面右下角的 `conv_xxxxxxxx` 是当前会话的 ID（`/clear` 后会换新的）。每个会话的完整记录保存在：

```
~/.licoding/sessions/<会话ID>.jsonl
```

- **格式**：JSON Lines，每行一个事件：`session_start`（版本、模型、工作目录、终端尺寸、系统提示词）→ `record`（每条消息，包括出错和中断的轮次）→ `terminal_resize` / `error` → `session_end`
- **安全**：只保存在本机，目录权限 700、文件权限 600；不记录 API Key
- **保留**：启动时自动删除 30 天前的日志
- **对话不符合预期时**：把右下角的 ID 发给开发者，开发者直接读取对应的日志文件
- **界面显示类的问题**（比如内容重复、错位）：用 `LICODING_DEBUG_TTY=1 npm run dev` 复现一次，会额外生成 `<会话ID>.tty.log`，里面是终端的原始输出，可以用 `python3 scripts/check-terminal.py <文件> <列数> <行数> <要检查的文字>` 回放

## 本地 mock 测试（不消耗 API 额度）

```bash
node scripts/mock-deepseek.mjs &        # 可选 MOCK_MODE=slow|401
LICODING_CONFIG=/tmp/lc.json LICODING_PROVIDER=deepseek DEEPSEEK_API_KEY=x \
  LICODING_BASE_URL=http://127.0.0.1:8787 npm run dev
```

## 测试

```bash
npx tsx scripts/check-conversation.ts    # 消息中间层单元检查
npx tsx scripts/check-stream-buffer.ts   # 流式显示切分单元检查
npx tsx scripts/check-session-log.ts     # 会话日志单元检查
npx tsx scripts/check-tools.ts           # 工具、工厂、注册表单元检查
npx tsx scripts/check-agent-loop.ts      # Agent 工具循环、确认、并发、协议转换、总是允许
npx tsx scripts/check-permissions.ts     # 总是允许：规则键、匹配、持久化、并发写入
npx tsx scripts/check-permission-system.ts # 分层 YAML 权限、模式优先级、黑名单、符号链接沙箱
npx tsx scripts/check-mcp.ts             # MCP stdio/HTTP 握手、发现、调用、配置合并
npx tsx scripts/check-markdown.ts        # Markdown 渲染、避头尾折行、流式切块
npm run typecheck:scripts                # 测试脚本的类型检查
scripts/check-render.sh                  # 渲染回归：终端高度 4/6/10/24 × 多种输出，检查滚动历史里是否有重复
```

`check-render.sh` 需要 `expect`（macOS 自带）和装了 [pyte](https://github.com/selectel/pyte) 的 Python（`python3 -m pip install pyte`，或者用 `PYTHON=/path/to/python` 指定），运行前先 `npm run build`。**改动 `src/ui/` 下的流式渲染代码后，务必跑一遍。**

## 目录结构

```
src/
├── cli.tsx                # 入口：读配置 → 创建 Provider/Agent → 渲染 UI
├── config.ts              # 三层配置合并
├── config/file.ts         # 配置文件读取、校验、生成模板
├── providers/             # 模型适配层（唯一接触厂商 SDK 的地方）
│   ├── types.ts           #   中立消息/事件类型 + LLMProvider 接口
│   ├── anthropic.ts       #   Claude
│   ├── openai-compat.ts   #   OpenAI 兼容协议基类（SSE 流式主循环）
│   ├── openai.ts          #   标准 OpenAI 兼容
│   ├── deepseek.ts        #   DeepSeek（思考模式、reasoning_content、缓存统计）
│   └── index.ts           #   工厂函数
├── core/
│   ├── message.ts         # 消息中间层：角色(user/assistant/system/tool)、状态(streaming/complete/error)、记录类型
│   ├── conversation.ts    # 会话：会话 ID、完整记录、发给 API 的历史筛选、用量累计
│   ├── prompt.ts          # 静态 System Prompt 分段与模式特定指令
│   ├── promptPipeline.ts  # system / messages / tools 请求上下文管线
│   ├── sessionLog.ts      # 会话日志（JSON Lines）与旧日志清理
│   ├── permissions.ts     # 旧版兼容的总是允许规则存储
│   ├── permissionSystem.ts # 分层 YAML 权限、档位和硬黑名单
│   ├── agent.ts           # 驱动一轮对话，把 Provider 事件转换成中间层事件
│   └── prompt.ts          # 系统提示词
├── tools/                 # 工具系统（spec 005）
│   ├── defineTool.ts      #   工厂
│   ├── registry.ts        #   注册表
│   ├── index.ts           #   注册内置工具
│   └── builtin/           #   readFile / writeFile / editFile / bash / glob / grep
├── commands/index.ts      # 斜杠命令
└── ui/                    # Ink 组件；streamBuffer.ts 负责流式输出的“按行固定”与高度预算
    └── markdown/          #   Markdown 渲染：blocks（流式切块）、render、highlight、wrap（避头尾折行）
specs/                     # 每个功能的 spec / tasks / checklist
scripts/mock-deepseek.mjs  # 本地 SSE mock 服务
scripts/check-*.ts / check-render.sh / check-terminal.py  # 测试脚本（见“测试”一节）
```

## Roadmap

- [x] DeepSeek Provider + 配置文件（spec 001）
- [x] 消息中间层：角色、状态、时间戳、token 用量（spec 002）
- [x] 修复：流式输出在终端里大量重复（spec 003）
- [x] 会话 ID 显示（右下角）与会话日志（spec 004）
- [x] 工具系统与 Agent 循环：6 个核心工具、执行前确认、并发（spec 005）
- [x] 分层权限：黑名单、路径范围、YAML 规则、权限档位和逐次确认
- [x] Markdown 渲染与中文折行（spec 007）
- [ ] `LICODING.md` 项目指令、会话持久化 / 恢复、MCP
