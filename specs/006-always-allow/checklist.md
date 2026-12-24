# Checklist 006：总是允许

## 匹配规则（check-permissions.ts）

| # | 输入 | 预期 | 对应 | 结果 |
|---|---|---|---|---|
| K1 | `npm test` / `npm test -- --watch` | 规则都是 `Bash(npm test)` | 4.1 | ✅ |
| K2 | `git status -s` / `git log --oneline` | `Bash(git status)` / `Bash(git log)` | 4.1 | ✅ |
| K3 | `npm run build` / `pnpm run lint` | `Bash(npm run build)` / `Bash(pnpm run lint)` | 4.1 | ✅ |
| K4 | `ls ./src` | `Bash(ls ./src)`（ls 不是子命令工具，按完整命令） | 4.1 v3 | ✅ |
| K12 | `python a.py`；`echo one`；`npx foo` | 分别得到完整命令的规则；规则 `Bash(python a.py)` **不匹配** `python -c "x"`、`python b.py`；`Bash(bash x.sh)` 不匹配 `bash -c 'rm -rf ~'` | 4.1 v3 | ✅ |
| K13 | `npm -v`（子命令位置是选项） | 按完整命令 `Bash(npm -v)` | 4.1 v3 | ✅ |
| K5 | `npm test; rm -rf .`、`cat a > b`、`echo $(whoami)`、`a && b` | 不提供 a（null） | R5 | ✅ |
| K6 | `rm x`、`sudo ls`、`git push`、`git reset --hard`、`curl x` | 不提供 a（null） | R5 Q5 | ✅ |
| K7 | 已有规则 `Bash(npm test)`，调用 `npm test; rm x` | 不匹配（需要确认） | 4.1 | ✅ |
| K8 | 已有规则 `Bash(npm test)`，调用 `npm testing` | 不匹配（前缀按词比较，不按字符） | 4.1 | ✅ |
| K9 | WriteFile 写入不存在的文件 / 已存在的文件 | `WriteFile(新建文件)` / null | Q6 | ✅ |
| K10 | EditFile 任意文件 | `EditFile(*)` | 4.1 | ✅ |
| K11 | 撤销第 2 条后 list；clear 后 list | 编号连续；为空 | R6 | ✅ |

## Agent（check-agent-loop.ts）

| # | 操作 | 预期 | 对应 | 结果 |
|---|---|---|---|---|
| G1 | 第一次 `npm test` 回答 always，第二次 `npm test -- -u` | 第二次没有调用 confirm，直接执行；记录带 autoAllowedBy | R2 R8 | ✅ |
| G2 | 有规则 `Bash(npm test)` 时调用 `npm run build` | 仍然调用 confirm | R2 | ✅ |
| G3 | 有规则 `EditFile(*)` 时，编辑工作目录以外的文件 | validateFn 拒绝，不执行（规则不能绕过校验） | R3 | ✅ |
| G4 | 撤销规则后再调用 | 恢复确认 | R6 | ✅ |
| G5 | 不提供 a 的调用 | ConfirmRequest.alwaysAllow 为 null | R5 | ✅ |
| G6 | `/clear` 之后 | 规则仍然有效 | R7 Q3 | ✅ |
| G7 | 会话日志 | 有 permission_rule_added；自动允许的 tool 记录带 autoAllowedBy | R8 | ✅ |

## 界面（伪终端）

| # | 操作 | 预期 | 对应 | 结果 |
|---|---|---|---|---|
| U1 | 确认 `npm test` | 确认行包含 `a 总是允许 npm test` | R1 | ✅ |
| U2 | 按 a | 历史区出现“已添加规则：Bash(npm test)（对本项目长期有效…）”；命令被执行 | R2 R12 | ✅ |
| U3 | 第二次 `npm test` | 没有出现确认行；摘要行带“（已自动允许）” | R4 | ✅ |
| U4 | 确认 `rm x` | 确认行**没有** a 选项 | R5 | ✅ |
| U5 | 40 列终端确认 `npm test` | `y` 和 `n` 都可见；规则说明被省略 | 4.3 | ✅ |
| U6 | `/permissions`、`/permissions revoke 1`、`/permissions clear` | 输出正确；撤销后再次调用会重新确认 | R6 | ✅ |
| U7 | check-render.sh | 全部通过 | — | ✅ |

## 持久化

| # | 操作 | 预期 | 对应 | 结果 |
|---|---|---|---|---|
| P1 | 按 a 添加 `Bash(npm test)`，退出，重新启动，再执行 `npm test` | 不需要确认，摘要带“（已自动允许）” | R7 | ✅ |
| P2 | 在另一个目录启动，执行 `npm test` | 需要确认（规则只对原项目生效） | R7 | ✅ |
| P3 | 通过软链接进入同一个项目 | 规则生效（按真实路径匹配） | 4.4 | ✅ |
| P4 | `stat` 规则文件 | `-rw-------`，所在目录 `drwx------` | R10 | ✅ |
| P5 | 启动时当前项目有 2 条规则 | 横幅下面显示“已加载 2 条总是允许规则”；没有规则时不显示 | R11 | ✅ |
| P6 | `/permissions revoke 1` 后重启 | 那条规则不再生效 | R13 | ✅ |
| P7 | `/permissions clear` | 只清空当前项目，其他项目的规则保留在文件里 | R13 | ✅ |
| P8 | 把规则文件改成非法 JSON 后启动 | 提示一次“规则文件损坏，已忽略”；所有调用都要确认；文件内容**没有被改动**；按 a 时提示规则只在本次运行有效 | R14 | ✅ |
| P9 | 两个进程交替添加规则（各 20 条） | 文件里最终有 40 条，一条不少；任何时候读到的文件都是合法 JSON | R15 | ✅ |
| P10 | `/permissions` 的输出 | 每条规则显示创建时间和会话 ID | R16 | ✅ |
| P11 | 规则文件里出现未知的规则键（如手动写了 `Foo(*)`） | 忽略这一条，不影响其他规则，不崩溃 | R14 | ✅ |

## 验收记录（2026-12-04）

- 结果：**38 / 38 全部通过**
- 自动化：check-permissions 20/20、check-agent-loop 23/23（新增 G1–G7）、其余单元检查不变、typecheck:scripts 通过、check-render.sh 21/21
- 伪终端（mock + pyte）：U1–U6、P1/P2/P5/P8/P10 逐项实测；U5 在 40 列下确认行为 `? ⚠ 破坏性操作 y 允许 / a / n 拒绝`

### 实现中发现的 spec 问题（已修正，spec 升为 v3，**待用户确认**）
- v2 的 Bash 前缀规则有**安全漏洞**：`python a.py` 的参数含 `.`，不被当作子命令 → 规则 `Bash(python)` → 之后 `python -c "任意代码"` 被自动执行（`bash x.sh` / `node x.js` 同理，且不含组合符号，R5 的保护拦不住）
- 修正：只有子命令工具白名单按前缀匹配，其他命令按完整命令精确匹配。修正后只会更严格。K12 专门验证 `python -c`、`bash -c 'rm -rf ~'`、`node -e` 都不会被已有规则放行

### 测试过程中的问题（不是产品问题）
- 第一次端到端（Run3）中，撤销规则后的第三问超时，随后一连串“复现”都指向“工具对话 + 斜杠命令后输入失效 / 消息不显示”。逐步排查后确认**都是测试脚本的问题**：expect 在 `sleep` 期间不读取程序输出，导致标记位置和超时判断不可靠；其中一次是只截取了输出的前 400 个字符。会话日志证明那一轮实际正常执行；改为全程 `expect -timeout` 持续读取后，同样的顺序（按 a → 自动允许 → 撤销 → 再问）表现正确
- 教训：伪终端测试一律用 `expect -timeout` 等待，不用 `sleep`；expect 块必须写成多行（单行会被当作一个字面模式）
- 清理测试文件时使用了由变量拼出的 `rm -f` 路径，被安全检查拦截；改为用空规则文件覆盖，不再删除
