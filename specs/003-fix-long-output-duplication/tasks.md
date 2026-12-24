# Tasks 003：修复流式输出重复

- [x] **T1** `npm install string-width`，改为直接依赖
- [x] **T2** mock 新增 `real` / `long` / `longpara` 模式；新建 `scripts/check-terminal.py` 和 `scripts/check-render.sh`
- [x] **T3** **修复前基线**：用 check-render.sh 跑一遍当前代码，保存结果表（确认测试能复现 bug）
- [x] **T4** 新建 `src/ui/streamBuffer.ts`：`splitCommittable` / `tailRows` / `layoutBudget`
- [x] **T5** 新建 `scripts/check-stream-buffer.ts` 并通过
- [x] **T6** `MessageView.tsx`：`assistant-line` 条目、`contentShown`、思考预览接收截好的行
- [x] **T7** `PromptInput.tsx`：无边框模式
- [x] **T8** `App.tsx`：按行固定、高度预算、监听 resize、50ms 合并 token 更新、message_end 时只推入剩余部分
- [x] **T9** 计时器改为 1 秒刷新，并同步修改 spec 002 的 R14
- [x] **T10** README：渲染回归测试的说明
- [x] **T11** 按 `checklist.md` 验收
