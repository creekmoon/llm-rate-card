---
description: 在仓库内原地核查、新增或更新 price-card.csv 时，按已登记公开来源、证据决策树、结构化差异分类与验证门禁执行
globs:
  - "price-card.csv"
  - "config/coverage.json"
  - "config/probe-sources.json"
  - "rules/价卡格式_rule.md"
  - "scripts/probe.mjs"
  - "scripts/lib/official-parsers.mjs"
alwaysApply: false
---

# 价卡更新 Rule

本文件是**给维护 Agent 执行的原地更新程序**，不是首版迁移说明，也不是供人复制的提示词。

执行语境：当前工作目录已经是 `llm-rate-card` 仓库根目录；具备 Node.js、文件编辑与公开网页读取能力。用户只需给出“全量更新”“只更新某厂商/产品”“新增某模型”等意图，不需要提供仓库路径、外部项目或额外取价规则。

## 一、适用范围与完成定义

### 1.1 适用任务

- 定期全量核查、指定厂商/产品/模型的增量核查。
- 官方调价、新型号、新收费档位、新匹配键与长上下文档维护。
- 下架、退役、自动路由、促销截止与未来调价维护。
- 官方来源登记、页面解析器、只读探针与配套测试维护。
- 新厂商、新产品或新区域来源接入。

### 1.2 不适用任务

- 修改任何仓外消费方项目，或把消费方默认价、未命中策略、套餐池和模糊匹配算法写进公共 CSV。
- 在普通更新中增删列、改列名/顺序/单位/含义；这些属于 `format_version` 主版本评审。
- 新增公共 SDK、公共匹配器、费用计算器、JSON 版价卡或 npm 发布物。
- 写入用量数据、会话、Cookie、API Key、私有路径或其他非公开信息。

### 1.3 完成定义

只有同时满足以下条件，才能报告“更新完成”：

1. 本次范围内每行都有当次实际读取的证据，或明确保留仍未过期的旧核查记录。
2. 只修改本次范围内的数据；未触碰行没有批量刷新价格、来源或 `checked_at`。
3. `price-card.csv`、来源配置、`vendorChecks` 与 `CHANGELOG.md` 按实际变化同步。
4. 第四节全部验证命令通过；未解决项已单独报告。
5. 未经用户明确授权，不 commit、手动打 tag、推送或手动发布 Release；推送到 `main` 后由 `release.yml` 按既定规则自动创建不可变 Release。

只完成抓取、只生成候选报告、只修改解析器，均不等于价卡更新完成。

## 二、核心规律与不可突破边界

**价格身份是 `product × vendor × region × model × tier`，不是裸模型名。** 同一底层模型可以在不同产品、区域和档位有不同价格。先确定价格属于哪套产品，再选择来源；不得跨产品复制价格或用厂商 API 价覆盖平台产品价。

**官方事实与消费方解释分开。** `fixed`、`same_as_input`、`unpriced` 是不同语义；`aliases` 只登记已确认的精确匹配键；长上下文只登记官方明确给出的档位或倍率。不得通过空值、0、删后缀或推测倍率补齐未知事实。

**“当前页未列出”不是“价格为 0”，也不是“可以删除”。** 当前价页偏向在售型号，旧型号需要结合次级官方页、生命周期页和严格筛选后的历史第一方证据处理。证据链全部走完仍无可读一手证据时，报告缺口，不发布未核证行。

**`card_revision` 管全表批次，`checked_at` 管单行真实核查时点。** 增量更新可以推进全表修订号，同时保留未触碰行的原核查日期；发布时全表仍必须满足新鲜度门禁。

[硬约束] 不得伪造证据或核查日期。
  违反后果：未核实价格会被消费方当作已核实价格使用，造成错价；校验器无法代替 Agent 证明页面真的被读过。
  执行要求：`source_url` 必须是本次实际打开并读到相关内容的公开 HTTPS URL；`checked_at` 是实际核对该行的日期。只有索引、搜索摘要或存档目录而没有读到正文，不算证据。
  合法处理：读取失败就保留仍未过期的旧记录或报告缺口；不得刷日期、编造 URL、凭记忆填价。

[硬约束] 探针与参考源不得自动覆盖 CSV。
  违反后果：参考源中的转售价、套餐零价、错误档位或过期值可能直接进入唯一权威数据。
  执行要求：`scripts/probe.mjs` 只读；LiteLLM/models.dev 只作变化线索、新型号候选和严格筛选后的历史证据。落数前必须完成第三节的证据裁决。
  合法处理：若希望提高自动化，先增强“候选事实生成 + 差异报告”和测试，不增加无人工/Agent 裁决的自动写价功能。

[硬约束] 不得通过放宽契约、删除基线厂商或修改金样来掩盖失败。
  违反后果：错误 CSV、悬空引用或缺失覆盖会被误判为可发布。
  合法处理：若新合法数据与校验器冲突，先证明 `rules/价卡格式_rule.md` 与实现不一致，再同步修改契约、实现和正反向测试。若真实官方调价、档位或匹配键变化使金样预期过期，必须在同一变更中按证据更新受影响断言、保持同等断言强度并记录原因；不得删除断言、批量放宽或只改期望来让错误消失。

## 三、来源登记与证据裁决

### 3.1 来源登记是唯一取价入口

[推荐] 先读取 `config/coverage.json` 与 `config/probe-sources.json`，再按 `product` 选择来源；不要先依赖搜索引擎猜官方页面。
  背后规律：把 URL、适用产品、获取方式和解析器登记在一起，后续 Agent 才能重复执行同一更新程序，并在官网迁移时只修改明确的位置。
  何时可偏离：登记来源失效时，可以先沿官方重定向或官方索引寻找替代页；确认新来源后必须同步配置、本表和测试，不能只在本轮临时换 URL。
  参考实现：`config/coverage.json`、`scripts/probe.mjs`、`tests/maintenance-docs.test.mjs`。

`sourceId` 是维护期稳定标识，不进入 CSV。覆盖配置使用 `schema: 2`；`fetchMode/parser` 必须属于校验器中已有真实实现的登记集合，未知执行器会直接失败，不能静默当成“零型号”。生命周期字段固定为 `lifecycleSources`，不要另写 `lifecyclePages`。下表是 Agent 速查；配置与下表必须一致，发现不一致先修复登记，不能任选其一。

| `sourceId` | 适用价格与角色 | 公开来源 | 当前获取与解析约束 |
| --- | --- | --- | --- |
| `openai.pricing` | `openai-api` 当前价 | `https://developers.openai.com/api/docs/pricing` | `markdown` / `openai`；区分 Standard、Fast、Batch 等表和短/长上下文列，不跨档抄值 |
| `openai.lifecycle` | OpenAI 弃用与关停 | `https://developers.openai.com/api/docs/deprecations` | `markdown` / `openai-deprecations`；区分 API 与其他产品退役，结合关停日期判断 |
| `anthropic.pricing` | `anthropic-api` 当前价 | `https://platform.claude.com/docs/en/about-claude/pricing` | `markdown` / `anthropic`；按表头识别缓存 TTL、Fast 与长上下文，公式只在正文明确时使用 |
| `anthropic.lifecycle` | Anthropic 生命周期 | `https://platform.claude.com/docs/en/about-claude/model-deprecations` | `markdown` / `anthropic-deprecations`；结合 Active/Deprecated/Retired 与剩余渠道判断 |
| `google.pricing` | `google-api` 当前价 | `https://ai.google.dev/gemini-api/docs/pricing` | `google-markdown-html` / `google`；按型号段落选 Standard 的 Paid Tier 表，不拿 Batch/Flex、存储费或未来价替代 |
| `google.lifecycle` | Google 生命周期与路由 | `https://ai.google.dev/gemini-api/docs/deprecations` | `html` / `google-deprecations`；识别关停、端点保留和自动路由，路由事实写入 `note` |
| `deepseek.pricing` | `deepseek-api` 当前价 | `https://api-docs.deepseek.com/quick_start/pricing` | `markdown` / `deepseek`；按转置表读取峰/谷与缓存命中，未列缓存写价不得补 0 |
| `moonshot.pricing` | `moonshot-api` 当前价 | `https://platform.kimi.ai/docs/pricing/chat` | `html-mdx` / `kimi`；读取原始 HTML 内联 DocTable；`.md` 空表或剥脚本后的 HTML 不代表无价格 |
| `minimax.pricing` | `minimax-api` 当前价 | `https://platform.minimax.io/docs/pricing/overview` | `markdown` / `minimax`；只取自有文本 LLM 按量价，排除合作方托管、别家托管和非 Token 费用 |
| `xai.pricing` | `xai-api` 当前价 | `https://docs.grok.com/developers/pricing` | `markdown` / `xai`；区分公开 API 与仅其他产品提供的档位；阈值按正文换算，不混平台附加费 |
| `zai.pricing` | `zai-api` 全球站当前价 | `https://docs.z.ai/guides/overview/pricing` | `markdown` / `zai`；缓存存储促销不等于缓存写 Token 免费；不得混入其他区域站价格 |
| `meta.pricing` | `meta-api` 当前价 | `https://dev.meta.ai/docs/pricing-rate-limits` | `markdown` / `meta`；把表外 Model ID 与竖表正确归组，正文正式价优先于已过期促销表 |
| `amazon.pricing` | `amazon-bedrock` 自有模型区域价 | `https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html` | `markdown-preferred` / `amazon`；区分 Global/US CRIS、正式推理 ID 和缓存 TTL，不纳入托管的别家模型 |
| `cursor.product` | `product=cursor` 产品来源集合 | 由下列 `cursor.summary`、`cursor.model-index`、`cursor.model-page` 组成 | 产品价与厂商 API 价分开；总表 Older models 影响 `lifecycle`，平台附加费不进入 CSV |
| `cursor.summary` | Cursor/Grok Build 总表与 Older models | `https://docs.grok.com/build/agents-window/models-and-pricing` | `markdown` / `grok-build-summary`；读取 Included/Model pricing/Older models 分区及 bullet 价格 |
| `cursor.model-index` | Cursor/Grok Build 专页发现 | `https://docs.grok.com/llms.txt` | `text` / `llms-txt-links`；从官方索引发现专页，不用展示名机械猜 URL |
| `cursor.model-page` | Cursor/Grok Build 单模型专页 | 验证后的 `https://docs.grok.com/build/agents-window/models/` 下官方链接 | `html` / `grok-build-model`；按表头选价格表，不默认首个表；检查 HTTP 200 与最终 URL，专页表 → 专页正文明确价/倍率 → 总表 |

辅助参考源：

| `sourceId` | 公开 URL | 允许用途 |
| --- | --- | --- |
| `reference.litellm` | `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json` | 变化线索、型号候选、通过第一方筛选的历史证据；按对应档位字段读取并换算单位 |
| `reference.models-dev` | `https://models.dev/api.json` | 同上；按 provider、区域、`cost.tiers` 等真实结构读取；`last_updated` 不得直接当价格核查日期 |

### 3.2 页面读取与解析纪律

[推荐] 先使用已登记解析器生成候选事实，再对照页面正文、表头、脚注和生命周期说明确认。
  背后规律：HTTP 200、`.md` 后缀或“抓到了数字”都不能证明价格表完整；解析结果为空也可能是页面通道或结构变化，而不是模型下架。
  何时可偏离：解析器与真实页面不一致时，先用原始 HTML/Markdown、内联结构化数据或真实浏览器核实；若页面结构已稳定变化，修改解析器并添加成功/失败夹具后再继续。
  参考实现：`scripts/lib/official-parsers.mjs`、`tests/official-parsers.test.mjs`。

每次抓取至少检查：HTTP 状态、最终 URL、内容类型、目标型号是否存在、价格表列含义、目标档位是否存在。遇到空结果、异常少行、列错位或同页互相矛盾时，停止批量采纳，转入第五节的异常分支。

### 3.3 四级证据决策树

按顺序停止于第一级能够实际读到并支持目标事实的证据：

| 级别 | 触发条件 | 写入口径 |
| --- | --- | --- |
| 1. 当前产品官方证据 | 该 `product` 的官方定价页、模型专页或总表列出目标型号/档位 | `source_kind=official`；`source_page_role` 按真实位置填写；价格、日期和生命周期分别按页面与生命周期证据判断 |
| 2. 次级官方证据 | 主源未列，但另一第一方官方页明确代列同一产品的牌价，且产品计费规则允许这样桥接 | `source_kind=official-secondary`；`note` 写明主源未列、次级来源与桥接理由；不能借用平台 `-` 推断厂商缓存写免费 |
| 3. 历史第一方参考 | 两级官方页均无，但辅助参考源有通过 provider、官方来源域名、区域、非套餐/非转售筛选的第一方历史行 | `source_kind=historical-first-party`、`source_page_role=reference-first-party`、`lifecycle=legacy`；登记精确参考键，写明字段、上游来源与实际核查日期 |
| 4. 真实证据缺口 | 上述来源均没有实际可读的一手证据 | 不新增/不保留为“本次已核证”的现价；不得填 0 或兜底价。记录尝试过的公开 URL、错误与所需证据，向用户报告 |

[推荐] 旧型号消失时走完整决策树，不直接删除。
  背后规律：历史用量追溯与当前可调用价格是两种事实；删除会丢失历史，保留为现价又可能算错当前费用。
  何时可偏离：确认是迁移中重复行或身份登记错误时可以删除/合并，但必须在变更记录中说明映射去向；这不属于“官网未列出”。
  参考实现：`rules/价卡格式_rule.md` 的来源和生命周期组合校验、`config/probe-sources.json` 的 `referenceEvidence`。

### 3.4 数据落值决策

详细字段、排序和组合约束以 `rules/价卡格式_rule.md` 为唯一契约；本节只给更新时容易误判的裁决：

| 事实 | 更新动作 |
| --- | --- |
| 官方给出数字价 | 对应分项写 `fixed` + 普通十进制数字；单位统一为 USD/百万 Token |
| 官方明确免费 | 写 `fixed` + `0`；不得把未列价或参考源补 0 当免费 |
| 官方或 `rules/价卡格式_rule.md` 的该产品明确规则表示随输入价 | 对应非 input 分项写 `same_as_input`，数字留空 |
| 官方未列该分项或该档位 | 写 `unpriced`，数字留空；不拿基础档、其他产品或参考源 0 顶替 |
| 同一型号有 Standard/Fast/峰谷/固定 SKU | 分行表达 `tier`；不得用 `aliases` 把裸型号同时指向多个默认档 |
| 官方给出阈值触发的长上下文价 | 建目标行并链接；`above` 是严格大于，官方 `>=N` 转成 `above=N-1` 并在 `note` 留原口径 |
| 官方只说“见表”但表中没有，或未给组合档倍率 | 不自行计算；留空指针并在 `note` 记录证据缺口 |
| 官方 Deprecated/Retired、Older models 或历史保留 | `lifecycle=legacy`，按 `rules/价卡格式_rule.md` 补 `note/valid_to`；不改成 0 |
| 旧 ID 自动路由到新模型 | 保留旧行历史牌价，`note` 写明日期、目标模型与实际计费口径；不把两个模型合成一行 |
| 当前促销与未来价同时出现 | 数字列只写基准日当前执行价；截止日写 `valid_to`，未来价写 `note`，到期后重新核查 |
| URL slug、展示名、快照名或词序不同 | 规范身份放 `model`，已确认写法放 `aliases`；slug 本身不证明模型身份或专页存在 |

## 四、标准原地更新流程

[推荐] 所有更新都执行下面的同一主流程；全量与增量只改变核查范围，不改变证据和验证标准。
  背后规律：统一“来源 → 候选事实 → 差异分类 → 精确写回 → 验证”的链路，能避免不同 Agent 各自发明更新方法，也能让部分失败不污染未触碰数据。
  何时可偏离：纯文档/脚本维护不修改 CSV 时，无需抓取全部价格来源，但仍需运行与改动相关的测试并证明 CSV 字节未变。
  参考实现：`AGENTS.md`、`scripts/probe.mjs`、`scripts/validate.mjs`。

### 第 1 步：保护工作区并确定范围

1. 查看 `git status --short`；已有修改先识别归属，不覆盖用户或其他 Agent 的修改。
2. 阅读 `rules/价卡格式_rule.md`、来源配置和本次相关 CSV 行。
3. 将用户意图转成明确范围：`products/vendors/regions/models/tiers`。未指定时为全部 required 厂商及全部已登记产品来源。
4. 明确本次允许修改的文件；临时抓取、解析草稿和报告只放 `.probe-cache/`。

### 第 2 步：运行只读基线检查

```bash
node scripts/validate.mjs
node scripts/probe.mjs --check
```

- 记录已有错误，区分“更新前已存在”和“本次引入”。
- 全量核查或需要发现型号时运行：

```bash
node scripts/probe.mjs --vendor-scan .probe-cache
```

- `--vendor-scan` 覆盖 `vendors[].officialPages`；HTTP 失败、解析异常或 HTTP 200 零型号会使扫描不完整并抑制 `missingFromOfficial`，不能把它当成官网删除型号。
- 全量核查或范围包含 Cursor 时，另运行 `node scripts/probe.mjs --product-scan .probe-cache`，执行总表 → `llms.txt` 索引 → 专页价格表解析；`needsReview=true` 的专页继续读正文明确价/倍率并回退总表，不能直接视为无型号。
- 索引只是当前专页发现入口，不是完整的下架判定集合；已有 CSV 行引用的专页 URL 仍要核查，索引未列不等于型号不存在。
- 单型号参考源候选可用 `node scripts/probe.mjs --discover <模型ID>`；输出只作线索。

### 第 3 步：读取本次范围内的官方事实

1. 按 `sourceId` 获取定价页、生命周期页、索引和相关专页。
2. 保存原始响应到 `.probe-cache/`，运行登记解析器并核对正文。
3. 建立本次候选事实集，至少包含：产品、厂商、区域、规范型号、档位、四个分项模式与价格、匹配键、长上下文、生命周期、证据 URL、实际核查日期。
4. 官网没有出现的型号进入降级链；解析失败进入异常分支，不得把两者混为一谈。

### 第 4 步：结构化比较并分类

以 `price_id` 和 `(product, region, model, tier)` 对比候选事实与现有行，将每项标为：

- `unchanged`：事实一致，可在实际重新核证后刷新该行 `checked_at`。
- `price-change`：一个或多个价格分项变化。
- `semantic-change`：模式、匹配键、长上下文、来源或生命周期变化。
- `add`：证据完整的新行。
- `missing-official`：当前主源未列，进入四级证据决策树。
- `parse-blocked`：页面读取/解析失败，暂不能判断。
- `out-of-scope`：不属于本次范围，保持原样。

不得只按裸 `model` 合并，也不得把 Standard 与 Fast、基础档与长上下文目标档互相比较。

### 第 5 步：精确写回

1. 优先编辑已有 `price_id`，保持行身份稳定；新增行必须先有完整证据。
2. 只改实际核对的行；未触碰行保留价格、来源和 `checked_at`。
3. `vendorChecks` 只更新本次确实扫描并复核过输出的厂商，写真实 `checkedAt/pages/modelsSeen`；工具跑过但结果未复核不算完成。
4. 来源 URL、获取方式或解析器变化时，同步 `coverage.json`、本文件来源表和一致性测试；解析行为变化必须补测试。
5. CSV 数据内容变化时，更新全表 `card_revision`；同日多次修订递增序号。只改文档/脚本且 CSV 字节不变时不推进。
6. CSV 有变化时，在 `CHANGELOG.md` 记录修订号、逐项旧值→新值、证据、生命周期变化和未解决缺口；纯维护变更可记录为维护条目，不伪造价卡修订。

### 第 6 步：运行完整验证

```bash
node scripts/format-csv.mjs
node scripts/validate.mjs
node --test tests/*.test.mjs
node scripts/probe.mjs --check
```

- 全部退出码为 0 才通过；网络不可用导致最后一项无法完成时，必须报告“在线核查未完成”，不能声称全绿。
- 真实官方变化导致金样失败时，只更新本次证据直接影响的断言，并在同一 diff 中保留对应 CSV、证据和 `CHANGELOG.md`；不得借“未来会调价”提前改金样，也不得为通过测试删除价格、匹配键或长上下文断言。
- 若只改文档/配置/脚本，额外核对 `git diff -- price-card.csv` 为空，且文件 SHA256 未变化。
- 检查 `git diff`，确认没有临时缓存、私有路径、仓外修改或无关数据变化。

#### 自动 Release 边界（推送到 `main` 后）

- `price-card.csv` 或发布脚本/工作流变更推送到 `main` 后，由 `.github/workflows/release.yml` 执行发布；Agent 仍须先取得用户对推送的明确授权，不得手动补打或移动 Tag。
- Release 前置门禁包含四项完整验证，其中 `probe.mjs --check` 在发布工作流中为硬门禁（不像 `validate.yml` 允许容错），任一失败均不发布。
- CSV 字节变化必须同步推进 `card_revision`；只改文档或脚本而 CSV 字节不变时不推进版本号。
- 已存在的 `card-<card_revision>` 只有在远端 Tag 存在且 Release 附件 CSV 的 SHA256 与当前完全一致时才幂等跳过；Tag 或附件不一致、或仅有 Tag 没有 Release 时一律报错停止，禁止覆盖或复用。
- Release Notes 由发布前后 CSV 按 `price_id` 差异自动生成；若因旧修订未发布而积压，以当前 CSV 为唯一发布源，不回退补发旧提交。

### 第 7 步：按固定结果契约汇报

```text
更新范围：<products/vendors/models>
实际变更：<price_id | 旧值 → 新值 | 实际读取的证据 URL>
新增/合并：<price_id 与理由>
生命周期：<退役、下架、路由、促销变化>
未核证项：<型号 | 已尝试来源 | HTTP/解析结果 | 需要的证据>
验证：<四条命令的真实结果；未运行项明确标注>
版本：<新 card_revision，或“仅维护变更，CSV 未变”>
```

没有变更也要报告实际核查范围、证据和是否存在未解决项，不得只回复“已是最新”。

## 五、场景分支与异常处理

[场景] 全量更新
  触发：用户要求全量/例行更新，或大量行接近新鲜度上限。
  做法：核查全部 required 厂商与全部登记产品来源；逐行刷新实际核证行的 `checked_at`；复核所有实际扫描厂商的 `vendorChecks`；完成全量验证。

[场景] 增量更新
  触发：只更新指定厂商、产品或模型。
  做法：只修改目标行并保留其他行；发布前仍检查全表新鲜度。未触碰行已过期时，先补核或明确本次不能形成可发布版本，不能通过刷日期绕过。

[场景] 新增型号或档位
  触发：官方扫描出现候选，或用户指定新增。
  做法：先确认收录范围、产品归属、规范 ID、厂商、区域和档位，再核价与生命周期。路由伪模型、套餐/工具费、非文本计费项、特殊授权配置不直接混入；不确定时报告并请求范围决定。

[场景] 新增厂商或产品
  触发：现有配置没有该归属。
  做法：先登记稳定 `sourceId`、公开定价 URL、`priceProducts`、`fetchMode/parser`、区域与第一方筛选；有独立生命周期/索引/专页时一并登记。补解析器和正反向测试，实跑扫描并复核非空型号后再写 CSV。新产品不得默认继承厂商 API 价。

[场景] 官方重定向或来源迁移
  触发：最终 URL 改变、旧页失效或官方索引指向新页。
  做法：确认新页仍属于同一官方主体且能读到目标事实；CSV 写实际读取 URL，配置和来源表同步更新。重定向到总表导致丢失专页 slug 时，不得把总表响应当作专页证据。

[场景] 403/429/超时/空表/解析异常
  触发：登记通道没有返回可用事实。
  做法：依次尝试该来源已登记的备用通道、原始 HTML/内联结构、官方索引和真实浏览器渲染；不得使用私有凭据绕过访问控制。若确认页面结构变化，先修解析器与测试；若仍读不到，保留合法旧记录或报告缺口。

[场景] 官方页面之间或表文之间冲突
  触发：同产品不同页面、表格与正文价格不一致。
  做法：先判断时点、促销、区域、渠道和档位是否相同。同口径冲突采用更具体且当前生效的官方证据，并在 `note` 写明另一处差异；跨产品不强行拉平，永不取平均值。

[场景] 参考源与当前官方页冲突
  触发：辅助参考源提示价格不同。
  做法：当前产品官方页优先。参考源只生成复核任务；只有四级证据第 3 级的历史行才可作为直接历史牌价，并保留精确键和筛选依据。

## 六、已知偏离与例外

以下是通用反例，用于阻止错误推断，不是任何外部项目的迁移记录：

- `.md` 返回 200 但表为空或不完整 → 换原始 HTML/结构化数据并核对型号数量，不能据此删行。
- 页面第一个表不是价格表 → 按表头和所属型号段落选表，不能按表序号猜。
- 展示名或模型 ID 与 URL slug 不一致 → 使用官方索引和页面自报 Model ID，不能机械拼 URL。
- 平台 Provider 标签与真实模型厂商不同 → `vendor` 按模型真实归属，`product` 按销售/计费产品归属。
- 参考源 `last_updated` 等于模型发布日期 → 它不能证明价格何时核查；`checked_at` 只写本次实际核查日。
- 参考源缓存写为 0 → 先区分免费、未提供和跟随输入价，不能覆盖官方 `unpriced/same_as_input`。
- 页面仍显示 Free 但正文写明促销已结束 → 使用当前生效的正式价并记录表文差异，不继续发布过期免费价。
- 当前页没有型号但官方生命周期页说明自动路由 → 保留历史牌价并写路由事实，不删除、不冒充当前费率。

新增反例时，只沉淀可复用判断和公开证据；不要加入本机路径、私有代码行号或一次性项目审计流水。

## 七、参考实现与维护入口

- 格式契约：`rules/价卡格式_rule.md`；唯一对外数据：`price-card.csv`。
- 官方来源与覆盖登记：`config/coverage.json`。
- 辅助参考源与精确历史键：`config/probe-sources.json`。
- 官方解析器：`scripts/lib/official-parsers.mjs`。
- 只读探针：`scripts/probe.mjs`。
- CSV/发布校验：`scripts/lib/csv.mjs`、`scripts/lib/validate-core.mjs`、`scripts/validate.mjs`。
- 来源登记与文档环境无关性检查：`tests/maintenance-docs.test.mjs`。
- 解析、探针、格式与回归测试：`tests/*.test.mjs`。

首版迁移报告只用于历史追溯，不是执行本 Rule 的输入。后续更新不得依赖任何仓外源码、私有路径或会话中曾经存在但未入库的上下文。
