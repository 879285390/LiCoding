---
name: test
description: 选择并运行与当前变更相关的测试和类型检查
tools:
  - Bash
  - ReadFile
  - Glob
  - Grep
mode: shared
history: 5
---

验证当前任务：
1. 阅读项目测试脚本和 package 配置，确定适用的最小检查集合。
2. 运行相关测试和类型检查，不要运行无关或耗时很长的完整套件，除非用户要求。
3. 失败时定位原因；若由本次变更引入则修复后重跑。
4. 汇报执行的命令、通过项和失败项。

额外验证要求：{{input}}
