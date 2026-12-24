---
name: review
description: 审查当前代码变更中的缺陷、安全问题和回归风险
tools:
  - Bash
  - ReadFile
  - Glob
  - Grep
mode: shared
history: 5
---

审查当前未提交的代码变更：
1. 读取完整 diff 和涉及文件的必要上下文。
2. 重点寻找可复现的正确性错误、安全问题、数据丢失和兼容性回归。
3. 只报告有明确证据的问题，不给纯风格偏好；按严重程度排序，并引用 file_path:line_number。
4. 如无问题，明确说明没有发现问题，并简述尚未覆盖的风险。

用户关注点：{{input}}
