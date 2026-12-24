# Tasks 004：会话 ID 显示与会话日志

- [x] **T1** `streamBuffer.ts`：`layoutBudget` 增加 `footer`；`maxFrameHeight` 把 footer 算进空闲帧；`check-stream-buffer.ts` 同步更新并通过
- [x] **T2** `src/core/sessionLog.ts`：`SessionLog`（创建目录和文件、权限、appendFileSync、写入失败只报告一次、省略 raw 字段）、`cleanupOldLogs(dir, days)`
- [x] **T3** `Conversation` 增加 `onRecord`；`Agent` 接入 `sessionLogFactory`，`clear()` 时写 session_end，再为新会话写 session_start（带 previousConversationId）
- [x] **T4** `cli.tsx`：创建 factory（目录 = 配置文件目录/sessions）；启动时清理旧日志；`LICODING_DEBUG_TTY=1` 时录制终端输出；`uncaughtException` / `unhandledRejection` 写入日志后再退出
- [x] **T5** UI：生成中的状态行改成左右两栏；空闲时在输入框下方显示 ID；终端尺寸变化时写 terminal_resize；日志写入失败时提示一次
- [x] **T6** `/exit` 前写 session_end
- [x] **T7** `scripts/check-session-log.ts`：覆盖 R5–R12、R14
- [x] **T8** `check-terminal.py` 支持检查 `conv_` 只出现 1 次；`check-render.sh` 加上这个标记
- [x] **T9** spec 002 R16 加注；README 增加日志说明和排查流程
- [x] **T10** 按 `checklist.md` 验收
