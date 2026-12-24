# Spec 006：“总是允许”——同一类调用不再重复确认

- 状态：**已实现并验收（第 3 版，v3 的规则修正待用户确认）**
- 变更记录：
  - v3（实现中发现）：v2 的 Bash 前缀规则存在**安全漏洞**——`python a.py`（参数含 `.`，不算子命令）得到规则 `Bash(python)`，之后 `python -c "任意代码"` 会被自动执行；`bash x.sh` / `node x.js` 同理（这些命令不含组合符号，R5 的保护拦不住）。修正：**只有子命令工具白名单里的命令按前缀匹配，其他命令一律按完整命令精确匹配**（4.1）。修正后只会更严格（更多确认），不会放宽任何权限。待用户确认
  - v2：用户确定 Q2 = **规则长期有效**（写进文件，重启后仍然生效）。新增 4.4 持久化设计和需求 R10–R16；R7 改为“按项目长期有效”；Q1、Q3–Q6 按建议采纳；新增 Q7（规则存在哪里、对哪个范围生效）
- 前置：spec 005（执行前确认）

## 1. 背景与目标

spec 005 要求 WriteFile / EditFile / Bash 每次执行前都确认。实际使用时，模型改一个功能可能连续编辑十几次，或者反复运行 `npm test`，每次都按 y 很繁琐，久了也容易不看内容就按 y，确认就失去了意义。

**目标**：确认时多一个选项“总是允许这一类调用”。之后同一类调用自动执行，不再询问，但仍然在界面上留下记录。

## 2. 范围

### 做
- 确认时新增 `a` 键：总是允许，规则**写进文件长期有效**，只对当前项目生效（见 4.4）
- 定义“同一类调用”的匹配规则（见 4.1）
- 自动允许的调用在历史区标出 `(已自动允许)`，状态行短暂显示命中的规则
- `/permissions` 命令：列出已经生效的规则，可以撤销
- 规则的创建、撤销、命中都写进会话日志

### 不做
- 在界面以外批量导入规则（规则文件是可读的 JSON，需要时可以手动编辑，但这次不提供导入命令）
- “总是拒绝”：拒绝之后模型会换方案，总是拒绝的场景很少

## 3. 需求

| # | 需求 |
|---|---|
| R1 | 确认行变为：`? 允许执行 Bash？ y 允许 / a 总是允许 npm test / n 拒绝`。`a` 后面直接写出**这条规则会匹配什么**，让你知道自己在授权什么 |
| R2 | 按 `a`：执行这次调用，并新增一条规则；之后匹配这条规则的调用**跳过确认**直接执行 |
| R3 | 匹配规则的调用仍然会走 ① 格式校验 → ② validateFn（比如“只能写工作目录以内”），**只跳过 ③ 确认**。规则不能绕过安全校验 |
| R4 | 自动允许的调用，历史区摘要行显示为 `⚙ Bash(npm test) ✓ 退出码 0 · 3.2s（已自动允许）`；执行期间，状态行显示 `⚙ Bash(npm test) · 执行中 · 规则：Bash(npm test)` |
| R5 | 有些调用**不提供 `a` 选项**，只能逐次确认（见 4.1 的“不可总是允许”）。这时确认行保持 `y 允许 / n 拒绝` |
| R6 | `/permissions`：列出当前所有规则（编号、规则、创建时间、已自动允许次数）；`/permissions revoke 2` 撤销第 2 条；`/permissions clear` 全部撤销 |
| R7 | 规则**按项目长期有效**：写进文件，重启 LiCoding 后仍然生效；只对创建它的项目（工作目录）生效，换一个目录启动不受影响。`/clear` 开启新会话时也保留（见 Q3） |
| R10 | 规则文件：`~/.licoding/permissions.json`（见 Q7），按项目的绝对路径分组存放；权限 600，所在目录 700 |
| R11 | **启动时让你知道有哪些规则在生效**：当前项目有规则时，横幅下面显示一行 `已加载 3 条总是允许规则（/permissions 查看或撤销）`。长期规则最大的风险是“忘了自己授权过”，所以每次启动都要提醒 |
| R12 | 按 a 时的提示改为：`✓ 已添加规则：Bash(npm test)（对本项目长期有效，/permissions 查看或撤销）` |
| R13 | `/permissions revoke`、`/permissions clear` 立即写回文件；`clear` 只清空**当前项目**的规则 |
| R14 | 规则文件损坏（不是合法 JSON、字段不对）时：**不启用任何规则**（全部逐次确认），界面提示一次“规则文件损坏，已忽略：<路径>”，并且**不覆盖**这个文件（留给你检查）；之后再按 a 时，提示“规则文件损坏，规则只在本次运行中有效” |
| R15 | 同时开着两个 LiCoding 时，各自添加的规则都不能丢：写入前重新读取文件，合并后再写回（写入方式：先写临时文件，再改名替换，避免写到一半时被读到） |
| R16 | 每条规则记录创建时间和创建它的会话 ID，`/permissions` 里显示，方便追查“这条规则是哪次加的” |
| R8 | 会话日志新增事件：`permission_rule_added`、`permission_rule_revoked`；被自动允许的 tool 记录带 `autoAllowedBy: "<规则>"` |
| R9 | 匹配逻辑是纯函数，可以单独做单元检查 |

## 4. 设计

### 4.1 “同一类调用”怎么定义

| 工具 | 规则粒度 | 例子 | 不提供 `a`（只能逐次确认）的情况 |
|---|---|---|---|
| **EditFile** | 工具级：本次运行中，工作目录内的所有编辑 | `EditFile(*)` | — |
| **WriteFile** | 工具级，但**只覆盖新建文件**：覆盖已有文件仍然需要确认 | `WriteFile(新建文件)` | 目标文件已存在（覆盖属于破坏性操作） |
| **Bash** | **子命令工具**（白名单：`git npm pnpm yarn bun deno cargo go docker kubectl make pip pip3 uv poetry brew gradle mvn dotnet swift`）：按**前缀**——第一个词 + 子命令（不以 `-` 开头、不含 `/` 和 `.`）；`npm run` / `pnpm run` / `yarn run` 再带上脚本名。子命令位置不是子命令（如 `npm -v`）时按完整命令。<br>**其他命令**（包括 `python`、`node`、`bash`、`sh`、`npx`、`echo`、`ls` 等）：按**完整命令精确匹配** | `npm test` → `Bash(npm test)`；`git status -s` → `Bash(git status)`；`npm run build` → `Bash(npm run build)`；`python a.py` → `Bash(python a.py)`（只放行这一条命令） | ① 命令里有 `; & \| > < \` $(` 等组合符号；② 前缀属于高危命令：`rm`、`mv`、`dd`、`chmod`、`chown`、`sudo`、`git push`、`git reset`、`git clean`、`curl`、`wget` |

**Bash 匹配的含义**：规则 `Bash(npm test)` 匹配 `npm test`、`npm test -- --watch`，**不匹配** `npm test; rm -rf .`（含组合符号的命令一律不匹配任何规则，必须确认）。规则 `Bash(python a.py)` 只匹配 `python a.py` 本身（多个空格视为一个）。

**为什么不对所有命令按前缀匹配**：解释器类命令的“第一个词”无法区分安全与否——允许过 `python a.py` 不代表允许 `python -c "任意代码"`。只有 git / npm 这类“第一个词 + 子命令”有明确语义的工具，前缀才代表同一类操作。

新增工具时，在工具属性里可选地提供 `permissionKey(input) => string | null`：返回规则键，或者返回 null 表示“这次调用不提供总是允许”。不提供时默认按工具名（工具级）。这是 spec 005 那 9 个属性之外新增的一个**可选**属性，见 Q4。

### 4.2 模块

```
src/core/permissions.ts
  class PermissionStore
    add(rule) / revoke(index) / clear() / list()
    match(tool, input) → Rule | null      // 纯函数：按 tool.permissionKey 计算键后查找
  permissionKeyFor(tool, input) → { key, label } | null   // null：不提供 a
```

- Agent 在 ③ 确认之前查 `PermissionStore.match()`：命中则跳过确认；没命中则调用 `confirm`，确认请求里带上 `alwaysAllow: { key, label } | null`
- `ConfirmDecision` 增加 `"always"`：Agent 收到后执行，并调用 `store.add()`
- PermissionStore 由 cli 创建，启动时从文件加载**当前项目**的规则，传给 Agent；`/clear` 换会话时不重建

### 4.3 界面

- 确认行：`? ⚠ 破坏性操作 允许执行 Bash？ y 允许 / a 总是允许 npm test / n 拒绝`
  - 终端太窄时，从右往左依次省略：规则说明 → `a` 选项的文字（保留 `a`）；**y / n 一定可见**
- 历史区的规则提示（按 a 时写一行）：`✓ 已添加规则：Bash(npm test)（本次运行有效，/permissions 查看）`
- 自动允许的摘要行末尾加 `（已自动允许）`，暗色

### 4.4 持久化

文件格式（`~/.licoding/permissions.json`）：

```json
{
  "version": 1,
  "projects": {
    "/Users/linyunqing/LiCoding": [
      { "key": "Bash(npm test)", "createdAt": "2026-12-03T10:00:00.000Z", "conversationId": "conv_8d21e0aa" },
      { "key": "EditFile(*)", "createdAt": "2026-12-03T10:05:00.000Z", "conversationId": "conv_8d21e0aa" }
    ]
  }
}
```

- 项目用工作目录的**真实绝对路径**（`fs.realpathSync`）作为键，避免通过软链接打开同一个项目时被当成两个项目
- “已自动允许次数”只在本次运行中统计，不写进文件（避免每次调用都写文件）
- 测试时，规则文件放在 `LICODING_CONFIG` 所在目录下（和 spec 004 的会话日志一样），不会碰到真实文件

## 5. 测试计划

- `scripts/check-permissions.ts`：前缀提取、组合符号、高危命令、WriteFile 新建/覆盖、规则匹配、撤销、R3（命中规则仍然执行 validateFn）
- `check-agent-loop.ts` 增加：按 a 后第二次相同调用不再调用 confirm；不同前缀仍然确认；撤销后恢复确认
- 伪终端：确认行显示 a 选项；按 a → 第二次自动执行，摘要带“已自动允许”；`/permissions` 列表与撤销；窄终端下 y / n 可见
- 持久化：重启后规则仍然生效；换目录启动不生效；文件损坏；两个进程同时写入；权限 600
- 回归：check-render 和全部单元检查

## 6. 待决问题

| # | 问题 | 建议 |
|---|---|---|
| Q1 | Bash 的规则按“命令前缀”匹配（见 4.1），可以吗？ | ✅ 按建议采纳 |
| Q2 | 规则只在本次运行有效，还是要写进文件长期保存？ | ✅ 用户确定：**长期有效**（见 R7、R10–R16、4.4） |
| Q3 | `/clear` 开新会话时，规则保留还是清空？ | ✅ 按建议采纳：保留 |
| Q4 | 工具属性新增一个可选的 `permissionKey(input)` | ✅ 按建议采纳 |
| Q5 | 高危命令名单 | ✅ 按建议采纳：按 4.1 的名单 |
| Q6 | WriteFile 只对“新建文件”提供总是允许 | ✅ 按建议采纳 |
| Q7 | **规则存在哪里？** 方案 A：`~/.licoding/permissions.json`，按项目路径分组；方案 B：项目目录下的 `.licoding/permissions.json` | ✅ 按建议采纳：**方案 A**。放在项目目录里容易被提交进 git，团队其他人拉取代码后就“继承”了你的授权，这是安全问题；放在用户目录，只对你自己生效 |
