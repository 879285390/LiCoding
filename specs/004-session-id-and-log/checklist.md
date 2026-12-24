# Checklist 004：会话 ID 显示与会话日志

> 全部使用 mock，`LICODING_CONFIG` 指向临时目录，日志也会写在临时目录里，不碰真实的 `~/.licoding`。

## 静态检查与回归

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| C1 | `npm run typecheck`、`npm run build` | 0 错误 | — | ✅ |
| C2 | `check-stream-buffer.ts`（含 footer 后，2～60 行的帧高检查） | 全部通过 | R3 | ✅ |
| C3 | `check-conversation.ts` | 10/10（不传 factory，不写盘） | — | ✅ |
| C4 | `check-render.sh`（17 项，加上 `conv_` 标记） | 全部通过，并且每项的 `conv_` 都只出现 1 次 | R3 R4 | ✅ |

## 显示

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| D1 | 24 行终端，空闲时截取屏幕 | 输入框下方一行，`conv_xxxxxxxx` 靠右显示 | R1 | ✅ |
| D2 | 24 行终端，生成中截取屏幕 | 状态行左边是 `生成中 · Ns`，右边是 ID，只占 1 行 | R1 | ✅ |
| D3 | `/clear` 后截取屏幕 | 右下角是新 ID，和旧 ID 不同 | R2 | ✅ |
| D4 | 3 行高的终端 | 不显示 ID；帧高 ≤ 2 | R3 | ✅ |
| D5 | 40 列宽的终端，生成中 | 状态文字完整，ID 被省略或截断，状态行只占 1 行 | R1 R3 | ✅ |
| D6 | 屏幕上没有 `msg_` | 符合 | — | ✅ |

## 日志

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| L1 | 启动，对话 2 轮后 `/exit` | `sessions/<屏幕上的ID>.jsonl` 存在；依次是 session_start、4 条 record、session_end | R5 R6 | ✅ |
| L2 | 逐行 `JSON.parse` | 每一行都能解析，都有 `type` 和 `ts` | R6 | ✅ |
| L3 | session_start 的内容 | 包含 provider、model、cwd、终端 rows/columns/TERM/LANG、systemPrompt | 4.2 | ✅ |
| L4 | record 的内容 | assistant 记录包含 status、finishReason、usage、reasoning，**不含** raw | R6 4.2 | ✅ |
| L5 | `stat` 查看权限 | 目录 `drwx------`，文件 `-rw-------` | R10 | ✅ |
| L6 | 对话过程中强制杀掉进程（`kill -9`），再看日志 | 已完成的轮次都在日志里 | R7 | ✅ |
| L7 | 一轮 401、一轮中途 Esc | 两条 assistant 记录的 status 都是 error，kind 分别是 api 和 aborted，中断那条带部分正文 | R8 | ✅ |
| L8 | 在配置文件里填一个特征 Key（如 `sk-SECRET-CANARY-123`），跑完整流程后 `grep` 所有日志 | 一次都没有出现 | R9 | ✅ |
| L9 | `/clear` | 旧日志最后一行是 session_end（reason=clear）；新日志的 session_start 带 previousConversationId，并等于旧 ID | R2 R5 | ✅ |
| L10 | 把 sessions 目录设成只读（`chmod 500`）后启动并对话 | 界面提示“会话日志写入失败”且只提示一次；对话正常完成；程序不崩溃 | R11 | ✅ |
| L11 | 用 `touch -t` 造一个 31 天前的 `.jsonl` 和 `.tty.log`、一个 29 天前的 `.jsonl`，然后启动 | 31 天前的两个被删除，29 天前的保留 | R12 | ✅ |
| L12 | `LICODING_DEBUG_TTY=1` 运行一轮 | 生成 `<ID>.tty.log`，权限 600；用 check-terminal.py 回放，结果和终端里实际看到的一致 | R13 | ✅ |
| L13 | 不设 `LICODING_DEBUG_TTY` | 不生成 `.tty.log` | R13 | ✅ |
| L14 | 启动后什么都不问直接 `/exit` | 日志文件存在，只有 session_start 和 session_end | R14 | ✅ |
| L15 | 终端尺寸从 24 行改成 10 行 | 日志里有 terminal_resize `{rows: 10, ...}` | 4.2 | ✅ |

## 验收记录（2026-12-02）

- 结果：**25 / 25 全部通过**（最终版本上重新跑了完整回归：3 套单元检查各 10/10，check-render.sh 17/17，每项 `conv_` 都只出现 1 次）
- 关键实测值：
  - D1/D2：24×80 终端，空闲时 ID 行宽 80（贴右）；生成中为 `⠼ 生成中 · 1s（Esc 中断）…conv_5e660f9d`，只占 1 行
  - D3/L1/L9：`/clear` 前后 ID 不同，都和 sessions 下的文件名一致；新日志的 session_start 带 `previousConversationId`
  - L8：特征 Key `sk-SECRET-CANARY-123` 在 15 个日志 / 录制文件中出现 0 次
  - L10：日志目录只读时，提示出现 1 次，两轮对话都正常完成
- **验收中发现并修复的问题**：
  - **D4 不符合 spec**：3 行高的终端在生成中仍然在状态行右侧显示了 ID（只判断了宽度，没判断 `budget.footer`）。按 R3 修正代码，复测通过
- 测试方法上的调整（不是产品问题）：
  - **D5**：40 列恰好能放下状态和 ID（25+2+13=40），没覆盖到“放不下”的情况；补测 30 列：状态完整，ID 省略，仍然只占 1 行
  - **L12**：`.tty.log` 是程序写出的原始字节（换行是 `\n`），真实终端会按 ONLCR 把它转成 `\r\n`。check-terminal.py 改为在没有 `\r\n` 时自动补上。修正后，`.tty.log` 和 expect 录制还原出的最终屏幕完全一致
  - **L6**：脚本实际是在第 1 轮完成后 `kill -9`，验证的是“已写入的记录不丢、没有 session_end”，结论成立
  - 第一次截屏用 `sleep` 后打标记，expect 在 sleep 期间不读取输出，标记位置偏早；改为先 expect 到画面里最后出现的文字，再打标记
