# llm-rate-card

一份**持续更新的大模型 Token 价卡**，跟踪官方 API、Amazon Bedrock、Cursor 等平台的公开牌价。目前覆盖 OpenAI、Anthropic、Google、DeepSeek、Moonshot、MiniMax、xAI、Z.ai、Meta、Amazon 10 家厂商；新型号、官方调价与生命周期变化会持续核查更新，每条价格均附来源与实际核查日期。

## 主流模型价目（简版）

价格单位：**美元 / 百万 Token**。除特别标注外，下表均为官方 API 的 `standard` 全球档，只展示部分当前型号；完整模型与档位见文末下载文件。

| 厂商 | 主流模型（简选） | 输入 | 输出 | 缓存读取 |
| --- | --- | ---: | ---: | ---: |
| OpenAI | `gpt-6.3-astra` | 8 | 40 | 0.4 |
| Anthropic | `claude-opus-5-6` | 4 | 20 | 0.2 |
| Google | `gemini-4-carbon` | 4 | 20 | 0.2 |
| DeepSeek | `deepseek-v4-pro`（峰值） | 1.32 | 3.96 | 0.044 |
| DeepSeek | `deepseek-v4-pro`（谷值） | 0.66 | 1.98 | 0.022 |
| Moonshot | `kimi-k3.1-pro` | 2 | 10 | 0.2 |
| MiniMax | `MiniMax-M4` | 0.8 | 3.1 | 0.05 |
| xAI | `grok-4.7` | 2 | 6 | 0.5 |
| Z.ai | `glm-5.4` | 1.4 | 4.4 | 0.26 |
| Meta | `muse-wonder-1.0` | 4 | 20 | 0.2 |
| Amazon | `amazon.ergo-1.0`（Bedrock Global CRIS） | 1 | 3 | 0.03 |

简表用于快速浏览，完整价卡还包含其他当前与历史型号、Fast / 长上下文 / 峰谷档、缓存写入价格，以及不同产品平台的独立牌价。实际计费以平台官方说明与账单为准。

## 下载完整价卡

**[下载最新版 price-card.csv](https://raw.githubusercontent.com/creekmoon/llm-rate-card/main/price-card.csv)**

完整 CSV 是仓库的唯一权威数据，包含上表之外所有已核证条目，共固定 28 列：

- **直接查看**：下载后可导入 Excel / WPS，也可以直接用文本编辑器打开。
- **程序读取**：文件为 UTF-8 无 BOM、逗号分隔、CRLF 行尾，任意语言的标准 CSV 解析器均可读取，无需安装本仓库依赖。
- **固定版本**：生产使用建议从 [GitHub Releases](https://github.com/creekmoon/llm-rate-card/releases) 下载对应版本的 CSV，或将下载地址中的 `main` 换成具体 tag 或 commit。每个 `card_revision` 对应一个 `card-<card_revision>` 不可变 Release，由工作流自动校验并发布，不会原地覆盖。
- **字段说明**：阅读 [价卡格式_rule.md](./rules/价卡格式_rule.md) 获取完整字段、价格状态和长上下文规则。注意 `unpriced` 表示官方未单列价格，不等于免费；同一模型在不同 `product` 下的价格不能混用。

维护者与 Agent 更新入口：[AGENTS.md](./AGENTS.md)、[价卡更新_rule.md](./rules/价卡更新_rule.md)。许可证：[MIT](./LICENSE)，价格事实归各厂商所有。
