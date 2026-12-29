import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isFirstPartyLiteLLM, isFirstPartyModelsDev, comparePartForHint,
  referenceFieldsForRow, modelsDevLongPrices, analyzeReferences, discoverModel, main,
  runVendorScan, runProductScan,
} from '../scripts/probe.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COVERAGE = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'coverage.json'), 'utf8'));
const SOURCES = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'probe-sources.json'), 'utf8'));
const vendorConf = (id) => COVERAGE.vendors.find((v) => v.vendor === id);

test('LiteLLM 第一方判定：认 meta/zai 真第一方，拒 vercel 来源域名、转售商与套餐 plan', () => {
  assert.equal(isFirstPartyLiteLLM('meta/muse-wonder-1.0', { litellm_provider: 'meta', source: 'https://dev.meta.ai/docs/pricing-rate-limits' }, vendorConf('meta')).ok, true);
  assert.equal(isFirstPartyLiteLLM('zai/glm-5.3', { litellm_provider: 'zai', source: 'https://docs.z.ai/guides/overview/pricing' }, vendorConf('zai')).ok, true);

  // 白名单内 provider 但 source 指向 vercel 转售页 → 拒绝
  const badVercel = isFirstPartyLiteLLM('zai/glm-5v-turbo', { litellm_provider: 'zai', source: 'https://vercel.com/ai-gateway/models/glm-5v-turbo' }, vendorConf('zai'));
  assert.equal(badVercel.ok, false);

  // 转售商
  assert.equal(isFirstPartyLiteLLM('azure/gpt-5', { litellm_provider: 'azure' }, vendorConf('openai')).ok, false);
  assert.equal(isFirstPartyLiteLLM('openrouter/gpt-5', { litellm_provider: 'openrouter' }, vendorConf('openai')).ok, false);

  // Amazon 自有模型前缀规则：bedrock_converse 上的 amazon.ergo 可过，托管 Anthropic 不可过
  assert.equal(isFirstPartyLiteLLM('us.amazon.ergo-1.0', { litellm_provider: 'bedrock_converse' }, vendorConf('amazon')).ok, true);
  assert.equal(isFirstPartyLiteLLM('anthropic.claude-sonnet-4', { litellm_provider: 'bedrock_converse' }, vendorConf('amazon')).ok, false);
});

test('models.dev 第一方判定：全球站前缀通过，-cn 区域站不混入默认全球站，套餐零价排除', () => {
  assert.equal(isFirstPartyModelsDev('moonshotai/kimi-k3.1-pro', { cost: { input: 2, output: 10 } }, vendorConf('moonshot')).ok, true);
  assert.equal(isFirstPartyModelsDev('moonshotai-cn/kimi-k3.1-pro', { cost: { input: 1.94, output: 10.16 } }, vendorConf('moonshot')).ok, false);
  assert.equal(isFirstPartyModelsDev('zai-coding-plan/glm-5.4', { cost: { input: 0, output: 0 } }, vendorConf('zai')).ok, false);
  assert.equal(isFirstPartyModelsDev('zai/glm-free', { cost: { input: 0, output: 0 } }, vendorConf('zai')).ok, false);
});

test('价格状态比较：unpriced vs 0 明确判为语义差异；fixed=0 与 0 一致；same_as_input 与参考 - 一致', () => {
  const unpricedRow = { input_mode: 'fixed', input_usd_per_million: '1', cache_write_mode: 'unpriced', cache_write_usd_per_million: '' };
  assert.deepEqual(comparePartForHint(unpricedRow, 'cache_write', 0).same, false);
  assert.equal(comparePartForHint(unpricedRow, 'cache_write', 0).kind, 'semantic-null-vs-zero');
  assert.equal(comparePartForHint(unpricedRow, 'cache_write', null).same, true);

  const fixedZero = { ...unpricedRow, cache_write_mode: 'fixed', cache_write_usd_per_million: '0' };
  assert.equal(comparePartForHint(fixedZero, 'cache_write', 0).same, true);

  const siRow = { ...unpricedRow, input_usd_per_million: '2', cache_write_mode: 'same_as_input' };
  assert.equal(comparePartForHint(siRow, 'cache_write', null).same, true);
  assert.equal(comparePartForHint(siRow, 'cache_write', 2).same, true);
});

test('参考档位字段选择：Fast/非 272k 长上下文/固定 SKU 不错误套基础档比对；models.dev cost.tiers 按阈值匹配', () => {
  assert.equal(referenceFieldsForRow({ tier: '1m-context' }, '').comparable, false);
  assert.equal(referenceFieldsForRow({ tier: 'off-peak' }, '').comparable, false);
  assert.equal(referenceFieldsForRow({ tier: 'long-context' }, '100000').comparable, false);
  assert.equal(referenceFieldsForRow({ tier: 'long-context' }, '272000').litellmSuffix, '_above_272k_tokens');
  assert.equal(referenceFieldsForRow({ tier: 'fast-long-context' }, '272000').litellmSuffix, '_above_272k_tokens_priority');

  const entry = { cost: { input: 1, output: 2, tiers: [{ input: 5, output: 10, cache_read: 0.5, tier: { type: 'context', size: 272000 } }] } };
  const ml = modelsDevLongPrices(entry, '272000');
  assert.equal(ml.prices.input, 5);
  assert.equal(ml.prices.output, 10);
  assert.equal(modelsDevLongPrices(entry, '100000'), null);
});

test('analyzeReferences：历史参考行消失触发 historicalSourceMissing，过期 checked_at 单独计数', async () => {
  const baseRow = {
    price_id: 'cursor/openai/global/gpt-5-test/standard', vendor: 'openai', product: 'cursor', region: 'global',
    model: 'gpt-5-test', tier: 'standard', lifecycle: 'legacy',
    input_mode: 'fixed', input_usd_per_million: '1.25', output_mode: 'fixed', output_usd_per_million: '10',
    cache_read_mode: 'fixed', cache_read_usd_per_million: '0.125', cache_write_mode: 'same_as_input', cache_write_usd_per_million: '',
    long_context_above: '', long_context_target_price_id: '',
    source_url: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
    source_kind: 'historical-first-party', source_page_role: 'reference-first-party', checked_at: '2026-12-28',
  };
  const missing = await analyzeReferences({
    rows: [baseRow], coverage: COVERAGE, sources: SOURCES, litellm: {}, modelsDev: {}, asOf: '2026-12-28',
  });
  assert.equal(missing.summary.historicalSourceMissing, 1);
  assert.equal(missing.summary.referenceDisagreeRows, 0);

  const present = await analyzeReferences({
    rows: [baseRow], coverage: COVERAGE, sources: SOURCES,
    litellm: { 'gpt-5-test': { litellm_provider: 'openai', input_cost_per_token: 1.25e-6, output_cost_per_token: 10e-6, cache_read_input_token_cost: 0.125e-6, source: 'https://developers.openai.com/api/docs/pricing' } },
    modelsDev: {}, asOf: '2026-12-28',
  });
  assert.equal(present.summary.historicalSourceMissing, 0);
  assert.equal(present.summary.referenceDisagreeRows, 0);

  const staleRow = { ...baseRow, checked_at: '2026-11-01', source_kind: 'official', source_page_role: 'vendor-pricing' };
  const stale = await analyzeReferences({ rows: [staleRow], coverage: COVERAGE, sources: SOURCES, litellm: {}, modelsDev: {}, asOf: '2026-12-28' });
  assert.equal(stale.summary.staleOrInvalidCheckedAtRows, 1);
});

test('discoverModel：第一方候选排在最前并正确标注，转售行排在后且说明拒绝原因', () => {
  const litellm = {
    'meta/muse-test-1': { litellm_provider: 'meta', input_cost_per_token: 4e-6, output_cost_per_token: 20e-6, source: 'https://dev.meta.ai/docs/pricing-rate-limits' },
    'azure/muse-test-1': { litellm_provider: 'azure', input_cost_per_token: 4e-6, output_cost_per_token: 20e-6, source: 'https://azure.com' },
  };
  const found = discoverModel('muse-test-1', { litellm, modelsDev: {}, coverage: COVERAGE });
  assert.equal(found.length, 2);
  assert.equal(found[0].firstParty, true);
  assert.equal(found[0].key, 'meta/muse-test-1');
  assert.equal(found[1].firstParty, false);
  assert.ok(!found[0].label.includes('undefined'));
});

test('vendor-scan 遇到未知 parser 明确失败并记录 parserError，不静默当作零型号', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-card-unknown-parser-'));
  const out = path.join(repo, 'out');
  const originalFetch = globalThis.fetch;
  try {
    fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'price-card.csv'), path.join(repo, 'price-card.csv'));
    fs.copyFileSync(path.join(REPO, 'config', 'probe-sources.json'), path.join(repo, 'config', 'probe-sources.json'));
    const vendor = { ...structuredClone(vendorConf('openai')), parser: 'unknown-parser' };
    fs.writeFileSync(path.join(repo, 'config', 'coverage.json'), JSON.stringify({ vendors: [vendor] }), 'utf8');
    globalThis.fetch = async () => new Response('synthetic page', { status: 200 });

    const exitCode = await main(['--vendor-scan', out], { repo });
    assert.equal(exitCode, 1);
    const report = JSON.parse(fs.readFileSync(path.join(out, 'vendors', 'openai.json'), 'utf8'));
    assert.match(report.pages[0].parserError, /unknown-parser/);
    assert.deepEqual(report.parserModels, []);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('vendor-scan 对 HTTP 200 空 Markdown 回退原页；仍为空则抑制 missingFromOfficial', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-card-empty-page-'));
  const originalFetch = globalThis.fetch;
  const vendor = { ...structuredClone(vendorConf('minimax')), officialPages: ['https://example.com/pricing'] };
  const rows = [{ product: 'minimax-api', model: 'MiniMax-M4', aliases: 'MiniMax-M4' }];
  const validTable = '| Model | Input $ / M tokens | Output $ / M tokens | Prompt caching Read $ / M tokens |\n| --- | --- | --- | --- |\n| MiniMax-M4-Test | $0.8 | $3.1 | $0.08 |';
  try {
    const requested = [];
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      return new Response(String(url).endsWith('.md') ? '' : validTable, { status: 200 });
    };
    const recovered = (await runVendorScan(path.join(repo, 'recovered'), { coverage: { vendors: [vendor] }, rows }))[0];
    assert.equal(recovered.scanComplete, true);
    assert.deepEqual(recovered.parserModels, ['MiniMax-M4-Test']);
    assert.ok(recovered.pages.some((page) => page.role === 'md-empty-or-parser-error'));
    assert.equal(requested.length, 2);

    globalThis.fetch = async () => new Response('', { status: 200 });
    const blocked = (await runVendorScan(path.join(repo, 'blocked'), { coverage: { vendors: [vendor] }, rows }))[0];
    assert.equal(blocked.scanComplete, false);
    assert.equal(blocked.missingFromOfficialSuppressed, true);
    assert.deepEqual(blocked.missingFromOfficial, []);
    assert.match(blocked.pages.at(-1).parserError, /0 个型号/);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('product-scan 执行 Cursor 总表、llms.txt 索引与专页价格表解析闭环', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rate-card-product-scan-'));
  const originalFetch = globalThis.fetch;
  const response = (url, body) => {
    const r = new Response(body, { status: 200 });
    Object.defineProperty(r, 'url', { value: url });
    return r;
  };
  const modelHtml = (slug) => `<div>Model ID ${slug}</div><span>Provider</span><span>OpenAI</span><div>Capabilities</div><table><thead><tr><th>Name</th><th>Provider</th><th>Input</th><th>Cache write</th><th>Cache read</th><th>Output</th></tr></thead><tbody><tr><td>${slug}</td><td>OpenAI</td><td>$1</td><td>$1.25</td><td>$0.1</td><td>$5</td></tr></tbody></table>`;
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('models-and-pricing')) return response(u, '* Model One (OpenAI): input $1/M, cache write $1.25/M, cache read $0.1/M, output $5/M');
      if (u.endsWith('/llms.txt')) return response(u, '- [One](https://docs.grok.com/build/agents-window/models/model-one.md)\n- [Two](https://docs.grok.com/build/agents-window/models/model-two.md)');
      if (u.endsWith('/model-one')) return response(u, modelHtml('model-one'));
      if (u.endsWith('/model-two')) return response(u, modelHtml('model-two'));
      throw new Error(`unexpected URL ${u}`);
    };
    const result = await runProductScan(repo, { coverage: { productSources: COVERAGE.productSources } });
    assert.equal(result.ok, true);
    assert.equal(result.summary.itemCount, 1);
    assert.equal(result.index.linkCount, 2);
    assert.deepEqual(result.pages.map((page) => page.modelId), ['model-one', 'model-two']);
    assert.ok(result.pages.every((page) => page.hasPriceTable && page.rows.length === 1));
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
