---
description: 核对或更新 price-card.csv、厂商覆盖配置与来源证据时，遵循 rules/ 目录下的价卡更新 Rule
globs:
  - "price-card.csv"
  - "config/coverage.json"
  - "config/probe-sources.json"
alwaysApply: false
---

修改 `price-card.csv`、来源配置或官方解析器之前，完整阅读并执行仓库 `rules/` 目录下的 [价卡更新_rule.md](../../rules/价卡更新_rule.md)（原地更新 SOP、来源登记、四级证据决策与异常分支）以及 [价卡格式_rule.md](../../rules/价卡格式_rule.md)。来源 URL 与解析方式从 `config/coverage.json` 和 `config/probe-sources.json` 获取，不依赖仓外项目。

改完必须依次跑通：`node scripts/format-csv.mjs`、`node scripts/validate.mjs`、`node --test tests/*.test.mjs`、`node scripts/probe.mjs --check`。探针只读，绝不自动改写 CSV；未经授权不修改仓外项目。
