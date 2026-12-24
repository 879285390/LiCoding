# Tasks 005：工具系统与 Agent 循环

> 每完成一项都要求 typecheck 通过；已有的单元检查（002/003/004）保持全部通过。

## A. 工具框架
- [x] **T1** 安装 `zod`、`fast-glob`
- [x] **T2** `src/tools/types.ts`（9 个属性的 Tool 定义、ToolResult、ToolContext）、`defineTool.ts`（格式校验 → validateFn → executeFn、计时、截断、异常转错误结果、参数摘要）、`registry.ts`（register / get / list / definitions / byCategory）
- [x] **T3** `src/tools/util/`：路径解析（相对工作目录）、工作目录范围检查（Q2）、二进制检测、截断、目录遍历
- [x] **T4** 6 个内置工具：readFile / writeFile / editFile / bash / glob / grep（属性取值见 spec 3.2 表格；Bash 的 concurrencySafe 为白名单函数），以及 `createDefaultRegistry()`
- [x] **T5** `scripts/check-tools.ts`：工具、工厂、注册表的单元检查

## B. 协议与 Provider
- [x] **T6** `providers/types.ts`：ToolDefinition、ToolCall、ToolResultMessage、`tool_call_start` 事件、`finishReason: "tool_use"`、StreamRequest.tools
- [x] **T7** Anthropic：工具定义转换、`tool_use` 流式事件、ToolResultMessage → user/tool_result（相邻的多条结果合并成一条 user 消息）；转换逻辑写成可以单独测试的纯函数
- [x] **T8** OpenAI 兼容基类：工具定义转换、按 index 拼接 tool_calls、JSON 解析失败时记录 inputError、assistant 回传 tool_calls、tool 角色消息
- [x] **T9** DeepSeek：带 tools 时回传 `reasoning_content`（删除 spec 001 留下的 TODO）

## C. 中间层与 Agent
- [x] **T10** `core/message.ts`：AssistantRecord.toolCalls；ToolRecord 增加 isError / summary / input；error kind 增加 `tool_limit`
- [x] **T11** `Conversation.apiHistory()` 按 4.4 修订（去掉 spec 002 的“遇到 tool 就抛错”）
- [x] **T12** Agent 循环：R8–R14；按 concurrencySafe 分组（连续的可并发调用用 Promise.all，结果按原顺序）；新增事件 tool_call_start / tool_exec_start / tool_exec_end / request_start；用量跨请求累计；Agent 构造时接收 registry
- [x] **T13** 确认机制：readOnly=false 的工具在 validateFn 之后、executeFn 之前调用 `confirm(request) => Promise<"allow" | "deny" | "abort">`；逐个确认
- [x] **T14** 系统提示词增加工具使用说明
- [x] **T15** `scripts/check-agent-loop.ts`

## D. 界面
- [x] **T16** 状态行显示各个阶段（R20）；历史区工具摘要行（R21）；一轮里多段正文（R22）；元信息行显示工具次数和累计用量（R23）
- [x] **T17** 确认交互：参数预览（遵守高度预算，超出时注明省略字数）、`y 允许 / n 拒绝`、destructive 红色警告、Esc 中断
- [x] **T17b** `/tools` 命令

## E. 测试设施与验收
- [x] **T18** mock 服务增加 `MOCK_MODE=tools`；`check-render.sh` 增加工具调用场景
- [x] **T19** README：工具列表、如何新增工具（工厂 + 注册）
- [x] **T20** 按 `checklist.md` 验收（包括真实 DeepSeek）
