# Tasks 001：DeepSeek Provider

> 按顺序执行，每完成一项就勾选。每一项完成后都要求 `npm run typecheck` 通过。

- [x] **T1 中立类型**：`types.ts` 增加 `"deepseek"`、`reasoning` 事件和 `cacheReadTokens`
- [x] **T2 抽基类**：新建 `openai-compat.ts`，把 `openai.ts` 的流式循环搬进去，并定义钩子方法
- [x] **T3 改写 OpenAIProvider**：继承基类，钩子全部用默认实现。验证：行为与改动前一致（C12）
- [x] **T4 DeepSeekProvider**：新建 `deepseek.ts`，覆盖 `extraParams`、`readReasoning`、`readUsage`、`buildRaw`、`toWireMessage`
- [x] **T5 Anthropic 小改**：把 `cache_read_input_tokens` 填进 `cacheReadTokens`
- [x] **T6a 配置文件模块**：新建 `src/config/file.ts`，负责定位路径（支持 `LICODING_CONFIG`）、读取和手写校验、模板不存在时生成（目录 700、文件 600、绝不覆盖已有文件）
- [x] **T6b 配置合并**：`config.ts` 按 默认值 ← 配置文件 ← 环境变量 合并；支持 `deepseek`、apiKey 必填校验（报错信息指向配置文件里的字段路径）、`LICODING_THINKING`、effort 映射
- [x] **T6c Provider 显式传 apiKey**：三个 Provider 的构造函数接收 `apiKey`；anthropic 在 key 为空时仍交给 SDK 自己找凭据
- [x] **T6d cli 提示**：首次生成模板时，在终端打印文件路径和需要填写的字段，然后退出
- [x] **T7 工厂函数**：`providers/index.ts` 增加 `deepseek` 分支
- [x] **T8 UI**：`App.tsx` 增加 `streamingReasoning` 状态和事件处理；`MessageView` 增加 `reasoning` 类型（实时显示最后 6 行，完成后折叠）
- [x] **T9 Mock 服务**：`scripts/mock-deepseek.mjs`，用 Node 内置 `http` 模块（不加依赖），按 DeepSeek 格式流式返回 `reasoning_content`、`content` 和带缓存字段的 `usage`，并把收到的请求体打印到 stderr，用于核对参数
- [x] **T10 文档**：README 增加配置文件说明（路径、模板、优先级、不要提交到 git）和 DeepSeek 用法；环境变量表降级为“临时覆盖”用途
- [~] **T11 验收**（25/28 通过；C9–C11 等用户填 Key）：按 `checklist.md` 逐项执行并勾选，把结果汇报给用户
