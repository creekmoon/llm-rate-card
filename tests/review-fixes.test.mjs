import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEADER, parseCsvStrict, parseCsvIndependent, serializeCsvObjects, objectsEqualByFields } from '../scripts/lib/csv.mjs';
import { validateCard } from '../scripts/lib/validate-core.mjs';
import { analyzeReferences } from '../scripts/probe.mjs';
import { parseGrokBuildSummary, parseGrokBuildModelPage } from '../scripts/lib/official-parsers.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSV_TEXT = fs.readFileSync(path.join(REPO, 'price-card.csv'), 'utf8');
const COVERAGE = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'coverage.json'), 'utf8'));
const SOURCES = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'probe-sources.json'), 'utf8'));
const BASE_AS_OF = '2026-12-28';

function rowsToObjects() {
  return parseCsvStrict(CSV_TEXT).records.slice(1).map((r) => Object.fromEntries(HEADER.map((k, i) => [k, r[i]])));
}
function runObjs(objs) {
  return validateCard({ csvText: serializeCsvObjects(objs), coverage: COVERAGE, asOf: BASE_AS_OF });
}

test('独立解析器对空串与非字符串输入与严格解析器一致抛错', () => {
  assert.throws(() => parseCsvIndependent(''), /为空/);
  assert.throws(() => parseCsvStrict(''), /为空/);
  assert.throws(() => parseCsvIndependent(null), /字符串/);
  assert.throws(() => parseCsvIndependent(123), /字符串/);
});

test('objectsEqualByFields 对对象数组按 HEADER 字段比较，不会因取数字下标而误判全等', () => {
  const a = rowsToObjects();
  const b = structuredClone(a);
  assert.equal(objectsEqualByFields(a, b), true);
  b[0].price_id = 'modified-price-id';
  assert.equal(objectsEqualByFields(a, b), false);

  const arrA = [HEADER.map((_, i) => 'v' + i)];
  const arrB = [HEADER.map((_, i) => (i === 5 ? 'changed' : 'v' + i))];
  assert.equal(objectsEqualByFields(arrA, arrB), false);
  assert.equal(objectsEqualByFields(arrA, [arrA[0].slice()]), true);
});

test('小数拒绝多余前导零、card_revision 序号拒绝 0 与前导零', () => {
  const o1 = rowsToObjects();
  o1[0].input_usd_per_million = '01.25';
  assert.equal(runObjs(o1).ok, false);

  const o2 = rowsToObjects();
  o2[0].input_usd_per_million = '00';
  assert.equal(runObjs(o2).ok, false);

  const o3 = rowsToObjects();
  for (const o of o3) o.card_revision = '2026-12-28.01';
  assert.equal(runObjs(o3).ok, false);

  const o4 = rowsToObjects();
  for (const o of o4) o.card_revision = '2026-12-28.0';
  assert.equal(runObjs(o4).ok, false);

  const ok = rowsToObjects();
  for (const o of ok) o.card_revision = '2026-12-28.2';
  assert.equal(runObjs(ok).ok, true);
});

test('长上下文目标行的 model 必须与基础行 model 相同', () => {
  const objs = rowsToObjects();
  const base = objs.find((o) => o.price_id === 'cursor/openai/global/gpt-5.6-sol/standard');
  const target = objs.find((o) => o.price_id === base.long_context_target_price_id);
  assert.ok(target);
  // 改成同 product 同 region 下另一个已有 model，不触发 tuple 重复或别名问题，只触发 model 不一致
  target.model = 'glm-5.3-flash';
  const res = runObjs(objs);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.message.includes('长上下文目标行的 model') && e.message.includes('不一致')));
});

test('参考源配置中的 modelsDev override 键缺 provider/ 前缀时直接报错而非静默漏查', async () => {
  const badSources = structuredClone(SOURCES);
  badSources.priceIdOverrides = {
    'zai-api/zai/global/glm-5.3/standard': { modelsDev: ['glm-5.3-no-provider'] },
  };
  await assert.rejects(
    analyzeReferences({ rows: rowsToObjects(), coverage: COVERAGE, sources: badSources, litellm: {}, modelsDev: {}, asOf: BASE_AS_OF }),
    /provider\/ 前缀/,
  );
});

test('历史证据断链按 referenceEvidence 精确绑定键复核，不被其他存活别名键顶替', async () => {
  const row = {
    price_id: 'cursor/openai/global/gpt-cited/standard', vendor: 'openai', product: 'cursor', region: 'global',
    model: 'gpt-cited', tier: 'standard', lifecycle: 'legacy',
    input_mode: 'fixed', input_usd_per_million: '1', output_mode: 'fixed', output_usd_per_million: '2',
    cache_read_mode: 'fixed', cache_read_usd_per_million: '0.1', cache_write_mode: 'unpriced', cache_write_usd_per_million: '',
    long_context_above: '', long_context_target_price_id: '',
    source_url: SOURCES.sources.litellm.url,
    source_kind: 'historical-first-party', source_page_role: 'reference-first-party', checked_at: BASE_AS_OF,
    note: '测试绑定',
  };
  // 引用的精确键 'openai/gpt-cited' 已被删，但裸键 'gpt-cited' 仍存在
  const litellm = {
    'gpt-cited': { litellm_provider: 'openai', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, source: 'https://developers.openai.com/api/docs/pricing' },
  };
  const sources = structuredClone(SOURCES);
  sources.referenceEvidence = { [row.price_id]: { litellmKey: 'openai/gpt-cited' } };
  const res = await analyzeReferences({ rows: [row], coverage: COVERAGE, sources, litellm, modelsDev: {}, asOf: BASE_AS_OF });
  assert.equal(res.summary.historicalSourceMissing, 1);

  // 绑定键改为真实存在的精确键后断链恢复为 0
  sources.referenceEvidence = { [row.price_id]: { litellmKey: 'gpt-cited' } };
  const ok = await analyzeReferences({ rows: [row], coverage: COVERAGE, sources, litellm, modelsDev: {}, asOf: BASE_AS_OF });
  assert.equal(ok.summary.historicalSourceMissing, 0);
});

test('priceIdOverrides 只作用于指定 price_id，不影响同 model 的其他 product 行', async () => {
  const mk = (product) => ({
    price_id: `${product}/openai/global/gpt-shared/standard`, vendor: 'openai', product, region: 'global',
    model: 'gpt-shared', tier: 'standard', lifecycle: 'current',
    input_mode: 'fixed', input_usd_per_million: '1', output_mode: 'fixed', output_usd_per_million: '10',
    cache_read_mode: 'fixed', cache_read_usd_per_million: '0.1', cache_write_mode: 'unpriced', cache_write_usd_per_million: '',
    long_context_above: '', long_context_target_price_id: '',
    source_url: 'https://developers.openai.com/api/docs/pricing', source_kind: 'official', source_page_role: 'vendor-pricing',
    checked_at: BASE_AS_OF, note: '',
  });
  const rA = mk('product-a'), rB = mk('product-b');
  const litellm = {
    'gpt-shared': { litellm_provider: 'openai', input_cost_per_token: 1e-6, output_cost_per_token: 10e-6, cache_read_input_token_cost: 0.1e-6, source: 'https://developers.openai.com/api/docs/pricing' },
    'gpt-special': { litellm_provider: 'openai', input_cost_per_token: 5e-6, output_cost_per_token: 10e-6, source: 'https://developers.openai.com/api/docs/pricing' },
  };
  const sources = structuredClone(SOURCES);
  sources.priceIdOverrides = { [rA.price_id]: { litellm: ['gpt-special'] } };
  const res = await analyzeReferences({ rows: [rA, rB], coverage: COVERAGE, sources, litellm, modelsDev: {}, asOf: BASE_AS_OF });
  const itemA = res.items.find((i) => i.price_id === rA.price_id);
  const itemB = res.items.find((i) => i.price_id === rB.price_id);
  assert.equal(itemA.litellmDiffs.length > 0, true);
  assert.equal(itemB.litellmDiffs.length, 0);
});

test('models.dev 非 272k 长上下文 cost.tiers 比对在生产路径可达（无死分支）', async () => {
  const base = {
    price_id: 'google-api/google/global/gemini-lc-test/standard', vendor: 'google', product: 'google-api', region: 'global',
    model: 'gemini-lc-test', tier: 'standard', lifecycle: 'current',
    input_mode: 'fixed', input_usd_per_million: '2', output_mode: 'fixed', output_usd_per_million: '12',
    cache_read_mode: 'fixed', cache_read_usd_per_million: '0.2', cache_write_mode: 'unpriced', cache_write_usd_per_million: '',
    long_context_above: '200000', long_context_target_price_id: 'google-api/google/global/gemini-lc-test/long-context',
    source_url: 'https://ai.google.dev/gemini-api/docs/pricing', source_kind: 'official', source_page_role: 'vendor-pricing',
    checked_at: BASE_AS_OF, note: '',
  };
  const target = {
    ...base, price_id: 'google-api/google/global/gemini-lc-test/long-context', tier: 'long-context',
    input_usd_per_million: '4', long_context_above: '', long_context_target_price_id: '',
  };
  const md = {
    google: {
      models: {
        'gemini-lc-test': { cost: { input: 2, output: 12, cache_read: 0.2, tiers: [{ input: 5, output: 18, cache_read: 0.4, tier: { type: 'context', size: 200000 } }] }, last_updated: '2026-01-01', release_date: '2025-01-01' },
      },
    },
  };
  const res = await analyzeReferences({ rows: [base, target], coverage: COVERAGE, sources: SOURCES, litellm: {}, modelsDev: md, asOf: BASE_AS_OF });
  const tItem = res.items.find((i) => i.price_id === target.price_id);
  assert.equal(tItem.referenceNumericCompared, true);
  assert.ok(tItem.modelsDevDiffs.some((d) => d.includes('CSV 4') && d.includes('参考 5') && d.includes('cost.tiers')));
});

test('解析器遇到 free 输出符合契约的 fixed + 0 并保留原文 raw', () => {
  const items = parseGrokBuildSummary('* M (Meta): input free, cache write -, cache read free, output free\n');
  assert.deepEqual(items[0].input, { mode: 'fixed', value: 0, raw: 'free' });
  const html = `<table><thead><tr><th>Name</th><th>Provider</th><th>Input</th><th>Cache write</th><th>Cache read</th><th>Output</th></tr></thead><tbody><tr><td>M</td><td>Meta</td><td>Free</td><td>-</td><td>Free</td><td>Free</td></tr></tbody></table>`;
  const p = parseGrokBuildModelPage(html, 'm');
  assert.equal(p.rows[0].input.mode, 'fixed');
  assert.equal(p.rows[0].input.value, 0);
  assert.equal(p.rows[0].cacheRead.mode, 'fixed');
  assert.equal(p.rows[0].cacheWrite.mode, 'same_as_input');
});
