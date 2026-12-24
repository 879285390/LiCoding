# Spec 005：工具系统与 Agent 循环

- 状态：**已实现并验收（第 2 版）**
- 变更记录：
  - v2：用户确定 Q1（非只读工具执行前需要确认）；工具名改为 ReadFile / WriteFile / EditFile / Bash / Glob / Grep；工具属性按用户给定的 9 项重新定义（name、description、inputSchema、readOnly、destructive、concurrencySafe、category、executeFn、validateFn）；新增的 concurrencySafe 属性改变了 Q7 的结论：连续的可并发调用一起执行
- 前置：spec 001（DeepSeek 的 reasoning_content 回传 TODO）、spec 002（tool 角色预留）、spec 003（动态区高度预算）、spec 004（会话日志）

## 1. 背景与目标

LiCoding 现在只能聊天，不能读写代码。这次实现编程助手的核心能力：

1. **6 个核心工具**：ReadFile（读文件）、WriteFile（写文件）、EditFile（编辑文件）、Bash（执行命令）、Glob（按名称查找文件）、Grep（按内容查找）
2. **工厂模式 + 注册方法**：每个工具用同一个工厂函数 `defineTool()` 创建，放在独立文件里；通过 `registry.register()` 注册。以后新增工具只需要“写一个文件 + 注册一行”
3. **请求时带上工具列表**：每次请求 API，都遍历注册表里的工具，把每个工具的名称、用途说明和参数说明转换成对应 API 的格式，放进请求
4. **Agent 循环**：模型返回 tool_use → 执行工具 → 把结果作为下一条消息传回 API → 继续请求，直到模型不再调用工具
5. **界面左下角显示工具调用进度**：当前在调用哪个工具，处在哪个阶段（包括等待你确认）
6. **执行前确认**：会修改东西的工具执行前需要你按 y 确认

## 2. 范围

### 做
- 工具框架：`Tool` 接口、`defineTool()` 工厂、`ToolRegistry` 注册表
- 6 个内置工具，每个一个文件
- 两种协议（Anthropic、OpenAI 兼容）的工具定义转换、tool_use 解析（包括流式），以及工具结果回传
- Agent 循环：多轮工具调用，单次回复里多个工具调用，上限保护
- **补上 spec 001 留下的 TODO**：DeepSeek 在请求带 tools 时，必须回传历史中的 `reasoning_content`，否则返回 400
- 界面：左下角显示工具阶段；历史区显示每次工具调用的一行摘要
- 会话日志记录完整的工具调用和结果（复用 spec 004 的 `record` 事件）
- 系统提示词增加工具使用说明

### 不做
- MCP、用户自定义工具的插件机制（工厂 + 注册表已经为它们留好了接口）
- “总是允许”之类的权限记忆：这次每次都要确认

## 3. 需求

### 3.1 工具框架

| # | 需求 |
|---|---|
| R1 | 每个工具由工厂 `defineTool({...})` 创建，每个工具一个文件，放在 `src/tools/builtin/`。工具的属性见 4.1 的表格（name、description、inputSchema、readOnly、destructive、concurrencySafe、category、executeFn、validateFn） |
| R2 | `ToolRegistry.register(tool)` 注册工具；名称重复时抛错；`list()` 按注册顺序返回（顺序固定，避免破坏 prompt caching） |
| R3 | 每次请求 API 前遍历 `registry.list()`，生成工具定义（名称、用途说明、参数的 JSON Schema），由 Provider 转成自家格式放进请求 |
| R4 | 工具参数用 zod 定义：同一个 schema 同时生成 TypeScript 类型、运行时校验和发给 API 的 JSON Schema |
| R5 | 工厂统一处理：参数校验失败、执行抛出异常、超时，都转换成**错误结果**返回给模型（`isError: true`），不会让程序崩溃 |
| R5a | 一次调用的处理顺序固定为：**① 格式校验**（inputSchema）→ **② 业务校验**（validateFn，例如路径是否在工作目录内、old_string 是否等于 new_string）→ **③ 确认**（非只读工具）→ **④ 执行**（executeFn）。①② 失败时直接返回错误，**不会请你确认一个本来就无效的调用** |
| R6 | 工厂统一截断过长的结果（超过 30,000 字符时截断，并在结果末尾注明“已截断，原长度 N”） |
| R7 | 模型调用了未注册的工具时，返回错误结果“未知工具 xxx，可用工具：…” |

### 3.2 六个工具

| 工具 | 参数 | 行为 |
|---|---|---|
| **ReadFile** | `file_path`，可选 `offset`、`limit` | 返回带行号的内容（`  12→内容`）；默认最多 2000 行；单行超过 2000 字符时截断；文件不存在、是目录或是二进制文件时返回错误 |
| **WriteFile** | `file_path`、`content` | 写入文件（覆盖），自动创建上级目录；返回写入的字节数和行数 |
| **EditFile** | `file_path`、`old_string`、`new_string`，可选 `replace_all` | 精确替换。`old_string` 必须恰好出现 1 次（`replace_all` 为 true 时可以多次），否则返回错误并说明出现了几次；新旧内容相同时报错 |
| **Bash** | `command`，可选 `timeout_ms`（默认 120 秒，最大 600 秒） | 在工作目录下用用户的 shell 执行；返回合并后的 stdout 和 stderr，以及退出码；超时或用户按 Esc 时结束整个进程组 |
| **Glob** | `pattern`，可选 `path` | 按 glob 模式查找文件，默认忽略 `node_modules`、`.git`、`dist`；按修改时间倒序，最多 200 条 |
| **Grep** | `pattern`（正则），可选 `path`、`glob`、`ignore_case`、`output_mode`（`files` / `content`） | 纯 JS 实现（本机没有 ripgrep）；跳过二进制文件和超过 1MB 的文件；`content` 模式返回 `文件:行号:内容`；最多 200 条 |

- 相对路径以工作目录（启动 LiCoding 的目录）为基准解析
- 所有工具都能用 Esc 中断（通过 AbortSignal）

各工具的属性取值：

| 工具 | category | readOnly | destructive | concurrencySafe | 需要确认 |
|---|---|---|---|---|---|
| ReadFile | `file` | ✅ | ❌ | `true` | 否 |
| WriteFile | `file` | ❌ | ✅（会覆盖已有文件） | `false` | **是** |
| EditFile | `file` | ❌ | ❌（只改指定片段） | `false` | **是** |
| Bash | `shell` | ❌ | ✅（命令可能做任何事） | **函数**：命令属于只读白名单（`ls`、`pwd`、`cat`、`head`、`tail`、`wc`、`git status/log/diff/show` 等）并且不含 `; & \| > < \` $(` 这些符号时返回 true | **是** |
| Glob | `search` | ✅ | ❌ | `true` | 否 |
| Grep | `search` | ✅ | ❌ | `true` | 否 |

### 3.3 Agent 循环

| # | 需求 |
|---|---|
| R8 | 模型回复里有工具调用时：依次执行 → 把全部结果作为下一条消息追加到历史 → 再次请求，直到模型不再调用工具（`finishReason` 不是 `tool_use`） |
| R9 | 一次回复里可能有多个工具调用：按原来的顺序分组，**连续的 concurrencySafe 调用合成一组并发执行**，其余调用单独一组、按顺序执行；组与组之间按顺序执行。结果按**原调用顺序**排列，**放在同一条消息里**回传（Anthropic 的协议要求）。例如 [ReadFile, ReadFile, EditFile, Grep] → [ReadFile ∥ ReadFile] → [EditFile] → [Grep] |
| R9a | **确认**：readOnly 为 false 的工具，执行前在左下角询问：`允许执行 Bash(npm test)？ y 允许 / n 拒绝`。destructive 为 true 时，这一行加红色的 `⚠ 破坏性操作` 标记。按 y 执行；按 n 不执行，返回错误结果“用户拒绝执行”，模型会收到并继续；按 Esc 拒绝并中断本轮 |
| R9b | 确认时必须让你看到**完整的**调用内容：状态行上方显示参数预览（Bash 显示完整命令，WriteFile 显示路径和前几行内容，EditFile 显示 old → new），预览高度遵守 spec 003 的预算；放不下时末尾注明“… 已省略 N 字，完整内容在会话日志里” |
| R9c | 多个调用都需要确认时，逐个确认，每次只问一个 |
| R10 | 每轮用户提问，最多进行 25 次“请求 → 工具”循环；超过后停止，状态为 error（`kind: tool_limit`） |
| R11 | 工具参数的 JSON 解析失败时（模型输出不完整），返回错误结果，让模型重试，不中断循环 |
| R12 | 回复因 `max_tokens` 被截断、且里面有工具调用时：**不执行**这些工具（参数可能不完整），每个调用都返回错误结果“参数被截断” |
| R13 | 用户按 Esc 时：正在执行的工具被中断；还没执行的工具不再执行；每个工具调用都补一条“已被用户中断”的错误结果（保证 tool_use 和 tool_result 一一对应，否则下一轮请求会报 400）；本轮状态为 error（aborted） |
| R14 | **发给 API 的历史**：已经完成的“工具调用 + 结果”都保留，即使这一轮后来被中断或出错（文件可能已经被改了，模型必须知道）；只丢弃最后没完成的那部分 |

### 3.4 协议转换

| # | 需求 |
|---|---|
| R15 | **工具结果的消息角色**：内部记录统一用 `tool` 角色（spec 002 预留）。发给 Anthropic 时，转换为 **`user` 消息**，里面放 `tool_result` 内容块；发给 OpenAI 兼容服务（DeepSeek）时，转换为 **`tool` 角色消息**（这是 OpenAI 协议的要求，见 Q3） |
| R16 | Anthropic：工具定义格式为 `{name, description, input_schema, eager_input_streaming: true}`；流式接收 `tool_use` 内容块；assistant 消息通过 `raw` 原样回放（包括 thinking 和 tool_use 块） |
| R17 | OpenAI 兼容：工具定义格式为 `{type:"function", function:{name, description, parameters}}`；按 `index` 拼接流式到达的 `tool_calls`；assistant 消息回传 `tool_calls` |
| R18 | **DeepSeek：请求带 tools 时，历史中每条 assistant 消息都回传 `reasoning_content`**（spec 001 的 TODO，DeepSeek 文档明确要求，否则返回 400） |
| R19 | `finishReason` 增加 `tool_use`（Anthropic 的 `tool_use`、OpenAI 的 `tool_calls`） |

### 3.5 界面

| # | 需求 |
|---|---|
| R20 | **左下角状态行**显示当前阶段（右侧仍然是会话 ID），只占 1 行（遵守 spec 003）：<br>`⠋ 生成中 · 3s` → `⠋ ReadFile · 准备参数` → `⠋ ReadFile(src/cli.tsx) · 执行中 1s` → `⠋ 生成中 · 5s` …<br>需要确认时：`? 允许执行 Bash(npm test)？ y 允许 / n 拒绝`<br>多个调用时显示进度：`⠋ [2/3] Grep("TODO") · 执行中`；并发的一组：`⠋ [1-2/4] ReadFile ×2 · 执行中` |
| R21 | 每个工具调用结束后，在历史区写一行摘要：`⚙ ReadFile(src/cli.tsx) ✓ 52 行 · 0.1s`、`⚙ Bash(npm test) ✗ 退出码 1 · 3.2s`、`⚙ Bash(rm -rf build) ⊘ 已拒绝`。完整结果不显示在界面上（在会话日志里） |
| R22 | 一轮里多次请求模型时，每次模型输出的正文都正常显示（例如“我先看一下文件” → 工具摘要 → 最终回答） |
| R23a | 新增命令 `/tools`：按 category 分组列出已注册的工具，以及每个工具的只读 / 破坏性 / 可并发属性（用来检查注册结果） |
| R23 | 元信息行（spec 002）的用量为整轮累计（多次请求加总），并显示工具调用次数：`✓ 完成 · 12:00:01 · 8.2s · 工具 3 次 · in … · out …` |

## 4. 设计

### 4.1 目录与工厂

```
src/tools/
├── types.ts          # Tool、ToolContext、ToolResult、ToolDefinition（中立格式）
├── defineTool.ts     # 工厂：defineTool(spec) → Tool
├── registry.ts       # ToolRegistry：register / get / list / definitions
├── index.ts          # createDefaultRegistry()：注册 6 个内置工具
├── util/             # 路径解析、结果截断、二进制检测、目录遍历（Glob 和 Grep 共用）
└── builtin/
    ├── readFile.ts   ├── writeFile.ts   ├── editFile.ts
    ├── bash.ts   ├── glob.ts    └── grep.ts
```

工具属性（按用户定义）：

| 属性 | 类型 | 说明 | 发给 API |
|---|---|---|---|
| `name` | `string` | 工具名，只允许 `^[A-Za-z][A-Za-z0-9_]*# Spec 005：工具系统与 Agent 循环

- 状态：**待确认（第 2 版）**
- 变更记录：
  - v2：用户确定 Q1（非只读工具执行前需要确认）；工具名改为 ReadFile / WriteFile / EditFile / Bash / Glob / Grep；工具属性按用户给定的 9 项重新定义（name、description、inputSchema、readOnly、destructive、concurrencySafe、category、executeFn、validateFn）；新增的 concurrencySafe 属性改变了 Q7 的结论：连续的可并发调用一起执行
- 前置：spec 001（DeepSeek 的 reasoning_content 回传 TODO）、spec 002（tool 角色预留）、spec 003（动态区高度预算）、spec 004（会话日志）

## 1. 背景与目标

LiCoding 现在只能聊天，不能读写代码。这次实现编程助手的核心能力：

1. **6 个核心工具**：ReadFile（读文件）、WriteFile（写文件）、EditFile（编辑文件）、Bash（执行命令）、Glob（按名称查找文件）、Grep（按内容查找）
2. **工厂模式 + 注册方法**：每个工具用同一个工厂函数 `defineTool()` 创建，放在独立文件里；通过 `registry.register()` 注册。以后新增工具只需要“写一个文件 + 注册一行”
3. **请求时带上工具列表**：每次请求 API，都遍历注册表里的工具，把每个工具的名称、用途说明和参数说明转换成对应 API 的格式，放进请求
4. **Agent 循环**：模型返回 tool_use → 执行工具 → 把结果作为下一条消息传回 API → 继续请求，直到模型不再调用工具
5. **界面左下角显示工具调用进度**：当前在调用哪个工具，处在哪个阶段（包括等待你确认）
6. **执行前确认**：会修改东西的工具执行前需要你按 y 确认

## 2. 范围

### 做
- 工具框架：`Tool` 接口、`defineTool()` 工厂、`ToolRegistry` 注册表
- 6 个内置工具，每个一个文件
- 两种协议（Anthropic、OpenAI 兼容）的工具定义转换、tool_use 解析（包括流式），以及工具结果回传
- Agent 循环：多轮工具调用，单次回复里多个工具调用，上限保护
- **补上 spec 001 留下的 TODO**：DeepSeek 在请求带 tools 时，必须回传历史中的 `reasoning_content`，否则返回 400
- 界面：左下角显示工具阶段；历史区显示每次工具调用的一行摘要
- 会话日志记录完整的工具调用和结果（复用 spec 004 的 `record` 事件）
- 系统提示词增加工具使用说明

### 不做
- MCP、用户自定义工具的插件机制（工厂 + 注册表已经为它们留好了接口）
- “总是允许”之类的权限记忆：这次每次都要确认

## 3. 需求

### 3.1 工具框架

| # | 需求 |
|---|---|
| R1 | 每个工具由工厂 `defineTool({...})` 创建，每个工具一个文件，放在 `src/tools/builtin/`。工具的属性见 4.1 的表格（name、description、inputSchema、readOnly、destructive、concurrencySafe、category、executeFn、validateFn） |
| R2 | `ToolRegistry.register(tool)` 注册工具；名称重复时抛错；`list()` 按注册顺序返回（顺序固定，避免破坏 prompt caching） |
| R3 | 每次请求 API 前遍历 `registry.list()`，生成工具定义（名称、用途说明、参数的 JSON Schema），由 Provider 转成自家格式放进请求 |
| R4 | 工具参数用 zod 定义：同一个 schema 同时生成 TypeScript 类型、运行时校验和发给 API 的 JSON Schema |
| R5 | 工厂统一处理：参数校验失败、执行抛出异常、超时，都转换成**错误结果**返回给模型（`isError: true`），不会让程序崩溃 |
| R5a | 一次调用的处理顺序固定为：**① 格式校验**（inputSchema）→ **② 业务校验**（validateFn，例如路径是否在工作目录内、old_string 是否等于 new_string）→ **③ 确认**（非只读工具）→ **④ 执行**（executeFn）。①② 失败时直接返回错误，**不会请你确认一个本来就无效的调用** |
| R6 | 工厂统一截断过长的结果（超过 30,000 字符时截断，并在结果末尾注明“已截断，原长度 N”） |
| R7 | 模型调用了未注册的工具时，返回错误结果“未知工具 xxx，可用工具：…” |

### 3.2 六个工具

| 工具 | 参数 | 行为 |
|---|---|---|
| **ReadFile** | `file_path`，可选 `offset`、`limit` | 返回带行号的内容（`  12→内容`）；默认最多 2000 行；单行超过 2000 字符时截断；文件不存在、是目录或是二进制文件时返回错误 |
| **WriteFile** | `file_path`、`content` | 写入文件（覆盖），自动创建上级目录；返回写入的字节数和行数 |
| **EditFile** | `file_path`、`old_string`、`new_string`，可选 `replace_all` | 精确替换。`old_string` 必须恰好出现 1 次（`replace_all` 为 true 时可以多次），否则返回错误并说明出现了几次；新旧内容相同时报错 |
| **Bash** | `command`，可选 `timeout_ms`（默认 120 秒，最大 600 秒） | 在工作目录下用用户的 shell 执行；返回合并后的 stdout 和 stderr，以及退出码；超时或用户按 Esc 时结束整个进程组 |
| **Glob** | `pattern`，可选 `path` | 按 glob 模式查找文件，默认忽略 `node_modules`、`.git`、`dist`；按修改时间倒序，最多 200 条 |
| **Grep** | `pattern`（正则），可选 `path`、`glob`、`ignore_case`、`output_mode`（`files` / `content`） | 纯 JS 实现（本机没有 ripgrep）；跳过二进制文件和超过 1MB 的文件；`content` 模式返回 `文件:行号:内容`；最多 200 条 |

- 相对路径以工作目录（启动 LiCoding 的目录）为基准解析
- 所有工具都能用 Esc 中断（通过 AbortSignal）

各工具的属性取值：

| 工具 | category | readOnly | destructive | concurrencySafe | 需要确认 |
|---|---|---|---|---|---|
| ReadFile | `file` | ✅ | ❌ | `true` | 否 |
| WriteFile | `file` | ❌ | ✅（会覆盖已有文件） | `false` | **是** |
| EditFile | `file` | ❌ | ❌（只改指定片段） | `false` | **是** |
| Bash | `shell` | ❌ | ✅（命令可能做任何事） | **函数**：命令属于只读白名单（`ls`、`pwd`、`cat`、`head`、`tail`、`wc`、`git status/log/diff/show` 等）并且不含 `; & \| > < \` $(` 这些符号时返回 true | **是** |
| Glob | `search` | ✅ | ❌ | `true` | 否 |
| Grep | `search` | ✅ | ❌ | `true` | 否 |

### 3.3 Agent 循环

| # | 需求 |
|---|---|
| R8 | 模型回复里有工具调用时：依次执行 → 把全部结果作为下一条消息追加到历史 → 再次请求，直到模型不再调用工具（`finishReason` 不是 `tool_use`） |
| R9 | 一次回复里可能有多个工具调用：按原来的顺序分组，**连续的 concurrencySafe 调用合成一组并发执行**，其余调用单独一组、按顺序执行；组与组之间按顺序执行。结果按**原调用顺序**排列，**放在同一条消息里**回传（Anthropic 的协议要求）。例如 [ReadFile, ReadFile, EditFile, Grep] → [ReadFile ∥ ReadFile] → [EditFile] → [Grep] |
| R9a | **确认**：readOnly 为 false 的工具，执行前在左下角询问：`允许执行 Bash(npm test)？ y 允许 / n 拒绝`。destructive 为 true 时，这一行加红色的 `⚠ 破坏性操作` 标记。按 y 执行；按 n 不执行，返回错误结果“用户拒绝执行”，模型会收到并继续；按 Esc 拒绝并中断本轮 |
| R9b | 确认时必须让你看到**完整的**调用内容：状态行上方显示参数预览（Bash 显示完整命令，WriteFile 显示路径和前几行内容，EditFile 显示 old → new），预览高度遵守 spec 003 的预算；放不下时末尾注明“… 已省略 N 字，完整内容在会话日志里” |
| R9c | 多个调用都需要确认时，逐个确认，每次只问一个 |
| R10 | 每轮用户提问，最多进行 25 次“请求 → 工具”循环；超过后停止，状态为 error（`kind: tool_limit`） |
| R11 | 工具参数的 JSON 解析失败时（模型输出不完整），返回错误结果，让模型重试，不中断循环 |
| R12 | 回复因 `max_tokens` 被截断、且里面有工具调用时：**不执行**这些工具（参数可能不完整），每个调用都返回错误结果“参数被截断” |
| R13 | 用户按 Esc 时：正在执行的工具被中断；还没执行的工具不再执行；每个工具调用都补一条“已被用户中断”的错误结果（保证 tool_use 和 tool_result 一一对应，否则下一轮请求会报 400）；本轮状态为 error（aborted） |
| R14 | **发给 API 的历史**：已经完成的“工具调用 + 结果”都保留，即使这一轮后来被中断或出错（文件可能已经被改了，模型必须知道）；只丢弃最后没完成的那部分 |

### 3.4 协议转换

| # | 需求 |
|---|---|
| R15 | **工具结果的消息角色**：内部记录统一用 `tool` 角色（spec 002 预留）。发给 Anthropic 时，转换为 **`user` 消息**，里面放 `tool_result` 内容块；发给 OpenAI 兼容服务（DeepSeek）时，转换为 **`tool` 角色消息**（这是 OpenAI 协议的要求，见 Q3） |
| R16 | Anthropic：工具定义格式为 `{name, description, input_schema, eager_input_streaming: true}`；流式接收 `tool_use` 内容块；assistant 消息通过 `raw` 原样回放（包括 thinking 和 tool_use 块） |
| R17 | OpenAI 兼容：工具定义格式为 `{type:"function", function:{name, description, parameters}}`；按 `index` 拼接流式到达的 `tool_calls`；assistant 消息回传 `tool_calls` |
| R18 | **DeepSeek：请求带 tools 时，历史中每条 assistant 消息都回传 `reasoning_content`**（spec 001 的 TODO，DeepSeek 文档明确要求，否则返回 400） |
| R19 | `finishReason` 增加 `tool_use`（Anthropic 的 `tool_use`、OpenAI 的 `tool_calls`） |

### 3.5 界面

| # | 需求 |
|---|---|
| R20 | **左下角状态行**显示当前阶段（右侧仍然是会话 ID），只占 1 行（遵守 spec 003）：<br>`⠋ 生成中 · 3s` → `⠋ ReadFile · 准备参数` → `⠋ ReadFile(src/cli.tsx) · 执行中 1s` → `⠋ 生成中 · 5s` …<br>需要确认时：`? 允许执行 Bash(npm test)？ y 允许 / n 拒绝`<br>多个调用时显示进度：`⠋ [2/3] Grep("TODO") · 执行中`；并发的一组：`⠋ [1-2/4] ReadFile ×2 · 执行中` |
| R21 | 每个工具调用结束后，在历史区写一行摘要：`⚙ ReadFile(src/cli.tsx) ✓ 52 行 · 0.1s`、`⚙ Bash(npm test) ✗ 退出码 1 · 3.2s`、`⚙ Bash(rm -rf build) ⊘ 已拒绝`。完整结果不显示在界面上（在会话日志里） |
| R22 | 一轮里多次请求模型时，每次模型输出的正文都正常显示（例如“我先看一下文件” → 工具摘要 → 最终回答） |
| R23a | 新增命令 `/tools`：按 category 分组列出已注册的工具，以及每个工具的只读 / 破坏性 / 可并发属性（用来检查注册结果） |
| R23 | 元信息行（spec 002）的用量为整轮累计（多次请求加总），并显示工具调用次数：`✓ 完成 · 12:00:01 · 8.2s · 工具 3 次 · in … · out …` |

## 4. 设计

### 4.1 目录与工厂

```
src/tools/
├── types.ts          # Tool、ToolContext、ToolResult、ToolDefinition（中立格式）
├── defineTool.ts     # 工厂：defineTool(spec) → Tool
├── registry.ts       # ToolRegistry：register / get / list / definitions
├── index.ts          # createDefaultRegistry()：注册 6 个内置工具
├── util/             # 路径解析、结果截断、二进制检测、目录遍历（Glob 和 Grep 共用）
└── builtin/
    ├── read.ts   ├── write.ts   ├── edit.ts
    ├── bash.ts   ├── glob.ts    └── grep.ts
```

 | ✅ |
| `description` | `string` | 给模型看的用途说明 | ✅ |
| `inputSchema` | zod object schema | 输入格式；每个字段用 `.describe()` 写说明；转换成 JSON Schema 发给 API | ✅ |
| `readOnly` | `boolean` | 是否只读；false 时执行前需要确认 | — |
| `destructive` | `boolean` | 是否可能造成不可恢复的破坏；true 时确认提示带红色警告 | — |
| `concurrencySafe` | `boolean \| (input) => boolean` | 能否和其他调用并发执行；函数形式根据具体输入判断 | — |
| `category` | `string` | 分类（`file` / `search` / `shell`），用于 `/tools` 分组 | — |
| `executeFn` | `(context, input) => Promise<ToolResult>` | 执行；context 包含工作目录、AbortSignal 等 | — |
| `validateFn` | `(input) => string \| null` | 可选的业务校验；返回错误信息或 null | — |

```ts
interface ToolResult {
  content: string;     // 回传给模型的内容
  isError?: boolean;
  summary?: string;    // 界面摘要（如 "52 行"、"退出码 1"）
}

// 新增工具 = 写一个文件 + 注册一行
export const readFileTool = defineTool({
  name: "ReadFile",
  description: "读取文件内容，返回带行号的文本……",
  inputSchema: z.object({ file_path: z.string().describe("文件路径，相对路径以工作目录为基准"), ... }),
  readOnly: true, destructive: false, concurrencySafe: true, category: "file",
  validateFn: (input) => null,
  executeFn: async (context, input) => ({ content: "...", summary: "52 行" }),
});
registry.register(readFileTool);
```

工厂负责的公共逻辑：格式校验 → validateFn → 执行 → 计时 → 截断 → 把异常转成错误结果（R5、R5a、R6）。确认这一步由 Agent 负责（需要和界面交互），位置在 validateFn 之后、executeFn 之前。

界面上显示的参数摘要（如 `ReadFile(src/cli.tsx)`）不需要额外的属性：工厂自动取 inputSchema 里**第一个必填的字符串字段**，截断到 40 个字符。

### 4.2 中立类型的变化

```ts
// providers/types.ts
interface ToolDefinition { name: string; description: string; inputSchema: JSONSchema }
interface ToolCall { id: string; name: string; input: unknown; inputError?: string }  // inputError：JSON 解析失败
interface AssistantMessage { role: "assistant"; content: string; toolCalls?: ToolCall[]; raw? }
interface ToolResultMessage { role: "tool"; toolCallId: string; name: string; content: string; isError: boolean }
type ChatMessage = UserMessage | AssistantMessage | ToolResultMessage;
interface StreamRequest { system; messages; tools: ToolDefinition[]; signal? }

// 新增流式事件：模型开始输出某个工具调用（此时已知道工具名，参数还在生成）
| { type: "tool_call_start"; id: string; name: string }
```

`core/message.ts`：AssistantRecord 增加 `toolCalls?`；ToolRecord 已在 spec 002 预留（toolCallId、toolName、content、status），这次增加 `isError`、`summary`（界面摘要）、`input`。

### 4.3 中间层事件（Agent → UI）

```ts
| { type: "tool_call_start"; id; name }                         // 准备参数
| { type: "tool_confirm"; id; name; summary; preview; destructive }  // 等待确认（Agent 通过 confirm 回调等待 UI 的回答）
| { type: "tool_exec_start"; ids; names; summary; range; total }  // 执行中（并发组可能有多个）
| { type: "tool_exec_end"; record: ToolRecord }                 // 完成 / 失败
| { type: "request_start" }                                     // 工具执行完，再次请求模型（回到“生成中”）
```

`message_end` 的约定不变：每轮用户提问**有且只有一个**，在整个循环结束后发出。

### 4.4 发给 API 的历史（`Conversation.apiHistory` 修订）

把“一轮”定义为：从一条 user 记录开始，到下一条 user 记录之前的所有记录。

| 这一轮的结局 | 发给 API 的内容 |
|---|---|
| 最后一条 assistant 记录是 complete | 整轮都发 |
| error（中断、出错、超过上限） | 发送 user 和所有**已成对完成**的“assistant(tool_use) + tool 结果”；丢弃最后那条没完成的 assistant 记录 |

R13 规定被中断的工具也会补一条结果，所以 tool_use 和 tool_result 总是成对出现，历史结构始终合法。

### 4.5 界面

- 状态行（PromptInput 的 busyLabel）由 App 根据当前阶段生成；右侧的会话 ID 逻辑不变
- 工具摘要行是新的历史区条目 `{ kind: "tool"; record }`，样式：`⚙ 名称(参数摘要) ✓/✗ 结果摘要 · 耗时`；成功是暗色，失败是红色
- 遵守 spec 003：工具执行期间，动态区只有状态行（1 行）

## 5. 测试计划

- `scripts/check-tools.ts`：6 个工具各自的单元检查（在临时目录里运行）、工厂（参数校验、异常、截断）、注册表（重名、顺序、定义生成）
- `scripts/check-agent-loop.ts`：用假 Provider 测试循环（多轮、单次多个调用、未知工具、JSON 解析失败、max_tokens 截断、Esc 中断、25 次上限、历史结构）
- mock 服务增加 `MOCK_MODE=tools`：第 1 次请求返回 `tool_calls: ReadFile(README.md)`，收到 tool 消息后返回最终回答。用来核对请求体（tools 数组、assistant 的 tool_calls、`reasoning_content`、tool 消息）
- Anthropic 的消息转换写成纯函数，做单元检查（目前没有 Anthropic 的 Key）
- 回归：`check-render.sh`（增加一个工具调用的场景）、spec 002/003/004 的单元检查
- 真实 DeepSeek 验收（你已经填好了 Key，大约几分钱）：让模型“读 README.md 并总结”，确认完整的循环能走通

## 6. 待决问题

| # | 问题 | 建议 |
|---|---|---|
| Q1 | 执行前是否需要确认？ | ✅ 用户确定：需要。readOnly 为 false 的工具（WriteFile、EditFile、Bash）执行前确认；destructive 为 true 时额外显示红色警告（R9a–R9c） |
| Q2 | WriteFile 和 EditFile 只允许修改**工作目录以内**的文件吗？ | ✅ 按建议采纳：建议只允许工作目录以内（在 validateFn 里检查，不合法就不会请你确认）；ReadFile 不限制 |
| Q3 | 你说“工具结果作为 user 传给 API”。Anthropic 确实是这样（结果放在 user 消息里）；但 **DeepSeek 这类 OpenAI 协议要求结果必须是 `tool` 角色**，如果用 user 角色，模型就对不上是哪个调用的结果，带 tools 的请求还可能直接被拒绝。可以按协议区分吗？ | ✅ 按建议采纳：按 R15：内部统一记为 tool，发送时 Anthropic 转成 user，OpenAI 兼容服务转成 tool |
| Q4 | 每轮最多 25 次循环，够吗？ | ✅ 按建议采纳：25 次。复杂任务可能需要更多，以后可以改成配置项 |
| Q5 | 引入 `zod`（参数定义和校验）和 `fast-glob`（Glob 和 Grep 遍历文件）两个依赖，可以吗？ | ✅ 按建议采纳：可以。zod 一份定义同时管类型、校验和 JSON Schema；fast-glob 比 Node 22 里还在实验阶段的 `fs.glob` 稳定 |
| Q6 | 工具名 | ✅ 用户确定：ReadFile、WriteFile、EditFile、Bash、Glob、Grep |
| Q7 | 多个工具调用是否并发执行？ | ✅ 由用户新增的 concurrencySafe 属性决定：连续的可并发调用一起执行，其余按顺序执行（R9） |
| Q8 | Bash 的 concurrencySafe 用“只读命令白名单”判断，可以吗？注意：Bash 的 readOnly 仍然是 false，**所以即使在白名单里，也需要你确认**，白名单只影响能否并发 | ✅ 按建议采纳：可以。也可以进一步做成“白名单里的命令不需要确认”，但这等于让模型自行判断什么是安全的，建议这次不做 |
| Q9 | 新增 `/tools` 命令，列出已注册的工具和属性，可以吗？ | ✅ 按建议采纳：可以，改动很小，也方便验证注册结果 |
