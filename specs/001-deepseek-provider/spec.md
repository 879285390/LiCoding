# Spec 001：DeepSeek Provider

- 状态：**已实现（第 2 版）**，待真实 API 验收
- 依据文档：DeepSeek API 中文文档（api-docs.deepseek.com/zh-cn，经 Context7 于 2026-12-02 查询）
- 变更记录：
  - v2：用户要求 ① 所有对话一律使用 SSE 流式请求 ② API Key 写在配置文件里，不用环境变量。新增需求 R12–R16 和第 4.3 节配置文件设计；Q1、Q2 按建议采纳，Q3 改为用户自己填 Key 后再跑真实 API 验收

## 1. 背景与目标

现在的 `openai` Provider 理论上可以通过 `LICODING_BASE_URL` 连 DeepSeek，但只能当成普通的 OpenAI 接口用，有三个问题：

1. **配置繁琐**：要手动设置 4 个环境变量，而且模型名也得自己去查。
2. **拿不到思维链**：DeepSeek 的思考内容放在 `reasoning_content` 字段里，OpenAI SDK 的类型里没有这个字段，现在的代码会直接丢掉它。用户看到的效果就是界面“卡住”很久，然后才出结果。
3. **给后面的工具调用埋了坑**：DeepSeek 规定，请求一旦带了 `tools`，之后每轮都**必须完整回传**历史里的 `reasoning_content`，否则返回 400。现在不保存它，下一个迭代（工具系统）就会直接报错。

**目标**：把 DeepSeek 作为一等公民 Provider（`LICODING_PROVIDER=deepseek`）接入。配置简单，界面上能看到思考过程，历史消息里完整保留 `reasoning_content`。

## 2. 范围

### 做
- 新增 Provider `deepseek`，走 DeepSeek 的 OpenAI 兼容接口（`https://api.deepseek.com`）
- 默认模型 `deepseek-flash`，可以用 `LICODING_MODEL` 换成 `deepseek-v4-pro` 等
- 读取环境变量 `DEEPSEEK_API_KEY`，缺失时启动报错并给出提示
- 支持思考模式：可开可关，`LICODING_EFFORT` 映射到 DeepSeek 的 `reasoning_effort`
- 流式展示思维链（新增一种中立事件 `reasoning`）
- 每条 assistant 消息在 `raw` 里保存 `reasoning_content`
- token 统计里显示缓存命中数（`prompt_cache_hit_tokens`）
- 重构：把 OpenAI 兼容的公共逻辑抽成基类，`openai` 和 `deepseek` 共用
- **配置文件** `~/.licoding/config.json`：保存 Provider、模型和各家的 API Key；首次启动时如果文件不存在，自动生成模板
- **SSE 流式**：所有 Provider 的对话请求一律使用 SSE 流式，不提供非流式路径

### 不做
- **不走 DeepSeek 的 Anthropic 兼容接口**：我们的 Anthropic 适配器用了 `fallbacks` 等 Anthropic 独有的 beta 参数，DeepSeek 不一定支持；而且 DeepSeek 文档的主推路径是 OpenAI 兼容接口
- 工具调用（属于下一个 spec）。这次只把 `reasoning_content` 存好，回传逻辑等工具系统落地时再接
- 联网工具（`server_tool_use`）、FIM 补全、余额查询
- 运行时切换 Provider 或模型的命令（如 `/model`）

## 3. 需求

| # | 需求 |
|---|---|
| R1 | 设置 `LICODING_PROVIDER=deepseek` 和 `DEEPSEEK_API_KEY` 后，`npm run dev` 就能对话，不需要其他配置 |
| R2 | 没有设置 `DEEPSEEK_API_KEY` 时，启动直接报错退出，提示需要设置哪个环境变量 |
| R3 | 思考模式默认开启；设置 `LICODING_THINKING=off` 时关闭，且请求里不带 `reasoning_effort` |
| R4 | effort 映射：`low`→`low`，`medium`/`high`→`high`，`xhigh`/`max`→`max`（DeepSeek 只支持这三档） |
| R5 | 生成过程中，思维链用暗色实时显示在回复上方；回复完成后折叠成一行 `✻ 已思考 N 字` |
| R6 | 多轮对话正常：第二轮能引用第一轮的内容 |
| R7 | 每条 DeepSeek 回复的 `raw.data` 里包含 `{ reasoning_content, content }` |
| R8 | token 统计显示为 `tokens: in X (cache hit Y) · out Z` |
| R9 | 按 Esc 中断、API 报错的行为和现在的 Provider 一致 |
| R10 | `anthropic`、`openai` 两个 Provider 的行为不变 |
| R11 | `LICODING_BASE_URL` 对 deepseek 同样生效（便于用代理或本地 mock 测试） |
| R12 | 对话请求一律是 SSE 流式：请求体带 `"stream": true`，并按 `text/event-stream` 逐块消费；代码里不存在非流式的对话调用 |
| R13 | 从 `~/.licoding/config.json` 读取 provider、model、thinking、effort，以及各 Provider 的 `apiKey` 和 `baseURL` |
| R14 | 优先级：环境变量 > 配置文件 > 内置默认值（环境变量方便临时覆盖和测试） |
| R15 | 配置文件不存在时自动生成模板（Key 留空），文件权限设为 `600`（只有本人可读写），并在终端提示文件路径 |
| R16 | 配置文件 JSON 格式错误，或字段值非法（如 provider 拼错），启动时报错并指出文件路径和具体问题；不能静默回退到默认值 |

## 4. 设计

### 4.1 中立类型变更（`providers/types.ts`）

```ts
export type ProviderName = "anthropic" | "openai" | "deepseek";

export type StreamEvent =
  | { type: "reasoning"; text: string }   // 新增：思维链增量
  | { type: "text"; text: string }
  | { type: "done"; ... }
  | { type: "error"; ... };

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;               // 新增：缓存命中数（各家都可以填）
}
```

Anthropic 适配器顺便把 `cache_read_input_tokens` 也填进 `cacheReadTokens`。Anthropic 本身支持 thinking 增量，但 Opus 5.5 默认不返回思考内容（`display: "omitted"`），所以这次**不**让它发 `reasoning` 事件。

### 4.2 OpenAI 兼容基类（`providers/openai-compat.ts`，新文件）

把现在 `openai.ts` 里的流式循环挪进基类，再留几个钩子给子类覆盖：

```ts
abstract class OpenAICompatProvider implements LLMProvider {
  protected abstract client: OpenAI;
  protected extraParams(): Record<string, unknown>;          // 默认 {}
  protected toWireMessage(m: ChatMessage): ChatCompletionMessageParam; // 默认只发 role+content
  protected readReasoning(delta: unknown): string | undefined; // 默认 undefined
  protected readUsage(u: CompletionUsage): TokenUsage;
  protected buildRaw(reasoning: string, content: string): AssistantMessage["raw"]; // 默认 undefined
  async *stream(req) { /* 公共循环：reasoning → yield reasoning；content → yield text */ }
}
```

- `openai.ts` 改成继承这个基类，钩子全部用默认实现，行为和现在一致
- `deepseek.ts` 继承基类，覆盖以下方法：
  - `extraParams()`：思考开启时返回 `{ thinking: { type: "enabled" }, reasoning_effort }`；关闭时返回 `{ thinking: { type: "disabled" } }`
  - `readReasoning()`：读取 `delta.reasoning_content`（OpenAI SDK 类型里没有这个字段，需要做一次类型收窄）
  - `readUsage()`：额外读取 `prompt_cache_hit_tokens`
  - `buildRaw()`：返回 `{ provider: "deepseek", data: { reasoning_content, content } }`
  - `toWireMessage()`：这次**不回传** `reasoning_content`（不带 tools 时 API 会忽略它），留一个 TODO 指向工具系统的 spec

`thinking` 不在 OpenAI SDK 的参数类型里。基类调用 `create()` 时，把 `extraParams()` 的结果展开进请求体，并通过类型断言放行。OpenAI Node SDK 会把多余字段原样发送。实现时需要验证这一点，对应 checklist C6。

### 4.3 配置

#### 配置文件 `~/.licoding/config.json`

首次启动时自动生成的模板如下。用户只需要填 `apiKey`：

```json
{
  "provider": "deepseek",
  "model": "",
  "thinking": true,
  "effort": "high",
  "providers": {
    "deepseek":  { "apiKey": "", "baseURL": "https://api.deepseek.com" },
    "anthropic": { "apiKey": "" },
    "openai":    { "apiKey": "", "baseURL": "" }
  }
}
```

- `model` 留空时使用各 Provider 的默认模型（deepseek 是 `deepseek-flash`，anthropic 是 `claude-opus-5-5`，openai 必须填写）
- 当前 Provider 的 `apiKey` 为空、并且也没有对应环境变量时，启动报错：`请在 ~/.licoding/config.json 的 providers.deepseek.apiKey 中填写 API Key`
- 新模块 `src/config/file.ts` 负责定位、读取、校验文件和生成模板；字段校验手写，不引入 zod
- 写模板时：先创建目录 `~/.licoding`（权限 700），再写入文件（权限 600）；只在文件不存在时写，**绝不覆盖**已有文件
- 测试时可以用 `LICODING_CONFIG` 环境变量指定其他路径，验收时用临时目录，避免碰到用户真实的配置文件

#### 环境变量（优先级高于配置文件，用于临时覆盖和测试）

| 环境变量 | 对应配置字段 |
|---|---|
| `LICODING_PROVIDER` | `provider`，新增可选值 `deepseek` |
| `LICODING_MODEL` | `model` |
| `LICODING_THINKING` | `thinking`（`on` / `off`） |
| `LICODING_EFFORT` | `effort`（按 R4 映射） |
| `LICODING_BASE_URL` | 当前 Provider 的 `baseURL` |
| `DEEPSEEK_API_KEY` / `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | 对应 Provider 的 `apiKey` |
| `LICODING_CONFIG` | 配置文件路径（仅测试使用） |

`config.ts` 改为：先合并 默认值 ← 配置文件 ← 环境变量，再得到最终的 `Config`。`Config` 里新增 `thinking: boolean`、`apiKey?: string` 和 `configPath: string`。三个 Provider 都改为显式传入 `apiKey`，不再依赖 SDK 自己去读环境变量；`apiKey` 为空时 anthropic 仍交给 SDK 去找凭据，以兼容 `ant auth login` 的登录方式。

### 4.3b SSE 流式（R12）

- anthropic：`client.beta.messages.stream()`，现在已经是流式，不用改
- openai / deepseek：基类固定传 `stream: true` 和 `stream_options: { include_usage: true }`，子类的 `extraParams()` **不能覆盖** `stream`（基类把 `stream: true` 放在展开的最后）
- 验收：mock 服务检查请求体里有 `"stream": true`，并以 `Content-Type: text/event-stream` 分多个 `data:` 块返回，最后一块是 `data: [DONE]`；同时确认界面是逐块出字，而不是最后一次性显示

### 4.4 UI（`App.tsx` / `MessageView.tsx`）

- 新增 `streamingReasoning` 状态。收到 `reasoning` 事件时累加，在动态区用 `dimColor` 显示，**只显示最后 6 行**，避免长思维链把屏幕刷满
- 收到 `done` 时，如果思考内容非空，先往历史区写一条 `kind: "reasoning"`，内容是 `✻ 已思考 N 字`，再写回复正文
- 中断时，已经生成的思考内容同样折叠成一行
- 横幅里的 `deepseek · deepseek-flash` 会自动显示，不用改

### 4.5 涉及文件

| 文件 | 改动 |
|---|---|
| `src/providers/types.ts` | 修改：`ProviderName`、`StreamEvent`、`TokenUsage` |
| `src/providers/openai-compat.ts` | **新增**：公共基类 |
| `src/providers/openai.ts` | 重写：改为继承基类 |
| `src/providers/deepseek.ts` | **新增** |
| `src/providers/anthropic.ts` | 小改：填 `cacheReadTokens` |
| `src/providers/index.ts` | 工厂函数增加 `deepseek` 分支 |
| `src/config.ts` | 改为三层合并（默认值 ← 配置文件 ← 环境变量） |
| `src/config/file.ts` | **新增**：读取、校验配置文件，生成模板 |
| `src/cli.tsx` | 首次生成模板时打印提示 |
| `src/ui/App.tsx`、`components/MessageView.tsx` | 显示思考过程 |
| `README.md` | 补充 DeepSeek 用法 |
| `scripts/mock-deepseek.mjs` | **新增**：本地 SSE mock 服务，用于不花钱的验收 |

## 5. 风险与待决问题

| # | 问题 | 我的建议 |
|---|---|---|
| Q1 | 思维链要不要实时显示？ | ✅ 已采纳：实时显示最后 6 行暗色文字，完成后折叠 |
| Q2 | 关闭思考时，`thinking` 是传 `disabled` 还是不传？ | ✅ 已采纳：显式传 `{type:"disabled"}` |
| Q3 | 真实 API 验收需要 Key | ✅ 已定：用户稍后自己把 Key 填进 `~/.licoding/config.json`。其余验收全部用 mock 完成；C9–C11 标记为“待用户填 Key 后执行” |
| Q4 | 自动生成的模板里 `provider` 默认写成 `deepseek` 还是 `anthropic`？ | 写 `deepseek`，因为你目前要用的就是它 |
| R2 | 配置文件明文保存 Key，存在泄露风险 | 文件权限设为 600，路径在用户目录、不在任何仓库里；README 里注明不要提交到 git |
| R1 | DeepSeek 文档更新频繁（模型名半年内改过一次） | 不在代码里写死模型清单，只设默认值，都可以用环境变量覆盖 |
