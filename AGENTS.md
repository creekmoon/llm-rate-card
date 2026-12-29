# AGENTS.md

本仓库是 `llm-rate-card`：一个只交付固定 28 列 `price-card.csv` 的公共大模型价卡仓库。

## Agent 入口

在仓库根目录收到“全量更新价卡”“只更新某厂商/产品”“新增某模型”“修复官方来源解析”等任务时：

1. 完整阅读并遵守 [`rules/价卡更新_rule.md`](./rules/价卡更新_rule.md)，按其中的来源登记、原地更新 SOP、证据决策树和异常分支执行。
2. 阅读 [`rules/价卡格式_rule.md`](./rules/价卡格式_rule.md)，确认固定列契约、价格模式、`aliases`、长上下文、生命周期与版本规则。
3. 从 [`config/coverage.json`](./config/coverage.json) 获取厂商官方定价页、生命周期页、产品来源和解析方式；从 [`config/probe-sources.json`](./config/probe-sources.json) 获取辅助参考源。不要依赖仓外项目、私有路径或历史会话提供来源。
4. 先查看 `git status --short`，保护已有修改；只处理用户指定范围，未指定时才做全量核查。

日常更新只依赖仓内数据、规则与公开来源，不依赖外部项目、迁移档案或历史会话。

## 仓库边界

- **唯一权威数据**：`price-card.csv` 是唯一对外数据产物。不要新增 JSON 版价卡、公共 SDK、公共匹配器、费用计算器或 npm 包。
- **不修改仓外项目**：未经用户明确授权，不修改当前仓库以外的任何文件，不替消费方决定匹配、兜底或计费策略。
- **不写入私有数据**：不要提交用量 CSV、会话记录、API Key、Cookie、凭据、本机绝对路径或临时抓取缓存。
- **探针只读**：`scripts/probe.mjs` 绝不自动改写 `price-card.csv` 或 `config/*.json`；临时输出只写 `.probe-cache/`。
- **证据诚实**：`source_url` 只能写本次实际打开并读到内容的公开 URL；`checked_at` 只能写真实核对日期。参考源只作线索或严格筛选后的第一方历史证据，不能批量覆盖当前官方价。
- **发布权限**：是否 commit、手动打 tag、推送远端或手动创建 Release 由用户明确决定。工作流配置获批准后，推送到 `main` 触发的 `release.yml` 自动发布对应 `card_revision` 属于既定发布机制；Agent 不得手动改标签或覆盖已发布 Release。

## 修改后必跑验证

在仓库根目录依次执行并确保退出码全部为 0：

```bash
node scripts/format-csv.mjs
node scripts/validate.mjs
node --test tests/*.test.mjs
node scripts/probe.mjs --check
```

若修改了来源配置、解析器、校验或探针逻辑，必须同步更新来源一致性检查和相关测试。不要为了让错误消失而放宽 `rules/价卡格式_rule.md` 或删除基线覆盖厂商。真实官方调价、档位或匹配键变化时，应按同一证据同步更新受影响金样并保持断言强度；不得删除、批量放宽或凭空改写金样。

CSV 内容变化时更新 `card_revision`，并在 `CHANGELOG.md` 记录修订号、旧值→新值、证据和未解决缺口。只改文档、配置或脚本且 CSV 字节不变时，不推进价卡修订号，并核对 `git diff -- price-card.csv` 为空。
