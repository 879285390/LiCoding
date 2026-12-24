# Checklist 001：DeepSeek Provider

> 每一项都要实际执行，不能只靠读代码判断。没通过的项写明原因。
> 「对应」列表示这一项验证的是 spec 里的哪条需求。

## 静态检查

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| C1 | `npm run typecheck` | 0 错误 | — | ✅ |
| C2 | `npm run build` | 成功，生成 `dist/providers/deepseek.js` | — | ✅ |

## 配置

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| C3 | `LICODING_PROVIDER=deepseek` 并 unset `DEEPSEEK_API_KEY` 后启动 | 退出码为 1，提示里包含 `DEEPSEEK_API_KEY` | R2 | ✅ |
| C4 | `LICODING_PROVIDER=foo` 启动 | 报错信息里列出 `anthropic \| openai \| deepseek` | — | ✅ |
| C5 | 设置 deepseek 和假 key 后启动 | 横幅显示 `deepseek · deepseek-flash` | R1 | ✅ |

## 配置文件（全部用 `LICODING_CONFIG` 指向临时目录，不碰真实的 `~/.licoding`）

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| F1 | 配置文件不存在时启动 | 生成模板，内容和 spec 4.3 一致；`stat` 显示文件权限 `-rw-------`、目录权限 `drwx------`；终端提示文件路径 | R15 | ✅ |
| F2 | 文件已存在且有内容时再启动 | 文件内容和修改时间都不变（没有被覆盖） | R15 | ✅ |
| F3 | 模板里 apiKey 为空时启动 | 报错信息里包含 `providers.deepseek.apiKey` 和文件路径，退出码为 1 | R2 R13 | ✅ |
| F4 | 在配置文件里填假 key、`baseURL` 指向 mock，不设任何环境变量 | 能正常对话（证明 Key 和地址确实是从文件读的） | R13 | ✅ |
| F5 | 配置文件写 `"effort":"low"`，环境变量设 `LICODING_EFFORT=max` | 请求体里是 `"reasoning_effort":"max"` | R14 | ✅ |
| F6 | 配置文件写入非法 JSON | 报错信息里有文件路径和“JSON 解析失败”，退出码为 1 | R16 | ✅ |
| F7 | 配置文件写 `"provider":"deepsek"`（拼错） | 报错并列出合法值，不会静默改用 anthropic | R16 | ✅ |

## SSE 流式

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| S1 | 用 deepseek 和 openai 各发一条消息，查看 mock 收到的请求体 | 都包含 `"stream":true` | R12 | ✅ |
| S2 | mock 每 200ms 推送一个 `data:` 块，用 expect 中途抓取屏幕 | 回复完成前屏幕上已经显示了部分文字（逐块出字，不是最后一次性显示） | R12 | ✅ |
| S3 | 在 `src/` 里搜索 `chat.completions.create` 和 `messages.create` | 只有带 `stream: true` 的调用，或 `.stream()` 调用 | R12 | ✅ |

## Mock 服务验收（不产生费用，`LICODING_BASE_URL` 指向本地 mock）

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| C6 | 发一条消息，查看 mock 打印的请求体 | 包含 `"thinking":{"type":"enabled"}`、`"reasoning_effort":"high"`、`"model":"deepseek-flash"`；system 是第一条消息 | R3 R4 R11 | ✅ |
| C7 | 同上，查看界面 | 先出现暗色思维链，回复完成后折叠成 `✻ 已思考 N 字`，然后显示正文和 `tokens: in X (cache hit Y) · out Z` | R5 R8 | ✅ |
| C8 | 分别设置 `LICODING_THINKING=off`、`LICODING_EFFORT=xhigh`、`LICODING_EFFORT=medium` | 请求体分别为 `"thinking":{"type":"disabled"}` 且不带 `reasoning_effort`、`"reasoning_effort":"max"`、`"reasoning_effort":"high"` | R3 R4 | ✅ |
| C8b | 连发两条消息，查看第二次的请求体 | `messages` 依次为 system、user1、assistant1（只含 content）、user2 | R6 | ✅ |
| C8c | mock 返回很慢的流时按 Esc | 显示“已中断。”，已经生成的思考内容折叠成一行，之后还能继续输入 | R9 | ✅ |
| C8d | mock 返回 401 | 显示红色错误，程序不退出 | R9 | ✅ |

## 真实 API 验收（⏸ 等用户把 Key 填进 `~/.licoding/config.json` 后再执行，费用约几分钱）

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| C9 | 问“9.11 和 9.8 哪个大？” | 出现思考过程，然后给出正确答案 | R1 R5 | ⏸ 待填 Key |
| C10 | 接着问“我上一个问题问的是什么？” | 能正确复述上一个问题 | R6 | ⏸ 待填 Key |
| C11 | 第二轮的 token 统计 | `cache hit` 大于 0（前缀命中缓存）。如果是 0，记录下来，不算失败 | R8 | ⏸ 待填 Key |

## 回归

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| C12 | `LICODING_PROVIDER=openai` 指向 mock 时发一条消息 | 正常输出；请求体里**没有** `thinking` 和 `reasoning_effort` | R10 | ✅ |
| C13 | 默认 anthropic 用假 key 启动，发一条消息 | 横幅正常，显示 401 错误，和改动前一致 | R10 | ✅ |
| C14 | `/help`、`/clear`、`/exit` | 和改动前一致 | R10 | ✅ |
| C15 | 检查 `/clear` 后的历史 | 第二轮请求体中只有 system 和新的 user 消息 | — | ✅ |

## 验收记录（2026-12-02）

- 自动化：expect 驱动伪终端 + 本地 mock（scripts/mock-deepseek.mjs）。请求体从 mock 日志逐字段核对
- 通过 **25 / 28** 项；C9–C11 等用户把 DeepSeek Key 填进 `~/.licoding/config.json` 后执行
- **验收中发现并修复的 bug**：OpenAI SDK 在 AbortSignal 中断时**静默结束**流迭代而不是抛异常（`openai/core/streaming.js:136-139`），导致按 Esc 后半截回复被当作完成写进历史，“已中断”提示也不显示。修复：`openai-compat.ts` 在流循环结束后检查 `req.signal.aborted`。回归：C8c 已通过，并确认中断后下一轮请求只含 system 和新的 user 消息
- 测试脚本问题（不是产品 bug）：Ink 会在 `●` 和正文之间插入颜色控制码，S2 的匹配串改为纯正文
