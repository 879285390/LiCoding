# Tasks 002：消息中间层

> 按顺序执行，每完成一项就勾选。每一项完成后都要求 `npm run typecheck` 通过。

- [x] **T1 Provider 类型**：`types.ts` 新增 `FinishReason`；`done` 事件增加 `finishReason` 和 `providerMessageId`；`TokenUsage` 增加 `reasoningTokens`
- [x] **T2 Anthropic 适配器**：`stop_reason` 映射为 finishReason；`providerMessageId = final.id`
- [x] **T3 OpenAI 兼容基类**：`finish_reason` 映射为 finishReason；`providerMessageId = chunk.id`；读取 `completion_tokens_details.reasoning_tokens`
- [x] **T4 角色、状态和记录类型**：新建 `core/message.ts`，包括 `ROLES`、`MESSAGE_STATUSES`、四种记录类型、`newId(prefix)`、`assertNever()` 穷尽检查工具函数
- [x] **T5 Conversation**：新建 `core/conversation.ts`。构造时写入 SystemRecord；实现 `addUser` / `addAssistant` / `records` / `apiHistory()`（只要 complete 的轮次，遇到 tool 记录抛错）/ `usageTotals()`
- [x] **T6 Agent 重写**：持有 Conversation；`runTurn` 发出 AgentEvent，保证每轮有且只有一个 `message_end`；中断时 `status = error`、`kind = aborted`，其他错误 `kind = api`；`clear()` 换新的 Conversation；提供 `conversationId` 和 `usageTotals()`
- [x] **T7 UI**：`App.tsx` 改为消费 AgentEvent；`MessageView` 按四种角色渲染并做穷尽检查；新增 `MetaLine` 组件（按 4.6 的表格）；动态区显示生成中计时；删掉旧的 `tokens:` 行和单独的错误行
- [x] **T8 命令**：新增 `/usage`；`/clear` 调用 `agent.clear()`
- [x] **T9 Mock 服务**：新增 `MOCK_MODE=length` 和 `MOCK_MODE=filter`；usage 增加 `completion_tokens_details.reasoning_tokens`；`MOCK_BARE_USAGE=1` 时 usage 只返回 prompt、completion、total 三个字段
- [x] **T10 单元检查脚本**：`scripts/check-conversation.ts`（用 tsx 运行），直接调用 Agent 和 Conversation，覆盖 M1–M3、M5、R1–R2 的 ID 规则、R10 的历史筛选、R13 的 tool 抛错
- [x] **T11 文档**：README 增加元信息行说明和 `/usage`
- [x] **T12 验收**：按 `checklist.md` 逐项执行并勾选，把结果汇报给用户
