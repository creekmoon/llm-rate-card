import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseGrokBuildModelIndex, parseGrokBuildModelPage, parseGrokBuildSummary, parseOpenAIPricing,
  parseGooglePricing, parseKimiPricing, parseDeepSeekPricing, parseAnthropicPricing, parseMetaPricing,
} from '../scripts/lib/official-parsers.mjs';

test('Grok Build llms.txt 索引：只收模型专页、去 .md 与重复项并保留 slug', () => {
  const md = [
    '- [Model One](https://docs.grok.com/build/agents-window/models/model-one.md)',
    '- [Model One duplicate](https://docs.grok.com/build/agents-window/models/model-one)',
    '- [Summary](https://docs.grok.com/build/agents-window/models-and-pricing.md)',
    '- [Other host](https://example.com/build/agents-window/models/model-two.md)',
    '- [Model Two](https://docs.grok.com/build/agents-window/models/model-two.md)',
  ].join('\n');
  const links = parseGrokBuildModelIndex(md);
  assert.deepEqual(links.map((link) => link.slug), ['model-one', 'model-two']);
  assert.deepEqual(links.map((link) => link.url), [
    'https://docs.grok.com/build/agents-window/models/model-one',
    'https://docs.grok.com/build/agents-window/models/model-two',
  ]);
});

test('Grok Build 专页：跳过 Tools 首表选中价格表，解析被 HTML 注释拆开的 $<!-- -->12.5', () => {
  const html = `<html><body><main>
    <div>Model ID test-model-1</div><span>Provider</span><span>Anthropic</span><div>Capabilities</div>
    <h2>Pricing</h2>
    <table><thead><tr><th>Tool</th><th>What it does</th></tr></thead><tbody><tr><td>Search</td><td>Find files</td></tr></tbody></table>
    <table><thead><tr><th>Name</th><th>Provider</th><th>Input</th><th>Cache write</th><th>Cache read</th><th>Output</th></tr></thead>
      <tbody>
        <tr><td>Test Model 1</td><td>Anthropic</td><td>$<!-- -->10</td><td>$<!-- -->12.5</td><td>$0.25</td><td>$50</td></tr>
        <tr><td>Test Model 1 (Fast Mode)</td><td>Anthropic</td><td>$20</td><td>-</td><td>$0.5</td><td>$100</td></tr>
      </tbody>
    </table>
  </main></body></html>`;
  const p = parseGrokBuildModelPage(html, 'test-model-1');
  assert.equal(p.hasPriceTable, true);
  assert.equal(p.modelId, 'test-model-1');
  assert.equal(p.rows.length, 2);
  assert.equal(p.rows[0].input.value, 10);
  assert.equal(p.rows[0].cacheWrite.value, 12.5);
  assert.equal(p.rows[1].cacheWrite.mode, 'same_as_input');
});

test('Grok Build 总表 bullet：区分 fixed、same_as_input(-) 与 free', () => {
  const md = `### Model pricing\n\n* Claude X (Anthropic): input $5/M, cache write $6.25/M, cache read $0.5/M, output $25/M\n* GLM Y (Z.ai): input $1.4/M, cache write -, cache read $0.26/M, output $4.4/M\n* Free Z (Meta): input free, cache write -, cache read free, output free\n`;
  const items = parseGrokBuildSummary(md);
  assert.equal(items.length, 3);
  assert.equal(items[0].cacheWrite.value, 6.25);
  assert.equal(items[1].cacheWrite.mode, 'same_as_input');
  assert.equal(items[2].input.mode, 'fixed');
  assert.equal(items[2].input.value, 0);
  assert.equal(items[2].input.raw, 'free');
});

test('OpenAI Standard 表：剥离 (<272K context length)、- 缓存写记 null、提取 Long context 列', () => {
  const md = `### Standard pricing data\n| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| gpt-x (\\<272K context length) | $5 | $30 | $0.5 | - | - | $10 | $45 | $1 | - | - |\n\n### Fast pricing data\n`;
  const o = parseOpenAIPricing(md);
  assert.equal(o.standard.length, 1);
  assert.equal(o.standard[0].model, 'gpt-x');
  assert.equal(o.standard[0].cacheWrite, null);
  assert.equal(o.standard[0].long.input, 10);
  assert.equal(o.standard[0].long.output, 45);
});

test('Google 定价页混排 HTML <table>：按 Standard 标签选表而非 Batch，且解析 <=200k / >200k 双档单元格', () => {
  const md = `## Gemini Test {#gemini-test}\n\n*[\`gemini-test\`](/docs/models/gemini-test)\n\nStandard\n\n<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead><tbody>\n<tr><td>Input price</td><td>Free</td><td>$2.00, prompts &lt;= 200k tokens $4.00, prompts &gt; 200k tokens</td></tr>\n<tr><td>Output price</td><td>Free</td><td>$12.00, prompts &lt;= 200k tokens $18.00, prompts &gt; 200k</td></tr>\n<tr><td>Context caching price</td><td>Free</td><td>$0.20, prompts &lt;= 200k tokens $0.40, prompts &gt; 200k</td></tr>\n</tbody></table>\n\nBatch\n\n<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier</th></tr></thead><tbody><tr><td>Input price</td><td>Not available</td><td>$1.00</td></tr><tr><td>Output price</td><td>Not available</td><td>$6.00</td></tr></tbody></table>\n`;
  const g = parseGooglePricing(md);
  const row = g.get('gemini-test');
  assert.ok(row, '应解析出 gemini-test');
  assert.equal(row.input, 2);
  assert.equal(row.output, 12);
  assert.deepEqual(row.long, { longAbove: 200000, input: 4, output: 18, cacheRead: 0.4 });
});

test('Kimi 编译后 MDX DocTable：忽略 width 反引号、提取 Tooltip children 标题与链接单元格 label', () => {
  const html = "`_jsx(_MdxComponentBoundary,{name:`DocTable`,children:_jsx(DocTable,{columns:[{title:`Model`,width:`25%`},{title:`Input`,width:`15%`},{title:`Output`,width:`15%`},{title:_jsx(Tooltip,{tip:`tip text`,children:`Cached Input`}),width:`15%`},{title:_jsx(Tooltip,{tip:`write tip`,children:`5m writes`}),width:`15%`}],rows:[[_jsx(_components.a,{href:`/guide/x`,children:`kimi-k-test`}),`$2.00 / MTok`,`$10.00 / MTok`,`$0.20 / MTok`,`$2.00 / MTok`]]})})`";
  const k = parseKimiPricing(html);
  assert.equal(k.size, 1);
  const r = k.get('kimi-k-test');
  assert.deepEqual(r, { model: 'kimi-k-test', input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2, cacheWrite1h: null, series: 'K3' });
});

test('DeepSeek 转置表：区分 PEAK 与 OFF-PEAK 并抓官方脚注旧名别名', () => {
  const md = `| MODEL | METRIC | PERIOD | deepseek-flash(1) | deepseek-v4-pro |\n| --- | --- | --- | --- | --- |\n| MODEL VERSION | A | B | DeepSeek-V4.1-Flash-1214 | DeepSeek-V4-Pro-0813 |\n| PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | OFF-PEAK | $0.003 | $0.022 |\n| PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | PEAK | $0.006 | $0.044 |\n| PRICING(2) | 1M INPUT TOKENS / (CACHE MISS) | OFF-PEAK | $0.15 | $0.66 |\n| PRICING(2) | 1M INPUT TOKENS / (CACHE MISS) | PEAK | $0.3 | $1.32 |\n| PRICING(2) | 1M OUTPUT TOKENS | OFF-PEAK | $0.6 | $1.98 |\n| PRICING(2) | 1M OUTPUT TOKENS | PEAK | $1.2 | $3.96 |\n\n(1) Use \`deepseek-flash\` as the model name. The legacy names \`deepseek-v4-flash\` and \`deepseek-v4-flash-vision-exp\` are still accepted.`;
  const d = parseDeepSeekPricing(md);
  assert.equal(d.models.length, 2);
  assert.deepEqual(d.models[0].peak, { input: 0.3, output: 1.2, cacheRead: 0.006 });
  assert.deepEqual(d.models[0].offPeak, { input: 0.15, output: 0.6, cacheRead: 0.003 });
  assert.deepEqual(d.legacyAliases, ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']);
});

test('Anthropic Fast 表缓存倍率叠加所需的倍率表正确解析', () => {
  const md = `## Model pricing\n| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |\n| --- | --- | --- | --- | --- | --- |\n| Claude Opus 5.6 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok | $20 / MTok |\n\n### Fast mode pricing\n\n| Model | Input | Output |\n| --- | --- | --- |\n| Claude Opus 5.6 | $8 USD / MTok | $40 USD / MTok |\n\nPrompt caching multipliers apply.\n\n### Batch processing\n\n### Prompt caching\n\n| Cache operation | Multiplier | Duration |\n| --- | --- | --- |\n| 5-minute cache write | 1.25x base input price | 5m |\n| 1-hour cache write | 2x base input price | 1h |\n\n| Model | Cache hit multiplier | Cache hit price per million tokens |\n| --- | --- | --- |\n| Claude Opus 5.6 | 0.05x | $0.20 USD |\n| All other models | 0.1x | See table |\n\n### Data residency pricing\n`;
  const a = parseAnthropicPricing(md);
  assert.equal(a.fast.length, 1);
  assert.equal(a.multipliers.write5m, 1.25);
  assert.equal(a.multipliers.hitByModel['claude-opus-5-6'], 0.05);
  assert.equal(a.multipliers.hitDefault, 0.1);
});

test('Meta 竖表：Wonder 独立表、Spark 共享表、Ember 1.0 三列双档表分别归位', () => {
  const md = `### Muse Wonder\nModel: \`muse-wonder-1.0\`.\n| Usage | Standard mode (per 1M tokens) |\n| --- | --- |\n| Cached input | $0.20 |\n| Input | $4.00 |\n| Output | $20.00 |\n\n### Muse Spark\nModels: \`muse-spark-1.3\` and \`muse-spark-1.2\`.\n| Usage | Standard mode (per 1M tokens) |\n| --- | --- |\n| Cached input | $0.15 |\n| Input | $1.25 |\n| Output | $4.25 |\n\n### Muse Ember\nMuse Ember 1.1 (\`muse-ember-1.1\`) rates:\n| Usage | Standard mode (per 1M tokens) |\n| --- | --- |\n| Cached input | $0.002 |\n| Input | $0.07 |\n| Output | $0.35 |\n\nMuse Ember 1.0 (\`muse-ember-1.0\`) has two price tiers.\n| Usage | Up to 200K input tokens | Over 200K input tokens |\n| --- | --- | --- |\n| Cached input | $0.004 | $0.012 |\n| Input | $0.10 | $0.30 |\n| Output | $0.50 | $1.50 |\n`;
  const m = parseMetaPricing(md);
  assert.equal(m.size, 5);
  assert.equal(m.get('muse-wonder-1.0').base.input, 4);
  assert.equal(m.get('muse-spark-1.2').base.cacheRead, 0.15);
  assert.equal(m.get('muse-ember-1.1').base.input, 0.07);
  assert.deepEqual(m.get('muse-ember-1.0').long, { cacheRead: 0.012, input: 0.3, output: 1.5 });
});
