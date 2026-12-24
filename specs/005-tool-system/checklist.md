# Checklist 005：工具系统与 Agent 循环

## 静态检查与回归

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| C1 | typecheck、build | 0 错误 | — | ✅ |
| C2 | check-conversation / check-stream-buffer / check-session-log | 全部通过（check-conversation 中“遇到 tool 抛错”这一项按新规则改写） | — | ✅ |
| C3 | check-render.sh（加上工具场景） | 全部通过 | R20 | ✅ |

## 工具框架（check-tools.ts）

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| F1 | 用 `defineTool` 定义一个测试工具并注册 | `list()` 里有它；`definitions()` 里有 name、description 和 JSON Schema（每个参数都有 description） | R1 R3 R4 | ✅ |
| F2 | 注册两个同名工具 | 抛错 | R2 | ✅ |
| F3 | 注册顺序 A、B、C | `list()` 和 `definitions()` 的顺序都是 A、B、C；多次调用结果完全一样 | R2 | ✅ |
| F4 | 传入不合法的参数（缺字段、类型错） | 返回错误结果，说明哪个字段有什么问题；不抛异常 | R5 | ✅ |
| F5 | execute 内部抛异常 | 返回错误结果，包含异常信息 | R5 | ✅ |
| F6 | 返回 100,000 字符 | 截断到 30,000 字符，末尾注明原长度 | R6 | ✅ |
| F7 | 调用未注册的工具名 | 错误结果里列出可用的工具 | R7 | ✅ |
| F9 | 工具的 9 个属性：用 `defineTool` 定义时少一个必填属性（如缺 category） | 类型检查报错 | R1 | ✅ |
| F10 | 校验顺序：格式不合法 → 不调用 validateFn；validateFn 返回错误 → 不请求确认、不执行 | 用计数器验证 validateFn / confirm / executeFn 的调用次数 | R5a | ✅ |
| F11 | concurrencySafe 是函数时，按输入求值（Bash `ls -la` → true，`rm x` → false，`ls; rm x` → false，`cat a > b` → false） | 符合 | R9 Q8 | ✅ |
| F12 | `/tools` | 按 file / search / shell 三组列出 6 个工具，以及只读、破坏性、可并发属性 | R23a | ✅ |
| F8 | 新增工具的成本：写一个最小的新工具 | 只需要新建 1 个文件 + 注册 1 行，不用改其他文件 | R1 | ✅ |

## 六个工具（check-tools.ts，在临时目录里运行）

| # | 操作 | 预期结果 | 结果 |
|---|---|---|---|
| T-R1 | ReadFile 一个 5 行的文件 | 带行号的 5 行 | ✅ |
| T-R2 | ReadFile 加 offset=2、limit=2 | 只返回第 2、3 行，行号正确 | ✅ |
| T-R3 | ReadFile 不存在的文件 / 目录 / 二进制文件 | 分别返回对应的错误 | ✅ |
| T-W1 | WriteFile 到 `a/b/c.txt`（目录不存在） | 自动创建目录，内容一致，返回字节数 | ✅ |
| T-W2 | WriteFile 到工作目录以外（如 `/tmp/x`） | 返回错误（Q2） | ✅ |
| T-E1 | EditFile：old_string 出现 1 次 | 替换成功 | ✅ |
| T-E2 | EditFile：出现 0 次 / 出现 3 次 | 错误结果，说明出现了几次 | ✅ |
| T-E3 | EditFile：出现 3 次，并且 replace_all=true | 3 处都被替换 | ✅ |
| T-B1 | Bash `echo hi; echo err >&2; exit 3` | 输出包含 hi 和 err，退出码 3，isError=true | ✅ |
| T-B2 | Bash `sleep 5`，timeout_ms=500 | 大约 0.5 秒返回超时错误，进程被结束 | ✅ |
| T-B3 | Bash `sleep 5`，0.3 秒后 abort | 大约 0.3 秒返回中断错误；`sleep` 进程已经不存在 | ✅ |
| T-B4 | Bash `pwd` | 输出等于工作目录 | ✅ |
| T-G1 | Glob `**/*.ts`（目录里有 node_modules） | 不包含 node_modules 里的文件；按修改时间倒序 | ✅ |
| T-G2 | Grep `TODO`，files 模式 / content 模式 | files 模式返回文件列表；content 模式返回 `文件:行号:内容` | ✅ |
| T-G3 | Grep 加 ignore_case、glob 过滤；目录里有二进制文件 | 结果正确，二进制文件被跳过 | ✅ |
| T-G4 | Grep 传入不合法的正则 | 返回错误结果 | ✅ |

## Agent 循环（check-agent-loop.ts，假 Provider）

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| A1 | 模型调用 1 次 ReadFile，然后回答 | 2 次请求；第 2 次请求的 messages 依次为 user、assistant(toolCalls)、tool；最终 complete | R8 | ✅ |
| A2 | 一次回复里调用 [ReadFile, ReadFile, EditFile, Grep] | 分成 3 组：两个 ReadFile **并发**（执行时间重叠）→ EditFile → Grep；第 2 次请求里 4 条结果**按原顺序**紧跟在 assistant 后面 | R9 | ✅ |
| A2b | 并发组里一个成功、一个抛异常 | 两条结果都在，顺序正确；失败的那条 isError=true | R9 R5 | ✅ |
| A3 | 模型连续调用 30 次 | 第 25 次之后停止，状态为 error、kind 为 tool_limit | R10 | ✅ |
| A4 | 工具参数 JSON 解析失败 | 返回错误结果，循环继续，模型重试后成功 | R11 | ✅ |
| A5 | max_tokens 截断，并且有 tool_use | 工具没有被执行；结果是“参数被截断”的错误 | R12 | ✅ |
| A6 | 3 个调用中，第 2 个执行时按 Esc | 第 1 个有正常结果；第 2、3 个是“已被用户中断”；状态为 error(aborted) | R13 | ✅ |
| A7 | A6 之后再提问 | 请求历史里包含第 1 个调用和它的结果，以及第 2、3 个的中断结果；tool_use 和结果的数量一致 | R14 | ✅ |
| A8 | 事件顺序 | message_start → tool_call_start → tool_exec_start → tool_exec_end → request_start → … → message_end（只有 1 次） | 4.3 | ✅ |
| A9 | 用量累计 | message_end 记录里的 usage = 各次请求之和；工具次数正确 | R23 | ✅ |
| A10 | 会话日志 | 每条 assistant(toolCalls) 和 tool 记录都在日志里，tool 记录包含完整结果 | — | ✅ |
| A11 | 确认时回答 n | 工具没有执行；结果为“用户拒绝执行”；模型收到后继续 | R9a | ✅ |
| A12 | 确认时按 Esc | 工具没有执行；本轮状态为 error(aborted)；tool_use 和结果一一对应 | R9a R13 | ✅ |
| A13 | 只读工具（ReadFile / Glob / Grep） | 不触发确认 | R9a | ✅ |
| A14 | 两个 WriteFile | 逐个确认（confirm 回调依次被调用 2 次，不同时） | R9c | ✅ |

## 协议（mock 请求体 + 纯函数检查）

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| P1 | deepseek 走 `tools` mock，看第 1 次请求 | `tools` 有 6 项，格式为 `{type:"function", function:{name, description, parameters}}`，顺序固定 | R3 R17 | ✅ |
| P2 | 第 2 次请求 | assistant 消息带 `tool_calls`，**并且带 `reasoning_content`**；后面跟着 `role:"tool"` 消息，`tool_call_id` 对应 | R15 R17 R18 | ✅ |
| P3 | mock 把 tool_calls 的 arguments 拆成碎片流式发送 | 拼接后的参数正确 | R17 | ✅ |
| P4 | Anthropic 转换纯函数：assistant(raw 含 tool_use) + 2 条 tool 结果 | 得到 1 条 assistant（原样）+ **1 条 user**，里面有 2 个 tool_result 块，tool_use_id 对应，错误结果带 `is_error: true` | R15 R16 | ✅ |
| P5 | Anthropic 工具定义转换 | `{name, description, input_schema, eager_input_streaming: true}` | R16 | ✅ |
| P6 | openai provider 的请求 | 有 tools，但**没有** `reasoning_content` 和 `thinking` | R18 | ✅ |

## 界面（伪终端 + pyte）

| # | 操作 | 预期结果 | 对应 | 结果 |
|---|---|---|---|---|
| U1 | tools mock，生成中截屏 | 左下角依次出现 `准备参数`、`ReadFile(README.md) · 执行中`、`生成中`；右侧仍然是会话 ID；每次都只占 1 行 | R20 | ✅ |
| U2 | 完成后的历史区 | 有 `⚙ ReadFile(README.md) ✓ N 行 · 0.0s` 这一行，后面是最终回答 | R21 R22 | ✅ |
| U3 | 元信息行 | 包含 `工具 1 次`，用量是两次请求之和 | R23 | ✅ |
| U4 | 4 行和 24 行终端跑 tools mock | 不重复（check-terminal.py 通过） | R20 | ✅ |
| U5 | Bash 等待确认时截屏 | 上方是完整命令的预览，状态行是 `允许执行 Bash(…)？ y 允许 / n 拒绝`，带红色 `⚠ 破坏性操作`；按 n 后历史区出现 `⊘ 已拒绝` 摘要行 | R9a R9b | ✅ |
| U6 | 确认一条 3000 字的 Bash 命令，终端 10 行 | 预览不超过高度预算；末尾注明“已省略 N 字”；check-terminal 不重复 | R9b | ✅ |
| U7 | 确认时按 y | 工具执行，状态进入“执行中” | R9a | ✅ |

## 真实 API（DeepSeek，费用约几分钱）

| # | 操作 | 预期结果 | 结果 |
|---|---|---|---|
| E1 | 在 LiCoding 项目目录下问“读一下 README.md，用三句话总结这个项目” | 模型调用 ReadFile，左下角显示阶段，最后给出总结；没有 400 错误 | ✅ |
| E1b | 让模型“在当前目录新建 hello.txt，写入 hi”，确认时按 y；再让它删除，确认时按 n | 第一次文件被创建；第二次文件仍然存在，模型说明被拒绝 | ✅ |
| E2 | 接着问“src 目录下有哪些 .ts 文件？” | 模型调用 Glob，回答正确；**这一次请求带着上一轮的 reasoning_content，没有返回 400** | ✅ |
| E3 | 读取 E1 和 E2 的会话日志 | 工具调用和结果都完整记录 | ✅ |

## 验收记录（2026-12-03）

- 结果：**63 / 63 全部通过**
- 自动化：check-tools 25/25、check-agent-loop 18/18、check-conversation 10/10、check-session-log 10/10、check-stream-buffer 10/10、typecheck:scripts 通过、check-render.sh 21/21（新增 tools 场景，4/6/10/24 行都通过）
- 真实 DeepSeek（deepseek-flash）：
  - E1：ReadFile(README.md) ✓ 192 行 → 三句话总结
  - E2：同一会话中连续调用 Glob ×2，**没有返回 400**（reasoning_content 回传生效）；输入 16,330 中有 15,616 命中缓存
  - E1b：WriteFile 按 y → hello.txt 被创建；Bash(rm) 按 n → 文件保留，模型没有重试，而是询问用户
  - E3：会话日志完整记录了 assistant(toolCalls) 和 tool 结果（含 denied 标记）

### 验收中发现并修复的问题
- **确认行被截断（U5 / U6）**：最初状态行是“允许执行 Bash(完整参数摘要)？ y 允许 / n 拒绝 ⚠ 破坏性操作”，再加上右下角的 ID，在 90 列终端里，**红色警告和按键提示被截掉了**（显示成“⚠ 破坏性…”“n 拒…”）。修复：警告放在最前面；有预览时状态行不再重复参数；确认期间不显示 ID。复测 24×90、10×90、3×90、24×50 四种尺寸，警告和按键提示都完整显示

### 与 spec 的差异（已实现方式说明）
- **validateFn 的签名**：用户给定的是 `validateFn(input)`，实现为 `validateFn(input, context)`，第二个参数可选（只含 cwd），WriteFile / EditFile 检查“是否在工作目录内”时需要它。只用 input 的工具不受影响
- **spec 4.3 的 `tool_confirm` 事件没有实现**：确认改为通过 `runTurn(..., { confirm })` 回调完成（UI 在回调里切换状态行并等待按键），效果相同，少一种事件。A8 的事件顺序里因此没有这一项
- **Bash 的 concurrencySafe 白名单**（Q8）：确认后才执行，白名单只影响相邻的只读命令能否并发

### 测试脚本本身的问题（不是产品问题）
- **expect 单行块**：`expect { "模式" {动作} timeout {…} }` 写在一行时，Tcl 会把整个花括号当作**一个字面模式**，导致确认一直没被回答，E1b 第一次运行卡住约 7 分钟；改为多行块后正常。E1/E2 那次也是同样的写法，但它们没有触发确认，结果仍然有效
- T-B3 统计残留进程时把检查命令自己也算了进去；改为在 JS 里过滤 ps 的输出
- F9 的反证文件以点开头，没有被 tsconfig 的 include 匹配到；换成普通文件名后确认会报 TS2741（缺少 category）

### 观察到的非本 spec 问题（记录，暂不处理）
- E2 中模型把 Glob 返回的 28 个文件数成了 27 个，并把 cli.tsx 列进了 .ts 清单：模型的准确性问题，工具结果是正确的
- 中英文混排的长行在 Ink 折行时，偶尔会把“、”单独留在行首：外观问题，留到 Markdown 渲染时一起处理
