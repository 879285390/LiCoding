---
name: commit
description: 检查变更并按仓库规范创建 Git 提交
tools:
  - Bash
  - ReadFile
  - Glob
  - Grep
mode: shared
history: 5
---

按照以下流程完成提交：
1. 查看当前分支和工作区状态，检查完整 diff，确认没有用户未要求提交的内容。
2. 查看项目提交规范；若没有规范，使用简洁的 Conventional Commit 标题。
3. 运行与本次变更相关的检查。发现失败先修复或向用户说明。
4. 只暂存本次任务相关文件，创建提交。
5. 汇报提交摘要和检查结果。

用户补充要求：{{input}}
