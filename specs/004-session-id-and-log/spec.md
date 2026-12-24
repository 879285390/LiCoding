# Spec 004：会话 ID 显示与会话日志

- 状态：**已实现并验收**
- 前置：spec 002（会话 ID）、spec 003（动态区高度预算）
- 修改既有决定：spec 002 R16 “界面任何位置都不出现 `conv_`/`msg_`” 改为 “只在右下角显示会话 ID（`conv_`），消息 ID（`msg_`）仍不显示”

## 1. 背景与目标

用户的目标：**对话不符合预期时，把会话 ID 发给 Claude，Claude 就能据此排查**。

现状无法做到：
1. 用户看不到 ID（spec 002 v3 的决定）
2. 对话记录只存在内存里，程序退出后就没了，凭 ID 查不到任何东西
3. 记录里没有环境信息。spec 003 那次排查中，关键线索是终端高度，但完全拿不到，只能请用户手动用 `script` 录制

**目标**：
- **显示**：会话 ID 显示在界面右下角，用户随时可以复制
- **日志**：每个会话写一个日志文件，文件名就是会话 ID，内容包括完整的对话记录、元信息和运行环境，拿到 ID 就能直接读取

## 2. 范围

### 做
- 右下角显示会话 ID（暗色、右对齐），`/clear` 后更新为新 ID
- 会话日志 `~/.licoding/sessions/<会话ID>.jsonl`：会话开始信息、每一条消息记录（包括出错和中断的轮次）、终端尺寸变化、未捕获的异常
- 日志权限：目录 700、文件 600
- 自动清理：启动时删除 30 天前的日志
- 可选的终端原始输出录制（`LICODING_DEBUG_TTY=1`），用来排查渲染类问题（spec 003 那类）
- README 写明日志位置和排查流程

### 不做
- 用 ID 恢复会话（`/resume`）：日志格式会保证以后可以支持，但这次不实现
- 上传日志、远程收集：日志只保存在本机
- 显示消息 ID

## 3. 需求

| # | 需求 |
|---|---|
| R1 | 会话 ID 显示在界面**最后一行的右侧**，暗色。生成中：和状态行在同一行（左边是 `生成中 · 3s`，右边是 ID）；空闲时：在输入框下方单独一行，右对齐 |
| R2 | `/clear` 之后，右下角马上显示新的会话 ID |
| R3 | 显示 ID 不能破坏 spec 003 的约束：任何一帧的高度 ≤ 终端行数 − 1；终端高度 < 4 行时不显示 ID |
| R4 | ID 只出现在动态区，不写进历史区。滚动历史里不应该积累 ID 的副本（结束时整个屏幕加滚动历史里只有 1 个 `conv_`） |
| R5 | 每个会话一个日志文件：`<配置文件所在目录>/sessions/<会话ID>.jsonl`（默认是 `~/.licoding/sessions/`）。屏幕上显示的 ID 和文件名必须一致 |
| R6 | 日志是 JSON Lines 格式，每行一个事件。事件类型见 4.2 |
| R7 | 每条消息记录（user、assistant）在写进会话后**立即**追加到日志，程序崩溃也不会丢失已经写入的内容 |
| R8 | 出错和中断的轮次同样记入日志（状态、错误类型、错误信息、已生成的部分正文） |
| R9 | **日志里绝不能出现 API Key**：不记录配置文件内容、请求头和 Key |
| R10 | 日志目录权限 700、文件权限 600 |
| R11 | 日志写入失败（比如磁盘满、目录没有权限）不能让程序崩溃：只在界面上提示一次“会话日志写入失败：…”，之后照常对话 |
| R12 | 启动时自动删除 30 天前的 `.jsonl` 和 `.tty.log` 文件 |
| R13 | 设置 `LICODING_DEBUG_TTY=1` 时，额外把写到终端的原始输出录制到 `<会话ID>.tty.log`（权限 600）；默认不录制 |
| R14 | 空会话（启动后什么都没问就退出）也会生成日志文件，只有 session_start 事件。这样 ID 显示出来后，文件一定存在 |

## 4. 设计

### 4.1 界面（右下角）

24 行的终端，空闲时：
```
╭──────────────────────────────────────────────────────────────────────────────╮
│ > 输入问题，/help 查看命令                                                   │
╰──────────────────────────────────────────────────────────────────────────────╯
                                                                  conv_8d21e0aa
```
生成中（只占 1 行，不增加高度）：
```
⠋ 生成中 · 3s（Esc 中断）                                         conv_8d21e0aa
```

- `layoutBudget` 增加字段 `footer: boolean`：`rows ≥ 4` 时为 true；空闲帧的高度加 1。单元检查 `maxFrameHeight` 同步修改，仍然要求 2～60 行全部 ≤ rows − 1
- 生成中的状态行改成左右两栏（Ink `justifyContent="space-between"`），左边截断、右边固定宽度，保证只占 1 行。终端太窄、放不下两栏时，优先保留状态文字，ID 不显示

### 4.2 日志格式（JSON Lines）

每行都有 `type` 和 `ts`（ISO 时间）字段：

| type | 何时写入 | 内容 |
|---|---|---|
| `session_start` | 会话创建时（启动、`/clear`） | `conversationId`、`licodingVersion`、`provider`、`model`、`cwd`、`node` 版本、`platform`、终端信息 `{rows, columns, TERM, TERM_PROGRAM, LANG}`、`systemPrompt` 全文、`previousConversationId`（`/clear` 时记录上一个会话的 ID） |
| `record` | 每条消息记录写入会话时 | 完整的 `MessageRecord`（包括 meta、思考内容、厂商消息 ID、用量） |
| `terminal_resize` | 终端尺寸变化时 | `{rows, columns}` |
| `error` | 未捕获的异常 | `message`、`stack` |
| `session_end` | `/clear` 或 `/exit` 时 | `reason`（`clear` / `exit`）、累计用量 |

示例：
```jsonl
{"type":"session_start","ts":"2026-12-02T14:32:01.120Z","conversationId":"conv_8d21e0aa","provider":"deepseek","model":"deepseek-flash","terminal":{"rows":6,"columns":80,"TERM":"xterm-256color","TERM_PROGRAM":"Apple_Terminal","LANG":"zh_CN.UTF-8"},...}
{"type":"record","ts":"...","record":{"role":"user","content":"最长回文子字符串的暴力解法怎么写","meta":{...}}}
{"type":"record","ts":"...","record":{"role":"assistant","content":"## 思路\n\n...","reasoning":"...","meta":{"status":"complete","finishReason":"stop","usage":{...},...}}}
```

**注意**：AssistantRecord 里的 `raw` 字段是 Provider 的原生数据（DeepSeek 下就是思考内容和正文的重复），记入日志时**省略**，避免日志体积翻倍。思考内容已经在 `reasoning` 字段里了。

### 4.3 模块

- `src/core/sessionLog.ts`（新文件）：`SessionLog` 类，负责创建文件、追加写入事件（`appendFileSync`，保证崩溃不丢）、捕获写入错误（只报告一次），以及清理 30 天前的旧日志
- `Conversation` 增加可选的 `onRecord(record)` 回调，`addUser` 和 `add` 时触发。Agent 创建 Conversation 时把回调接到 SessionLog 上
- `Agent` 构造时接收一个可选的 `sessionLogFactory`：单元检查不传，不写盘；cli 里传入真正的实现
- 日志目录取 `path.dirname(configPath) + "/sessions"`：测试用 `LICODING_CONFIG` 指向临时目录时，日志自动落在临时目录里，不会污染真实的 `~/.licoding`
- 终端录制（R13）：包装 `process.stdout.write`，同时把内容追加到 `.tty.log`

### 4.4 排查流程（写进 README）

1. 发现对话不对劲时，记下右下角的 ID（如 `conv_8d21e0aa`）
2. 把 ID 发给 Claude
3. Claude 读取 `~/.licoding/sessions/conv_8d21e0aa.jsonl`，查看每一轮的完整内容、状态、耗时和终端环境。如果是界面显示问题，请用户用 `LICODING_DEBUG_TTY=1 npm run dev` 复现一次，再读取 `.tty.log` 回放

### 4.5 涉及文件

| 文件 | 改动 |
|---|---|
| `src/core/sessionLog.ts` | **新增** |
| `src/core/conversation.ts` | 增加 `onRecord` 回调 |
| `src/core/agent.ts` | 接入 SessionLog；`clear()` 时写 session_end，并为新会话创建新日志 |
| `src/cli.tsx` | 创建 sessionLogFactory；启动时清理旧日志；处理 `LICODING_DEBUG_TTY`；捕获未处理的异常并写入日志 |
| `src/ui/App.tsx`、`PromptInput.tsx` | 右下角 ID；终端尺寸变化时写日志 |
| `src/ui/streamBuffer.ts` | `layoutBudget` 增加 `footer` |
| `src/commands/index.ts` | `/exit` 前写 session_end |
| `scripts/check-session-log.ts` | **新增**：日志的单元检查 |
| `scripts/check-render.sh` / `check-terminal.py` | 增加“ID 只出现 1 次”的检查 |
| `specs/002-.../spec.md` | R16 加注：已由 spec 004 修改 |
| `README.md` | 日志位置、格式、排查流程 |

## 5. 待决问题

| # | 问题 | 建议 |
|---|---|---|
| Q1 | 右下角的具体样式：生成中和状态行放在同一行，空闲时在输入框下方单独一行（见 4.1），可以吗？ | ✅ 按建议采纳：按 4.1 的样式。生成中不增加高度，空闲时只多 1 行 |
| Q2 | 日志会保存**完整的对话内容**（包括你的提问和模型的思考过程），只存在本机，权限 600。可以接受吗？ | ✅ 用户确认可以接受。按 R5–R10 实现，不加关闭开关 |
| Q3 | 保留多久？ | ✅ 按建议采纳：30 天，启动时自动清理 |
| Q4 | 终端原始输出录制默认关闭，需要时用 `LICODING_DEBUG_TTY=1` 打开，可以吗？ | ✅ 按建议采纳：默认关闭：录制文件比较大（每帧都会记下来），而且一般的问题用 jsonl 日志就够了 |
