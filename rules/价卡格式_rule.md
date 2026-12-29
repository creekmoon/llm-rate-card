# price-card.csv 格式说明（format_version = 1）

本文件是 `price-card.csv` 的**唯一格式与数据语义契约**。

- 本仓库唯一的对外数据产物是根目录的 **`price-card.csv`**。
- 本说明只规定文件的**行、列、允许值和数据含义**，不规定任何消费方如何解析库选型、匹配模型、计算费用、处理未命中、缓存、联网或展示。
- 消费方范围不设白名单：任何个人、程序、脚本、Agent 或表格软件都可以下载 CSV 自行使用，无需登记，也没有专用接口。
- 同一 `format_version` 内，**表头逐字节固定为 28 列**，不增列、不删列、不改名、不调序、不改变列含义和单位。

---

## 1. 文件契约

| 项 | 规定 |
| --- | --- |
| 文件名 | `price-card.csv`（位于仓库根目录） |
| 编码 | UTF-8，**无 BOM** |
| 分隔符与行尾 | 英文逗号 `,`；行尾固定为 **CRLF（`\r\n`）**，禁止孤立 LF 或孤立 CR |
| 表头 | 首行是固定 28 列表头，文件内不出现第二个表头 |
| 末尾换行 | 最后一条数据记录后有一个 `\r\n`，之后不再有空白行 |
| 字段转义 | 遵循 RFC 4180：字段含 `"`、`,` 时整体用 `"` 包裹，字段内 `"` 写成 `""`；非引号字段内不得出现 `"` |
| 字段内换行 | **禁止**（字段值里不允许出现 `\r` 或 `\n`，保证一行就是一条记录） |
| 其他行 | 不允许空行、注释行、合计行、多列或少列 |

固定表头（逐字节）：

```csv
format_version,card_revision,price_id,vendor,product,region,model,tier,lifecycle,display_name,aliases,input_mode,input_usd_per_million,output_mode,output_usd_per_million,cache_read_mode,cache_read_usd_per_million,cache_write_mode,cache_write_usd_per_million,long_context_above,long_context_target_price_id,source_url,source_kind,source_page_role,checked_at,valid_from,valid_to,note
```

---

## 2. 行身份、排序与版本

- **一行表示一个完整价格条目**：同一 `(product, vendor, region, model, tier)` 对应的四个 Token 分项价格、长上下文规则和来源证据放在同一行。跨行引用只有 `long_context_target_price_id`。
- **`price_id` 全局唯一且跨版本稳定**，仅含可见 ASCII 字符，不含空格、逗号、竖线 `|` 或换行。命名约定为 `<product>/<vendor>/<region>/<model>/<tier>`（校验器检查前三段 `/` 分隔前缀等于 `product/vendor/region`，且 `/` 分段非空、至少 5 段）。
- **行顺序确定**：所有数据行按 `price_id` 的 **UTF-8 字节序升序**排列（严格递增，不允许相同或逆序），不使用本地化排序。
- **`model` 与 `tier` 联合语义**：`model` 是公开资料中的规范型号（例如 `gpt-5.6-sol`、`claude-opus-5-5`、`MiniMax-M4`），同一 `model` 的不同收费变体用不同 `tier` 表达，不往 `model` 里拼接 `Fast`、`>272k` 等档位后缀。常用 `tier` 值（开放小写 slug，不限于列举）：
  - `standard`：默认标准档（默认缓存 TTL、短上下文等主档口径写在该行 `note`）；
  - `fast`：Fast / Fast Mode / Priority 变体档；
  - `long-context`：标准档的长上下文目标档；
  - `fast-long-context`：Fast 档的长上下文目标档（仅当官方明确公布该组合价时存在）；
  - `peak` / `off-peak`：官方分峰谷时的收费档（如 DeepSeek）；
  - `1m-context`：官方作为独立固定 SKU 给出的长上下文型号档（与阈值换档不同，不挂 `long_context_above`）。
- **生命周期 `lifecycle`**（相对该行的 `product` 价格产品而言）：
  - `current`：当前主力在售 / 官方当前主价表或 Included 主区列出且未标弃用；
  - `legacy`：官方标为 Deprecated / Retired / 已关停、仅出现在 Older models 等历史分区、或当前官方页不再列出而按次级/历史证据保留。旧型号优先保留为 `legacy`，**不因当前页消失改成免费或删除**（删除行或复用旧 `price_id` 属于不兼容变更）。
- **版本**：
  - `format_version`：当前固定为字符串 `1`，同文件所有行一致。
  - `card_revision`：价卡内容修订号，格式 `YYYY-MM-DD.n`（`n` 为 ≥1 的不带前导零整数，如 `2026-12-28.1`），同文件所有行一致。每次修改价格、匹配键、来源、生命周期或增删行时递增或更新日期；只改文档/脚本而 CSV 字节不变时不产生新修订号。
  - `card_revision` 是全表修订批次号，**不代表每行价格都在该批次重新核查过**；逐行实际核查日期看第 25 列 `checked_at`。

---

## 3. 第 1–11 列：格式与行身份

| 序号 | 列名 | 必填 | 约束与含义 |
| --- | --- | --- | --- |
| 1 | `format_version` | 是 | 固定 `1` |
| 2 | `card_revision` | 是 | `YYYY-MM-DD.n`，全文件一致 |
| 3 | `price_id` | 是 | 全局唯一稳定编号，见第 2 节 |
| 4 | `vendor` | 是 | 模型厂商稳定标识（小写 slug，如 `openai`、`anthropic`、`xai`、`zai`），**不是产品平台名，也不是展示名**。必须是 `config/coverage.json` 中已登记核查归属的 `vendor` |
| 5 | `product` | 是 | 价格产品稳定标识（小写 slug，开放字符串，不设白名单），表示“这是哪一套官方价格表” |
| 6 | `region` | 是 | 价格区域标识（如 `global`、`us`、`cn`）。官方分区域定价表（如 Bedrock Global CRIS 与 US CRIS）拆成不同 `region` 行 |
| 7 | `model` | 是 | 公开资料中的规范型号（`[A-Za-z0-9][A-Za-z0-9._-]*`） |
| 8 | `tier` | 是 | 完整价档标识（小写 slug，如 `standard`、`fast`），同一 `(product, region, model)` 内不重复 |
| 9 | `lifecycle` | 是 | `current` 或 `legacy` |
| 10 | `display_name` | 否 | 单行展示文本（可含中文、空格、括号），仅作展示，**不作关联键** |
| 11 | `aliases` | 否 | 精确匹配键集合，规则见第 3.1 节 |

### `product` 与 `vendor` 的区别（避免串价的核心）

- `vendor` 是**模型开发者**：例如 OpenAI 是 `openai`，Anthropic 是 `anthropic`，Grok 系列是 `xai`。
- `product` 是**发布并计费这套价格的产品体系**：例如厂商官方 API 价用 `<vendor>-api`（`openai-api`、`anthropic-api`、`google-api`、`deepseek-api`、`moonshot-api`、`minimax-api`、`xai-api`、`zai-api`、`meta-api`），Amazon Bedrock 按量价为 `amazon-bedrock`，Cursor / Grok Build 产品价目页为 `cursor`。
- 同一个 OpenAI 模型在 `product=openai-api` 和 `product=cursor` 下可以是不同价格（实测 `gpt-5.6-sol` 在 OpenAI API 为 5/30，而 Cursor 旧促销曾为 4/20）；不同 `product` 的行互不覆盖，也不互相回退。

### 3.1 `aliases`：精确匹配键集合（重要语义收紧）

虽然历史设计稿把第 11 列表头定为 `aliases`，本格式对它的定义比“随意别名列表”更严格：**它是该行允许被外部输入按字符串精确命中的完整匹配键集合**。

格式规则（全部由 `scripts/validate.mjs` 强制检查）：

1. 多个匹配键用竖线 `|` 分隔；键本身**不得包含 `|`、换行或首尾空白**。序列化后必须**按代码点（JS 默认 `.sort()`）升序排列且无重复**。
2. 同一行内、以及同一 `(product, region)` 内的所有匹配键，按 **`trim()` 后转小写** 比较必须**唯一**（因此同一个键的大小写变体不要重复写）。
3. **不附带任何模糊匹配规则**：仓库不规定删尾段、剥 `fast`/`high`、去点号、改连字符或编辑距离。匹配键只能来自明确登记的数据（规范型号、官方别名、产品文档写明的 slug、真实用量中出现过的完整写法）。
4. **裸 `model` 唯一归属规则**：在同一 `(product, region, model)` 组内（例如 `product=cursor, region=global, model=gpt-5.6-sol` 的 `standard`、`fast`、`long-context` 多行），**必须恰好有一行**在 `aliases` 中包含裸 `model`（通常是默认标准档行），其余档位行不得把裸 `model` 放进 `aliases`（Fast 行放 `gpt-5.6-sol-fast` 等完整 Fast 写法，长上下文目标行只放明确限定写法或留空）。
5. **不跨型号遮蔽**：任何 `aliases` 键（`trim`+小写后）不得等于同 `(product, region)` 下**另一个不同 `model` 组**的规范 `model`。
6. `long_context_target_price_id` 目标行的 `model` 与基础行相同，消费方按编号跳转即可，不需要靠匹配键找到目标行。

> 消费方提示（非强制流程）：若消费方想做“先精确后其他策略”的查找，可以直接索引 `aliases` 中的键（已在同一 `product + region` 内保证无冲突）。`model` 字段本身在多变体组内会出现在多行上，单凭 `model` 不能唯一定位档位，需结合 `tier` 或第 4 条规则。

---

## 4. 第 12–19 列：四类 Token 价格（mode + value）

单位统一为 **美元 / 百万 Token（USD per 1,000,000 tokens）**，不带 `$`、不带千分位逗号、不使用科学计数法。

四个分项分别为输入、输出、缓存读取、缓存写入，各用两列表达：

- `<part>_mode`：收费状态，必填，只能是以下三者之一：
  - `fixed`：固定单价。数字列 `<part>_usd_per_million` **必填**，必须是非负有限普通十进制且整数部分不带多余前导零（`0`、`0.006`、`1.25`、`22.5` 合法；`00`、`01.25`、`1.`、`.5` 不合法）。**只有官方明确免费时才写 `fixed` + `0`**。
  - `same_as_input`：跟随输入价（按该行的 `input_usd_per_million` 收费）。数字列**必须留空**。**`input_mode` 不允许取 `same_as_input`**（输入价不能跟随自身）。
  - `unpriced`：未定价 / 官方未单列该项价格。数字列**必须留空**。与 `fixed=0`（已知免费）严格不同。

禁止组合（校验失败）：`fixed` 缺数字；`fixed` 带负数、科学计数法、货币符号或逗号；非 `fixed` 状态却填了数字；`input_mode=same_as_input`。

**为什么两个常见产品的 `-` 映射不同（不要混抄）**：

- 在 **`product=cursor`**（Cursor / Grok Build 产品价）下，官方表的 `Cache write = -` 对应 Cursor 消费端既有计费实现（`cacheWrite == null ? input : cacheWrite`），即无单独写入加价、写入 token 按输入价收费，因此映射为 **`same_as_input`**。
- 在 **`product=<vendor>-api`**（厂商官方 API 价）下，官方页未列缓存写入单价（例如 DeepSeek、xAI API、Kimi K2 系列、Google 隐式缓存、Z.ai）时，沿用“未定价”口径映射为 **`unpriced`**，绝不因为平台页写了 `-` 就把厂商自己的缓存写价抹掉（例如 `kimi-k3` 在 `moonshot-api` 有明确 5m 缓存写价 `3`，即使平台页写 `-`）。

---

## 5. 第 20–21 列：长上下文规则

| 列 | 必填 | 含义与约束 |
| --- | --- | --- |
| `long_context_above` | 否 | 正整数 Token 门槛（十进制整数字符串，如 `272000`）。**严格大于才换档**：输入长度 `<= above` 留在原行，`> above` 才换到目标行。`above` 与 `long_context_target_price_id` 必须同时填写或同时留空 |
| `long_context_target_price_id` | 否 | 目标行的 `price_id`。必须存在、与当前行同 `product` 同 `region`、**目标行 `model` 与当前行 `model` 相同**；目标行本身**不得再带 `long_context_above` 或 `long_context_target_price_id`**（禁止多级跳转与成环） |

数据语义（只陈述公开事实，不替消费方执行）：

1. **门槛构成**：`输入长度 = 未缓存 input + cache_write + cache_read`；**输出 `output` 不计入门槛**（推理 Token 是 output 子集也不另算）。
2. **换档粒度**：超过门槛后是**整条请求的四个分项全部换用目标行价格**，不是只对超出部分累进加价。
3. **`>= N` 与 `> N` 的整数换算**：CSV 的 `above` 是严格大于。若官方写的是“超过 272k / over 100,000 / 严格大于”，直接写 `272000` / `100000`；若官方写的是“达到 200k 起 / `>= 200k`”，则整数 token 下 `>= 200000` 等价于 `> 199999`，写 **`long_context_above=199999`** 并必须在 `note` 写明官方原始口径与换算理由。
4. **Fast 与固定 SKU**：
   - 只有官方明确公布 Fast + 长上下文档（HTML 表行或明确规则）时才给 Fast 基础行挂长上下文指针；官方没公布时不自行套倍率，留空并在 `note` 说明。
   - 官方作为独立固定 SKU 出售的型号（如 `Claude 4 Sonnet 1M`、`Grok 4.7 500k` 的独立键登记）可以是 `tier=1m-context` 或长上下文目标行，用 `aliases` 承接它的完整型号写法，不强行伪造阈值规则。
   - 若专页正文说“见上表长上下文价格”但 HTML 表里根本没有该行（实测案例见更新 Rule），视为未公布完整数据，**不得编造**。

---

## 6. 第 22–28 列：核查证据、有效期与备注

| 列 | 必填 | 允许值与含义 |
| --- | --- | --- |
| `source_url` | 是 | 本次实际采纳的公开证据 URL（合法 `https://` URL）。**必须是维护者/Agent 在本次核查中实际打开并读取过的页面或数据源地址**，不得填没有打开过的猜测链接，也不得填规则示例或消费方兜底价来源冒充 |
| `source_kind` | 是 | `official`（该 `product` 自己的官方页面，如 `docs.grok.com` 之于 `cursor`、`developers.openai.com` 之于 `openai-api`）<br>`official-secondary`（其他第一方官方页转述/代列的牌价，如厂商官方页缺型号时用 Grok Build 价目页，或 Grok Build 未单列第三方型号时引用厂商官方 API 页）<br>`historical-first-party`（历史第一方参考证据：官方弃用/模型文档中的历史牌价说明，或参考源中严格筛选出的第一方行） |
| `source_page_role` | 是 | `vendor-pricing`：模型厂商自己的官方定价页/官方定价模型卡；<br>`model-html-table`：产品平台单模型专页里的 HTML `<table>` 价格表；<br>`model-text`：产品平台单模型专页正文中明确写出的价格或倍率（非表格数字）；<br>`summary`：产品/平台官方汇总价表或汇总页（如 Grok Build `models-and-pricing` 总表）；<br>`reference-first-party`：历史第一方参考证据（仅与 `historical-first-party` 搭配，URL 为实际读取的参考源/历史证据地址，具体键名写进 `note`） |
| `checked_at` | 是 | **该行真实核对日期**，`YYYY-MM-DD` 合法日期。表示维护者/Agent 在该日期实际打开 `source_url` 核对了该行内容。**超过 30 天（按 UTC 零点天数差 `ageDays > 30`）视为过期**，发布前必须重新核查并更新；禁止用整表共同日期或规则示例日期冒充未核行的日期。核对旧历史页/参考源当天把 `checked_at` 写为当天是真实的（核对动作当天发生），历史价格的时点由 `valid_to` 与 `note` 表达 |
| `valid_from` | 否 | 本行价格生效日期，`YYYY-MM-DD`，可空；留空表示未填写精确生效日（不编造） |
| `valid_to` | 否 | 本行价格有效期截止日期，`YYYY-MM-DD`，可空。可用于表示促销截止日或官方关停日；`note` 必须说明它是促销截止还是退役/关停。与 `valid_from` 同时存在时不得更早。`lifecycle=legacy` 且 `valid_to` 在过去属正常历史记录，不阻止发布 |
| `note` | 条件必填 | 单行自由文本（可中文）。**以下情况必填非空**：`lifecycle=legacy`、`source_kind != official`、填写了 `valid_to`、或存在档位/倍率/TTL/峰值/促销/历史路由/来源差异等歧义。写明 1h 缓存写、12h 缓存写、谷价、替代型号、自动路由规则等补充口径 |

### `source_kind` 与 `source_page_role` 组合约束

- `source_kind=official`：`source_page_role` 取 `vendor-pricing`、`model-html-table`、`model-text`、`summary` 之一。
- `source_kind=official-secondary`：`source_page_role` 取上述四种之一，且 `note` 必填说明为什么使用次级官方来源。
- `source_kind=historical-first-party`：`source_page_role` 固定为 `reference-first-party`，`lifecycle` 必须为 `legacy`，`note` 必须写明参考行键或历史出处与核对日期。建议在 `config/probe-sources.json` 的 `referenceEvidence` 中按 `price_id` 精确登记该行的参考源键（`litellmKey` 或 `modelsDevKey`，键名必须真实存在且 `modelsDevKey` 带 `<provider>/` 前缀），探针 `--check` 会按该绑定键精确复核它是否仍存在且价格字段未失效（而不是用别名候选键顶替）。同理，`priceIdOverrides`（按 `price_id`）优先于按 `model` 的 `modelOverrides`，用于避免同型号跨产品互相影响。

---

## 7. 不进入 CSV 的内容（仓库明确边界）

以下属于消费方策略、平台附加费或非 Token 计费项，**不进入固定 28 列**（可在文档或行 `note` 中解释背景，但不得伪装成某个模型的 Token 单价）：

- 消费方未命中默认价 / 兜底价（例如 DSH 的 `UNMATCHED_DEFAULT_PRICE`、Cursor 未命中记 `$0` 并放入 `unmatched` 的策略）、覆盖率公式、默认模糊匹配器。
- 路由伪模型或自动路由标签（如 `Auto`、`auto-smart`）的臆造单价：官方按实际路由模型或套餐池计费时，没有单一固定官方模型价可填。
- 平台套餐与附加费率：如 Teams/Enterprise 的 Grok Build Token Rate（$0.25/百万 token，含官方缓存读门槛豁免规则）、旧请求制套餐 Max Mode `+20%`、区域/数据驻留统一加成百分比（除非官方作为明确独立区域价格表发布，此时用 `region` 行表达）。
- 非四个 Token 分项的费用：每小时缓存存储费（$/MTok/hour）、Web Search / 工具调用按次费、按张/按秒/按分钟的图像音视频价格、Managed Agents 会话运行时长费、订阅月费与席位费。
- 批次/异步服务层折扣（Batch / Flex / Background completion 折扣）当前不单独建默认行；`tier=standard` 指实时 Standard 牌价。
- 消费方私有数据：用量 CSV、会话记录、API Key、账号信息、消费方代码路径。

---

## 8. 厂商覆盖要求

发布校验同时检查 `config/coverage.json`：

1. 当前基线必须覆盖十家模型厂商：`openai`、`anthropic`、`google`、`deepseek`、`moonshot`、`minimax`、`xai`、`zai`、`meta`、`amazon`。这十家在配置中 `required` 必须保持为 `true`，校验器不允许通过删掉配置来绕过覆盖。
2. 新增 `vendor` 行之前，必须先把该厂商加入 `config/coverage.json` 的 `vendors`（配官方页面 `officialPages`、型号抽取规则与第一方参考源标识）并留下未过期的 `vendorChecks` 核查记录；否则报“无核查归属厂商”。
3. 每个 `required: true` 厂商的 `vendorChecks` 必须有真实核查日期 `checkedAt`（距核对基准日不超过 30 天）、核查过的 `pages` 与非空的 `modelsSeen` 列表（页面上实际看到的型号候选）。型号正则只是线索，最终名单以人工/Agent 阅读完整页面原文确认后的 `modelsSeen` 为准。
4. 每行 `vendor` 必须在 `vendors` 中有归属，但并不要求 CSV 在每个厂商下都一定有在售行——覆盖看的是“该厂商官方页被核查过且核查未过期”，不是“强行编一行”。
5. 覆盖配置使用 `schema: 2`。每个厂商主来源、生命周期来源与产品来源都有唯一 `sourceId`；URL 必须是可解析的公开 HTTPS 地址，`fetchMode/parser` 必须属于校验器已登记且已有实现的可执行集合，不能只填非空字符串。
6. 厂商的独立生命周期入口登记在 `lifecycleSources`（不是 `lifecyclePages`）。跨厂商产品价登记在 `productSources`；`product=cursor` 必须有 `summary`、`modelIndex` 与 `modelPage`，且专页的 `discoverySourceId` 必须指向本产品的 `modelIndex.sourceId`。
7. `--vendor-scan` 只抓 `vendors[].officialPages`；`--product-scan` 执行 `productSources.cursor` 的总表、索引与专页解析。`lifecycleSources` 是独立生命周期登记，仍需 Agent 在更新时另行核查。任何扫描出现 HTTP/解析失败或零型号时都不能据此生成“官网删除全部型号”的差集。
8. `required:false` 只用于尚无 CSV 行的预登记厂商；一旦 CSV 使用该厂商，必须具有有效 `vendorChecks`。`productSources` 中只有来源身份而没有可执行价格来源的产品，也只能预登记，不能带 CSV 行通过发布校验。

---

## 9. 版本与不可变发布规则

| 变更类型 | 处理方式 |
| --- | --- |
| 增列、删列、列改名、调列序、改变列含义或单位、`format_version` 语义改变、删除或复用旧 `price_id` | **格式主版本升级**（`format_version` 升主版本，属于不兼容变更） |
| 新增模型行、官方调价、更新 `lifecycle`/`tier`/`aliases`/`source_*`/`note`、刷新 `checked_at` | **新价卡修订号**：保持 `format_version=1`，更新 `card_revision`（如 `2026-12-28.2`） |
| 只改 README、Rule、解析/校验/探针脚本而 `price-card.csv` 字节不变 | 不产生新的价卡内容修订号 |

- 已发布的不可变 tag / release 附件 CSV 一经发布**不原地覆盖**。发现错误时发布新的 `card_revision` 与新 tag/release；消费方是否继续使用或回退到旧版本由消费方自行决定。
- 同一已发布版本重复下载得到的 `price-card.csv` 必须字节完全一致。
