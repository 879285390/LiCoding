# Spec 002：消息中间层

- 状态：**已实现并验收（第 4 版）**
- 前置：spec 001（已实现）
- 变更记录：
  - v2：对话 ID 指整个会话的 ID；`/clear` 换新 ID；Q3–Q5 按建议采纳
  - v3：会话 ID 和消息 ID 都不向用户展示，只供程序内部使用（以后用于追踪任务进度）
  - v4：用户要求把**对话状态**封装为 `complete` / `streaming` / `error` 三种，把**对话角色**封装为 `user` / `assistant` / `system` / `tool` 四种。原来的 6 种状态收成 3 种，截断、拒绝、中断等细节改放到状态之外的附加字段里（4.2）；新增 system 和 tool 两种角色的消息记录（4.3）

## 1. 背景与目标

现在模型回复从 Provider 出来后，Agent 和 UI 直接使用中立消息 `{ role, content, raw }`。这样有几个问题：

1. **消息没有身份**：没有 ID，也没有时间戳，以后做任务进度追踪、会话持久化都没有依据。
2. **状态不清楚**：只有“完成”和“出错”两种结果。截断、拒绝、中断的情况，用户都分辨不出来。
3. **角色不完整**：只有 user 和 assistant 两种角色。系统提示词是一段游离在对话之外的字符串；下一步做工具系统需要的 tool 角色也还没有。
4. **token 用量单独占一行系统消息**，和它所属的回复没有关联。

**目标**：在 Provider 和 UI 之间加一层**消息中间层**，把 API 返回的数据统一封装成“消息记录”。每条记录包含：
- **角色**：`user` / `assistant` / `system` / `tool`
- **内容**：content
- **状态**：`streaming` / `complete` / `error`
- **元信息**：会话 ID、消息 ID、时间戳、token 用量

## 2. 范围

### 做
- 新增角色类型 `Role` 和状态类型 `MessageStatus`，以及四种角色各自的消息记录类型
- 新增 `Conversation`：生成会话 ID，保存完整对话记录（transcript），并从中筛选出发给 API 的历史
- 系统提示词改成会话里的第一条 `system` 记录，不再是 Agent 里单独的一个字符串
- Provider 层统一停止原因和 token 用量字段
- Agent 对外发送中间层事件，UI 只消费这些事件
- 每条回复下方显示一行暗色元信息（不含任何 ID）
- 新增命令 `/usage`
- mock 服务新增 `length`、`filter` 模式

### 不做
- **生成 tool 消息**：这次只定义 `tool` 角色的类型，并在各层预留处理分支；真正产生和发送 tool 消息的是 spec 003（工具系统）
- **对话中途插入 system 消息**：这次 system 记录只有一条，就是会话开头的系统提示词
- 会话持久化、费用估算

## 3. 需求

| # | 需求 |
|---|---|
| R1 | 每次启动生成一个**会话 ID**（`conv_` + 8 位十六进制），不在界面显示，通过 `agent.conversationId` 供程序内部使用，并写进每条记录的 `meta.conversationId` |
| R2 | `/clear` 开启新会话，生成新的会话 ID；界面提示保持 `对话历史已清空。` |
| R3 | 每条记录都有唯一的消息 ID（`msg_` + 8 位十六进制），不在界面显示 |
| R4 | **角色**只有四种：`user` / `assistant` / `system` / `tool`。每条记录都必须有角色 |
| R5 | **状态**只有三种：`streaming`（生成中）/ `complete`（完成）/ `error`（出错）。`assistant` 和 `tool` 记录有状态；`user` 和 `system` 记录由本地创建，创建时就是 `complete` |
| R6 | 状态之外再记两个附加字段，用于区分细节：状态为 complete 时记录 `finishReason`（`stop` / `length` / `refusal` / `other`）；状态为 error 时记录 `error.kind`（`aborted` / `api` / `unknown`）和 `error.message` |
| R7 | **时间戳**：`createdAt`、`firstTokenAt`、`completedAt`（ISO 8601），以及总耗时 `durationMs` |
| R8 | **token 用量**：输入、输出、缓存命中、思考 token；Provider 没提供的字段不显示 |
| R9 | 每条回复下方显示一行暗色元信息，格式见 4.6 |
| R10 | **发给 API 的历史只包含状态为 complete 的轮次**：每轮回复 complete 时，这一轮的 user 和 assistant 都进入历史；回复是 error（包括中断）时两条都跳过。被截断（length）和被拒绝（refusal）的回复属于 complete，会进入历史 |
| R11 | 元信息绝不进入 API 请求体：发给模型的只有 role、content（以及 Provider 自己的 raw） |
| R12 | 系统提示词作为会话的第一条 `system` 记录保存；发请求时，由 Provider 按自家格式放置（Anthropic 放顶层 `system` 参数，OpenAI 兼容放第一条 `system` 消息），请求体和现在完全一样 |
| R13 | `tool` 角色这次只预留：类型定义完整；UI 的渲染分支要写好；`apiHistory()` 遇到 tool 记录时**直接抛出明确的错误**（“tool 消息需要 spec 003 支持”），不能静默丢弃 |
| R14 | 生成过程中，动态区显示 `生成中 · Ns`，每 1 秒刷新（~~每 100ms，显示 N.Ns~~：已由 spec 003 Q3 修改，以减少重画） |
| R15 | `/usage` 显示当前会话的累计轮数和 token 用量，不显示 ID |
| R16 | 界面的任何位置都不出现 `conv_` 和 `msg_`（**已由 spec 004 修改**：会话 ID `conv_` 显示在右下角；`msg_` 仍不显示） |
| R17 | 三个 Provider 都填写元信息，并在 `providerMessageId` 里记录厂商返回的原始消息 ID |
| R18 | UI 提示（如 `对话历史已清空。`、`/help` 的输出）**不是对话记录**：不进入 Conversation，也不发给模型 |

## 4. 设计

### 4.1 角色与状态（`src/core/message.ts`，新文件）

```ts
export const ROLES = ["user", "assistant", "system", "tool"] as const;
export type Role = (typeof ROLES)[number];

export const MESSAGE_STATUSES = ["streaming", "complete", "error"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export type FinishReason = "stop" | "length" | "refusal" | "other";  // complete 时的细节
export interface MessageError { kind: "aborted" | "api" | "unknown"; message: string }  // error 时的细节
```

### 4.2 状态为什么只有三种，细节放在哪里

三种状态描述的是**生命周期**：还在生成、正常结束、没有正常结束。截断、拒绝、中断这些属于“结束的方式”，用附加字段表示：

| 情况 | status | 附加字段 | 进入 API 历史 |
|---|---|---|---|
| 生成中 | `streaming` | — | — |
| 正常完成 | `complete` | `finishReason: "stop"` | ✅ |
| 被 max_tokens 截断 | `complete` | `finishReason: "length"` | ✅ |
| 模型拒绝回答 | `complete` | `finishReason: "refusal"` | ✅ |
| 用户按 Esc 中断 | `error` | `error.kind: "aborted"` | ❌ |
| API 报错（401、网络等） | `error` | `error.kind: "api"` | ❌ |

这样 R10 的筛选规则就简化成一句话：**status 为 complete 的才进历史**。

### 4.3 消息记录

```ts
interface BaseMeta { id: string; conversationId: string; createdAt: string }

export interface SystemRecord    { role: "system";    content: string; meta: BaseMeta & { status: "complete" } }
export interface UserRecord      { role: "user";      content: string; meta: BaseMeta & { status: "complete" } }

export interface AssistantRecord {
  role: "assistant";
  content: string;
  reasoning?: string;
  raw?: AssistantMessage["raw"];
  meta: BaseMeta & {
    status: MessageStatus;
    finishReason?: FinishReason;     // status = complete 时
    error?: MessageError;            // status = error 时
    provider: ProviderName;
    model: string;
    providerMessageId?: string;
    firstTokenAt?: string;
    completedAt?: string;
    durationMs?: number;
    usage?: TokenUsage;
  };
}

/** spec 003 再填充具体字段，这次只定义结构 */
export interface ToolRecord {
  role: "tool";
  content: string;                   // 工具执行结果
  toolCallId: string;                // 对应 assistant 发起的哪一次工具调用
  toolName: string;
  meta: BaseMeta & { status: MessageStatus; error?: MessageError; completedAt?: string; durationMs?: number };
}

export type MessageRecord = SystemRecord | UserRecord | AssistantRecord | ToolRecord;
```

所有处理 `MessageRecord` 的 `switch` 都要以 `const _exhaustive: never = record` 结尾（穷尽检查）。这样以后再加角色，或者 spec 003 让 tool 真正生效时，漏处理的地方会在编译时报错。

### 4.4 Conversation（`src/core/conversation.ts`，新文件）

```ts
class Conversation {
  readonly id: string;
  constructor(systemPrompt: string);          // 第一条记录就是 SystemRecord
  get systemPrompt(): string;
  addUser(content): UserRecord;
  addAssistant(record): void;
  records(): readonly MessageRecord[];
  apiHistory(): ChatMessage[];                // 按 R10 筛选；遇到 tool 记录直接抛错（R13）
  usageTotals(): { turns; inputTokens; outputTokens; cacheReadTokens?; reasoningTokens? };
}
```

Provider 的 `StreamRequest` 保持 `{ system, messages }` 这个形状不变：system 取自 `conversation.systemPrompt`，messages 取自 `apiHistory()`（只含 user 和 assistant）。这样 Provider 层不用为 system 角色改代码，请求体也和现在一模一样（R12）。

### 4.5 Provider 层调整（`providers/types.ts`）

- `done` 事件增加 `finishReason: FinishReason` 和 `providerMessageId?`
- `TokenUsage` 增加 `reasoningTokens?`

各家停止原因的映射由各自的适配器负责：

| finishReason | Anthropic `stop_reason` | OpenAI / DeepSeek `finish_reason` |
|---|---|---|
| stop | `end_turn`、`stop_sequence` | `stop` |
| length | `max_tokens` | `length` |
| refusal | `refusal` | `content_filter` |
| other | 其他值 | 其他值 |

思考 token：OpenAI 和 DeepSeek 从 `usage.completion_tokens_details.reasoning_tokens` 读取；Anthropic 没有这个字段，不填。

### 4.6 中间层事件与界面

Agent 对外发送：

```ts
export type AgentEvent =
  | { type: "message_start"; user: UserRecord; assistant: AssistantRecord }  // assistant.status = streaming
  | { type: "reasoning"; text: string }
  | { type: "text"; text: string }
  | { type: "message_end"; record: AssistantRecord };  // status 为 complete 或 error；每轮有且只有一次
```

回复下方的元信息行，根据 status 和附加字段决定显示内容：

| status | 附加字段 | 显示 | 颜色 |
|---|---|---|---|
| streaming | — | `● 生成中 · 3.1s`（在动态区） | 暗色 |
| complete | stop / other | `✓ 完成 · 14:32:05 · 2.3s · in 120 (缓存 64) · out 30 (思考 12)` | 暗色 |
| complete | length | `✓ 完成（被截断：达到 max_tokens）· …` | 黄色 |
| complete | refusal | `✓ 完成（模型拒绝回答）· …` | 黄色 |
| error | aborted | `■ 已中断 · 14:32:05 · 1.5s` | 暗色 |
| error | api / unknown | `✗ 出错：<message> · 14:32:05 · 0.3s` | 红色 |

- 原来单独一行的 `tokens: …` 和单独一行的红色错误都删掉，合并进这一行
- 各角色的界面渲染：system 不显示（和现在一样）；user 显示 `> 内容`；assistant 显示正文和元信息行；tool 先实现一个占位样式 `⚙ <toolName>`（暗色），spec 003 再完善
- `/usage` 输出：`本次对话 3 轮 · in 1,240 (缓存 896) · out 410 (思考 120)`

### 4.7 涉及文件

| 文件 | 改动 |
|---|---|
| `src/core/message.ts` | **新增**：Role、MessageStatus、四种记录类型、ID 生成、finishReason 和 error 的辅助函数 |
| `src/core/conversation.ts` | **新增** |
| `src/core/agent.ts` | 重写：使用 Conversation，对外发送 AgentEvent；不再单独保存 systemPrompt |
| `src/providers/types.ts` | 新增 `FinishReason`、`providerMessageId`、`reasoningTokens` |
| `src/providers/anthropic.ts`、`openai-compat.ts` | 填写 finishReason、providerMessageId、reasoningTokens |
| `src/ui/App.tsx` | 改为消费 AgentEvent；生成中计时 |
| `src/ui/components/MessageView.tsx` | 按角色渲染（四个分支加穷尽检查）；新增元信息行组件 |
| `src/commands/index.ts` | 新增 `/usage` |
| `scripts/mock-deepseek.mjs` | 新增 `length`、`filter` 模式，`reasoning_tokens`，以及 `MOCK_BARE_USAGE` |

## 5. 待决问题

| # | 问题 | 结论 / 建议 |
|---|---|---|
| Q1 | 对话 ID 指整个会话还是每条消息？ | ✅ 已定：整个会话，不向用户展示 |
| Q2 | `/clear` 后换新 ID？ | ✅ 已定：换 |
| Q3–Q5 | 用户消息不显示元信息 / 时间格式 / `/usage` | ✅ 已按建议采纳 |
| Q6 | 用户按 Esc **中断**，状态算 `error` 还是 `complete`？ | ✅ 按建议采纳：算 **error**（`error.kind = aborted`），因为回复没有正常结束、不完整，也不应该进入历史。界面上显示 `■ 已中断`，不显示成红色错误 |
| Q7 | **截断**和**拒绝**算 `complete` 还是 `error`？ | ✅ 按建议采纳：算 **complete**，因为模型确实生成了内容，而且需要进入历史（用户可能接着说“继续”）。用 `finishReason` 区分，界面用黄色提醒 |
| Q8 | `tool` 角色这次做到什么程度？ | ✅ 按建议采纳：只定义类型、预留渲染分支，`apiHistory` 遇到 tool 记录时直接抛错；真正的工具调用放到 spec 003 |
| Q9 | system 角色要不要支持“对话中途插入的系统消息”？ | ✅ 按建议采纳：这次不做，只把开头的系统提示词纳入记录。`/clear` 提示这类 UI 文本不属于 system 角色（R18） |
