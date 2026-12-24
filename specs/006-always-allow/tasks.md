# Tasks 006：总是允许

- [x] **T1** 工具属性增加可选的 `permissionKey(input) => { key, label } | null`；Bash 和 WriteFile 实现（Bash 前缀提取 + 组合符号 + 高危名单；WriteFile 判断目标文件是否已存在）
- [x] **T2** `src/core/permissions.ts`：PermissionStore（add / revoke / clear / list / match）+ 持久化（按项目真实路径分组、600 权限、写前重读合并、临时文件改名替换、损坏时不覆盖并降级为只在本次运行有效）
- [x] **T3** `scripts/check-permissions.ts`
- [x] **T4** Agent：③ 确认前先查 store；ConfirmRequest 增加 `alwaysAllow`；ConfirmDecision 增加 `"always"`；ToolRecord 增加 `autoAllowedBy`；日志事件
- [x] **T5** `check-agent-loop.ts` 增加总是允许的场景
- [x] **T6** 界面：确认行的 a 选项和窄终端省略策略；按 a 后的规则提示行；摘要行的“已自动允许”；执行中状态行显示规则
- [x] **T7** `/permissions` 命令（列表、revoke、clear）
- [x] **T8** cli：启动时加载当前项目的规则，传给 Agent；横幅下提示已加载的规则数；损坏时提示
- [x] **T9** README
- [x] **T10** 按 checklist 验收
