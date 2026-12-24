# Checklist 002：消息中间层

> 每一项都要实际执行，不能只靠读代码判断。没通过的项写明原因。
> 全部使用 mock（`LICODING_CONFIG` 指向临时目录），不产生费用。
> “单元检查”指运行 `scripts/check-conversation.ts`。

## 静态检查

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| C1 | `npm run typecheck` | 0 错误 | — | ✅ |
| C2 | `npm run build` | 成功 | — | ✅ |
| C3 | 在 `src/ui/` 里搜索对 `providers/` 的导入 | 只有 `import type` | 4.6 | ✅ |
| C4 | 穷尽检查是否生效：临时在 `ROLES` 里加一个 `"debug"` 角色后跑 typecheck | `MessageView` 和 `Conversation` 两处都报编译错误；改回后 0 错误 | 4.3 | ✅ |

## 角色

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| R-1 | 单元检查：新建 Conversation | 第一条记录的 `role` 是 `system`，内容是系统提示词，`status` 是 complete | R4 R12 | ✅ |
| R-2 | 正常 mock 对话 1 轮，查看请求体 | 和 spec 001 的请求一样：system 作为第一条消息，后面是 user；没有多出或重复的 system | R12 | ✅ |
| R-3 | 单元检查：往 Conversation 里放一条 ToolRecord，再调用 `apiHistory()` | 抛出包含“spec 003”字样的错误 | R13 | ✅ |
| R-4 | 执行 `/clear`、`/help` 后，查看 `conversation.records()` | 里面没有这些提示文本 | R18 | ✅ |

## 状态

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| S1 | 正常 mock | 记录为 `status=complete`、`finishReason=stop`；界面显示 `✓ 完成` | R5 R6 | ✅ |
| S2 | `MOCK_MODE=length` | 记录为 `complete` + `length`；界面显示黄色的 `✓ 完成（被截断：达到 max_tokens）` | R6 | ✅ |
| S3 | `MOCK_MODE=filter` | 记录为 `complete` + `refusal`；界面显示黄色的 `✓ 完成（模型拒绝回答）` | R6 | ✅ |
| S4 | 慢速 mock 中途按 Esc | 记录为 `error` + `aborted`；界面显示 `■ 已中断` 和耗时，已生成的部分正文保留 | R5 R6 | ✅ |
| S5 | `MOCK_MODE=401` | 记录为 `error` + `api`；界面显示红色的 `✗ 出错：401 …`，没有单独的错误行 | R6 | ✅ |
| S6 | 慢速 mock 生成过程中两次截屏 | 动态区显示 `生成中 · N.Ns`，第二次的秒数更大 | R14 | ✅ |
| S7 | 单元检查：监听 `message_start`，记录这时 assistant 的状态 | 是 `streaming` | R5 | ✅ |
| S8 | 单元检查：分别跑正常、401、中断三种情况，统计每轮收到的 `message_end` 次数 | 都是恰好 1 次 | 4.6 | ✅ |

## 身份与时间

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| M1 | 单元检查：读取 `agent.conversationId` | 格式为 `conv_` + 8 位十六进制；多次创建 Agent 得到的 ID 各不相同 | R1 | ✅ |
| M2 | 单元检查：跑 2 轮 | 所有记录（包括 system）的消息 ID 互不相同，格式都是 `msg_` + 8 位十六进制；`conversationId` 都等于 `agent.conversationId` | R1 R3 | ✅ |
| M3 | 单元检查：`agent.clear()` 后再跑 1 轮 | `conversationId` 变成新值，新记录用的是新 ID | R2 | ✅ |
| M4 | 界面元信息行里的时间和耗时 | 和系统当前时间相差不超过 2 秒；正常 mock 的耗时 < 2s，慢速 mock 约 14s（±2s） | R7 | ✅ |
| M5 | 单元检查：查看 AssistantRecord | `createdAt ≤ firstTokenAt ≤ completedAt`，都是合法的 ISO 字符串；`durationMs` 等于 completedAt − createdAt | R7 | ✅ |
| M6 | 对话 2 轮，执行 `/usage` 和 `/clear`，截取整个屏幕 | 屏幕上任何地方都没有 `conv_` 和 `msg_` | R16 | ✅ |

## 用量

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| U1 | deepseek 走正常 mock | 元信息行包含 `in 120 (缓存 64) · out 30 (思考 12)` | R8 | ✅ |
| U2 | openai 走 mock，并设置 `MOCK_BARE_USAGE=1` | 只显示 `in 120 · out 30`，没有空括号 | R8 | ✅ |
| U3 | 对话 2 轮后执行 `/usage` | `本次对话 2 轮 · in 240 (缓存 128) · out 60 (思考 24)` | R15 | ✅ |
| U4 | `/clear` 后执行 `/usage` | 显示 0 轮 | R15 R2 | ✅ |
| U5 | 被中断或出错的轮次 | 不计入 `/usage` 的轮数 | R15 | ✅ |

## API 历史（看 mock 日志里的请求体）

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| H1 | 对话 2 轮后看第 2 次请求 | messages 里每一项只有 `role` 和 `content`，没有 meta、id、status 等字段 | R11 | ✅ |
| H2 | 第 1 轮按 Esc 中断，第 2 轮正常 | 第 2 次请求是 system + 第 2 轮的 user，不包含第 1 轮 | R10 | ✅ |
| H3 | 第 1 轮 `length`，第 2 轮正常（用两个 mock 端口切换） | 第 2 次请求包含第 1 轮的 user 和被截断的 assistant 回复 | R10 | ✅ |
| H4 | 第 1 轮 401，第 2 轮正常 | 第 2 次请求不包含第 1 轮 | R10 | ✅ |

## 回归

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| G1 | anthropic 用假 key | 横幅和以前一致；显示 `✗ 出错：401 …` 元信息行；程序不退出 | R17 | ✅ |
| G2 | spec 001 的 C6–C8、S1–S2（DeepSeek 参数和流式） | 结果和以前一致 | — | ✅ |
| G3 | `/help` 列出 `/usage`；`/exit` 正常退出 | 符合预期 | — | ✅ |

## 验收记录（2026-12-02）

- 结果：**34 / 34 全部通过**
- 方法：界面项用 expect 驱动伪终端 + 6 个 mock 端口（ok / slow / 401 / length / filter / bare usage），颜色通过原始输出里的 ANSI 码核对（黄 `33m`、红 `31m`）；单元项运行 `scripts/check-conversation.ts`（进程内假 Provider，10/10）
- 关键实测值：时间戳和系统时间相差 1s；正常 mock 耗时 0.2s，慢速 mock 一整轮 14.1s；中断后保留了部分正文，并显示 `■ 已中断 · 7.1s`；全屏截图中 `conv_`/`msg_` 出现 0 次
- 与 checklist 原写法的偏差（结论不受影响）：
  - **C4**：只往 `ROLES` 加 `"debug"` 时，报错位置在 `message.ts` 的 ROLES↔记录类型同步断言，而不是 MessageView 和 Conversation。原因是新增了这个断言，问题在更上游就被拦住了。另外补测了“新增 DebugRecord 但不处理”，conversation.ts 的 2 个 switch、MessageView、同步断言共 4 处报错，符合预期
  - **S6**：expect 两次匹配到的都是缓冲区里最早的帧（0.0s），属于测试方法的问题。改为统计原始输出中所有“生成中 · X”的值，确认按 0.1s 递增（0.0→2.5s…）
  - **S4**：第一次在 1.6s 时按 Esc，此时还处于思考阶段，没有正文可以保留；改为在正文开始后（7.1s）按 Esc，部分正文正确保留
  - **H2–H4**：在单元检查里，通过假 Provider 收到的请求 messages 验证（和 mock 日志看到的是同一个边界），H1 和 R-2 另外用 mock 日志验证
  - **S2**：截断提示行较长，在 80 列终端里 `(思考 12)` 折到了下一行，内容完整
