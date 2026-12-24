# Tasks 007：Markdown 渲染与中文折行

- [x] **T1** 安装 `marked`、`highlight.js`（用 Context7 确认 lexer 的 token 结构和 highlight.js 11 的 API）
- [x] **T2** `markdown/wrap.ts`：带样式片段的折行（避头尾、英文单词不切开、超长串硬切、ANSI 正确关闭和重开）
- [x] **T3** `markdown/style.ts`（实现时合并了 theme）、`highlight.ts`：16 色主题；highlight.js 类名 → 颜色；逐行高亮（带上下文，最多 300 行）
- [x] **T4** `markdown/render.ts`：tokens → 屏幕行（R1–R10）
- [x] **T5** `markdown/blocks.ts`：流式切块（实现时改为按行固定，表格整块、代码逐行；见 checklist 验收记录）
- [x] **T6** `scripts/check-markdown.ts`
- [x] **T7** App：用切块代替 splitCommittable；沿用 `assistant-line` 条目并增加 `preWrapped`（已折好的行只截断不折行）；动态区尾部改用新的折行；保留 spec 003 的高度预算
- [x] **T8** 配置：`markdown` 开关和 `LICODING_MARKDOWN`
- [x] **T9** mock 新增 `MOCK_MODE=markdown`；check-render.sh 增加 markdown 场景；pyte 统计行首标点
- [x] **T10** README
- [x] **T11** 按 checklist 验收（包括真实 DeepSeek 问一个带代码的问题）
