import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEADER } from '../scripts/lib/csv.mjs';
import { validateCard } from '../scripts/lib/validate-core.mjs';
import { serializeCsvObjects } from '../scripts/lib/csv.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSV_TEXT = fs.readFileSync(path.join(REPO, 'price-card.csv'), 'utf8');
const COVERAGE = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'coverage.json'), 'utf8'));
const BASE_AS_OF = '2026-12-28';

import { parseCsvStrict } from '../scripts/lib/csv.mjs';

function rowsToObjects(text = CSV_TEXT) {
  return parseCsvStrict(text).records.slice(1).map((r) => Object.fromEntries(HEADER.map((k, i) => [k, r[i]])));
}

function runOnObjects(objs, coverage = COVERAGE, asOf = BASE_AS_OF) {
  return validateCard({ csvText: serializeCsvObjects(objs), coverage: structuredClone(coverage), asOf });
}

function expectErrorContaining(res, keyword) {
  assert.equal(res.ok, false, `预期校验失败（包含 "${keyword}"），但通过了`);
  assert.ok(res.errors.some((e) => e.message.includes(keyword) || (e.column && keyword.includes(e.column))), `未找到含 "${keyword}" 的错误；实际错误：\n` + res.errors.map((e) => `${e.column}: ${e.message}`).slice(0, 10).join('\n'));
}

test('基线 price-card.csv 在基线核查日基准下通过全部四层校验', () => {
  const res = validateCard({ csvText: CSV_TEXT, coverage: COVERAGE, asOf: BASE_AS_OF });
  assert.deepEqual(res.errors, []);
  assert.equal(res.ok, true);
  assert.equal(res.stats.rows, rowsToObjects().length);
});

test('30 天过期边界：第 30 天通过，第 31 天失败', () => {
  assert.equal(validateCard({ csvText: CSV_TEXT, coverage: COVERAGE, asOf: '2027-01-27' }).ok, true);
  const r31 = validateCard({ csvText: CSV_TEXT, coverage: COVERAGE, asOf: '2027-01-28' });
  expectErrorContaining(r31, '核对日期已过期');
  expectErrorContaining(r31, '覆盖核查已过期');
});

test('表头逐字节固定：调序、改名、给表头加引号都会失败', () => {
  const text = CSV_TEXT.replace('format_version,card_revision', 'card_revision,format_version');
  expectErrorContaining(validateCard({ csvText: text, coverage: COVERAGE, asOf: BASE_AS_OF }), '表头');
  const quoted = CSV_TEXT.replace('format_version,', '"format_version",');
  expectErrorContaining(validateCard({ csvText: quoted, coverage: COVERAGE, asOf: BASE_AS_OF }), '逐字节');
});

test('列数不符（少列、多列、空行）均失败并指出位置', () => {
  const objs = rowsToObjects();
  const badLines = CSV_TEXT.split('\r\n');
  // 直接删去第一数据行最后一个字段
  const firstLine = badLines[1].split(',');
  void firstLine;
  // 用序列化改列数：构造一个 27 字段行
  const r = parseCsvStrict(CSV_TEXT).records;
  r[1].pop();
  const text27 = r.map((row) => row.join(',')).join('\r\n') + '\r\n';
  const res27 = validateCard({ csvText: text27, coverage: COVERAGE, asOf: BASE_AS_OF });
  assert.equal(res27.ok, false);

  const blankRowText = CSV_TEXT.replace('\r\n', '\r\n\r\n');
  expectErrorContaining(validateCard({ csvText: blankRowText, coverage: COVERAGE, asOf: BASE_AS_OF }), '字段数');
  assert.equal(objs.length, parseCsvStrict(CSV_TEXT).records.length - 1);
});

test('price_id 重复、乱序、前缀与 product/vendor/region 不一致均失败', () => {
  const dup = rowsToObjects();
  dup[1].price_id = dup[0].price_id;
  expectErrorContaining(runOnObjects(dup), '重复');

  const swapped = rowsToObjects();
  [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
  expectErrorContaining(runOnObjects(swapped), '未按 price_id 的 UTF-8 字节序升序');

  const badPrefix = rowsToObjects();
  badPrefix[0].product = 'other-product';
  expectErrorContaining(runOnObjects(badPrefix), '前三段应与 product/vendor/region 一致');
});

test('价格状态组合：input 不能 same_as_input、fixed 必须有普通十进制、其他 mode 数字必须空、fixed=0 合法', () => {
  const cases = [
    [(o) => { o[0].input_mode = 'same_as_input'; }, 'input_mode'],
    [(o) => { o[0].output_usd_per_million = ''; }, '数字列必填'],
    [(o) => { o[0].cache_write_mode = 'unpriced'; o[0].cache_write_usd_per_million = '3'; }, '必须留空'],
    [(o) => { o[0].input_usd_per_million = '-0.5'; }, '非负普通十进制'],
    [(o) => { o[0].input_usd_per_million = '1e-5'; }, '非负普通十进制'],
    [(o) => { o[0].input_usd_per_million = '$5'; }, '非负普通十进制'],
    [(o) => { o[0].input_usd_per_million = '1,000'; }, '非负普通十进制'],
  ];
  for (const [mutate, kw] of cases) {
    const objs = rowsToObjects();
    mutate(objs);
    expectErrorContaining(runOnObjects(objs), kw);
  }

  // fixed=0（官方明确免费）与其他字段合法时可通过（挑一行无别的影响的 legacy 行改成固定 0）
  const okZero = rowsToObjects();
  const row = okZero.find((o) => o.price_id === 'zai-api/zai/global/glm-5.4/standard');
  row.cache_write_mode = 'fixed';
  row.cache_write_usd_per_million = '0';
  row.note += '（测试：验证 fixed=0 与 unpriced 区分）';
  assert.equal(runOnObjects(okZero).ok, true);
});

test('aliases 规则：排序、大小写重复、跨行冲突、裸 model 唯一归属、不遮蔽其他 model 组', () => {
  const a1 = rowsToObjects();
  a1[0].aliases = 'zzz|aaa';
  expectErrorContaining(runOnObjects(a1), '未按代码点升序');

  const a2 = rowsToObjects();
  a2[0].aliases = 'foo|FOO';
  expectErrorContaining(runOnObjects(a2), '转小写后重复');

  const a3 = rowsToObjects();
  // 找 cursor 的 gpt-5.6-sol 两行（standard 与 fast）测试跨行 alias 冲突
  const std = a3.find((o) => o.price_id === 'cursor/openai/global/gpt-5.6-sol/standard');
  const fast = a3.find((o) => o.price_id === 'cursor/openai/global/gpt-5.6-sol/fast');
  fast.aliases = (fast.aliases ? fast.aliases + '|' : '') + std.aliases.split('|')[0];
  fast.aliases = fast.aliases.split('|').sort().join('|');
  expectErrorContaining(runOnObjects(a3), '冲突');

  // 裸 model 归属变成 0 个
  const a4 = rowsToObjects();
  const std4 = a4.find((o) => o.price_id === 'cursor/openai/global/gpt-5.6-sol/standard');
  std4.aliases = std4.aliases.split('|').filter((s) => s.toLowerCase() !== 'gpt-5.6-sol').sort().join('|');
  expectErrorContaining(runOnObjects(a4), '恰好一行在 aliases 中登记裸 model');

  // 裸 model 归属变成 2 个（把裸 model 加进 fast 行 aliases）
  const a5 = rowsToObjects();
  const fast5 = a5.find((o) => o.price_id === 'cursor/openai/global/gpt-5.6-sol/fast');
  fast5.aliases = [...new Set([...fast5.aliases.split('|'), 'gpt-5.6-sol'])].sort().join('|');
  expectErrorContaining(runOnObjects(a5), '恰好一行在 aliases 中登记裸 model');

  // 别名遮蔽其他 model 组的 model：把 gpt-5.6-sol-fast 放给某个不相关行
  const a6 = rowsToObjects();
  const other = a6.find((o) => o.price_id === 'openai-api/openai/global/gpt-5.6-sol/standard');
  other.aliases = [...other.aliases.split('|'), 'gpt-5.4'].sort().join('|'); // gpt-5.4 是 openai-api 下另一 model
  expectErrorContaining(runOnObjects(a6), '会遮蔽裸型号归属');
});

test('长上下文引用：断链、跨 product/region、目标行再挂规则、非法门槛均失败', () => {
  const base = rowsToObjects().find((o) => o.price_id === 'cursor/openai/global/gpt-5.6-sol/standard');
  assert.ok(base && base.long_context_above === '272000');

  const b1 = rowsToObjects();
  b1.find((o) => o.price_id === base.price_id).long_context_target_price_id = 'cursor/openai/global/nonexistent/long-context';
  expectErrorContaining(runOnObjects(b1), '长上下文目标不存在');

  const b2 = rowsToObjects();
  b2.find((o) => o.price_id === base.price_id).long_context_target_price_id = 'openai-api/openai/global/gpt-5.6-sol/long-context';
  expectErrorContaining(runOnObjects(b2), '跨 product/region');

  const b3 = rowsToObjects();
  const targetId = base.long_context_target_price_id;
  b3.find((o) => o.price_id === targetId).long_context_above = '500000';
  b3.find((o) => o.price_id === targetId).long_context_target_price_id = base.price_id;
  expectErrorContaining(runOnObjects(b3), '不得再带长上下文规则');

  const b4 = rowsToObjects();
  b4.find((o) => o.price_id === base.price_id).long_context_above = '0';
  expectErrorContaining(runOnObjects(b4), '正整数');

  const b5 = rowsToObjects();
  b5.find((o) => o.price_id === base.price_id).long_context_above = '';
  expectErrorContaining(runOnObjects(b5), '同时存在或同时留空');
});

test('日期与证据组合：非法日历日、未来核对日、historical-first-party 非 legacy、缺 note 均失败', () => {
  const d1 = rowsToObjects();
  d1[0].checked_at = '2026-02-30';
  expectErrorContaining(runOnObjects(d1), '不是合法 YYYY-MM-DD');

  const d2 = rowsToObjects();
  d2[0].checked_at = '2026-12-29'; // 晚于 asOf 2026-12-28
  expectErrorContaining(runOnObjects(d2), '晚于核查基准日');

  const d3 = rowsToObjects();
  const hist = d3.find((o) => o.source_kind === 'historical-first-party');
  hist.lifecycle = 'current';
  expectErrorContaining(runOnObjects(d3), 'lifecycle 必须为 legacy');

  const d4 = rowsToObjects();
  d4[0].source_url = 'not-a-url';
  expectErrorContaining(runOnObjects(d4), '合法的 https://');

  const d5 = rowsToObjects();
  const sec = d5.find((o) => o.source_kind === 'official-secondary');
  sec.note = '';
  expectErrorContaining(runOnObjects(d5), 'note');
});

test('覆盖配置不能通过删配置或关闭 required 绕过；未归属厂商、空 modelsSeen、过期核查均失败', () => {
  const c1 = structuredClone(COVERAGE);
  c1.vendors = c1.vendors.filter((v) => v.vendor !== 'amazon');
  expectErrorContaining(runOnObjects(rowsToObjects(), c1), 'amazon');

  const c2 = structuredClone(COVERAGE);
  c2.vendors.find((v) => v.vendor === 'minimax').required = false;
  expectErrorContaining(runOnObjects(rowsToObjects(), c2), 'required 必须为 true');

  const rowsNewVendor = rowsToObjects();
  rowsNewVendor[0].vendor = 'brandnewvendor';
  // price_id 前缀同步改以隔离 vendor 归属测试
  rowsNewVendor[0].price_id = `new-p/brandnewvendor/global/x/${rowsNewVendor[0].tier}`;
  const sorted = rowsNewVendor.sort((a, b) => Buffer.compare(Buffer.from(a.price_id), Buffer.from(b.price_id)));
  expectErrorContaining(runOnObjects(sorted, COVERAGE), '未在 config/coverage.json 登记核查归属');

  const c3 = structuredClone(COVERAGE);
  c3.vendorChecks.openai.modelsSeen = [];
  expectErrorContaining(runOnObjects(rowsToObjects(), c3), 'modelsSeen 为空');

  const c4 = structuredClone(COVERAGE);
  c4.vendorChecks.deepseek.checkedAt = '2026-11-01';
  expectErrorContaining(runOnObjects(rowsToObjects(), c4), '覆盖核查已过期');
});

test('来源登记必须有唯一 sourceId、合法生命周期来源和完整 Cursor 产品入口', () => {
  const missingId = structuredClone(COVERAGE);
  delete missingId.vendors[0].sourceId;
  expectErrorContaining(runOnObjects(rowsToObjects(), missingId), '缺少合法 sourceId');

  const duplicateId = structuredClone(COVERAGE);
  duplicateId.vendors[1].sourceId = duplicateId.vendors[0].sourceId;
  expectErrorContaining(runOnObjects(rowsToObjects(), duplicateId), 'sourceId 重复');

  const badLifecycle = structuredClone(COVERAGE);
  badLifecycle.vendors[0].lifecycleSources[0].url = 'http://example.com/deprecations';
  expectErrorContaining(runOnObjects(rowsToObjects(), badLifecycle), 'lifecycleSources[0]');

  const missingCursor = structuredClone(COVERAGE);
  delete missingCursor.productSources.cursor;
  expectErrorContaining(runOnObjects(rowsToObjects(), missingCursor), '缺少 Cursor 产品来源登记');

  const brokenDiscovery = structuredClone(COVERAGE);
  brokenDiscovery.productSources.cursor.modelPage.discoverySourceId = 'cursor.unknown-index';
  expectErrorContaining(runOnObjects(rowsToObjects(), brokenDiscovery), 'discoverySourceId');
});

test('来源配置拒绝空产品、错误 schema/URL、未知执行器、拼写漂移和错误发现源，不抛出异常', () => {
  const nullProduct = structuredClone(COVERAGE);
  nullProduct.productSources.extra = null;
  expectErrorContaining(runOnObjects(rowsToObjects(), nullProduct), '不是对象');

  const oldSchema = structuredClone(COVERAGE);
  oldSchema.schema = 1;
  expectErrorContaining(runOnObjects(rowsToObjects(), oldSchema), 'schema 必须为 2');

  const badUrl = structuredClone(COVERAGE);
  badUrl.vendors[0].lifecycleSources[0].url = 'https://';
  expectErrorContaining(runOnObjects(rowsToObjects(), badUrl), '缺少合法的 url');

  const badFetchMode = structuredClone(COVERAGE);
  badFetchMode.vendors[0].fetchMode = 'guessed-fetch';
  expectErrorContaining(runOnObjects(rowsToObjects(), badFetchMode), '未登记的 fetchMode');

  const badParser = structuredClone(COVERAGE);
  badParser.vendors[0].parser = 'guessed-parser';
  expectErrorContaining(runOnObjects(rowsToObjects(), badParser), '未登记的 parser');

  const wrongField = structuredClone(COVERAGE);
  wrongField.vendors[0].lifecyclePages = wrongField.vendors[0].lifecycleSources;
  expectErrorContaining(runOnObjects(rowsToObjects(), wrongField), 'lifecycleSources');

  const wrongDiscovery = structuredClone(COVERAGE);
  wrongDiscovery.productSources.cursor.modelPage.discoverySourceId = 'openai.pricing';
  expectErrorContaining(runOnObjects(rowsToObjects(), wrongDiscovery), 'cursor.modelIndex.sourceId');
});

test('未来新产品可以只先登记稳定来源身份，不被 Cursor 专属角色强制限制', () => {
  const extended = structuredClone(COVERAGE);
  extended.productSources['example-api'] = {
    sourceId: 'example.product',
    priceProducts: ['example-api'],
  };
  const res = runOnObjects(rowsToObjects(), extended);
  assert.deepEqual(res.errors, []);
  assert.equal(res.ok, true);
});

test('预登记厂商/产品一旦被 CSV 使用，就必须具备核查记录和可执行价格来源', () => {
  const vendorCoverage = structuredClone(COVERAGE);
  const newVendor = { ...structuredClone(vendorCoverage.vendors[0]), vendor: 'newvendor', sourceId: 'newvendor.pricing', required: false };
  vendorCoverage.vendors.push(newVendor);
  const vendorRows = rowsToObjects();
  vendorRows[0].vendor = 'newvendor';
  vendorRows[0].price_id = vendorRows[0].price_id.replace('/openai/', '/newvendor/');
  expectErrorContaining(runOnObjects(vendorRows, vendorCoverage), 'newvendor 缺少 vendorChecks');

  const productRows = rowsToObjects();
  productRows[0].product = 'example-api';
  productRows[0].price_id = productRows[0].price_id.replace(/^[^/]+/, 'example-api');
  const productCoverage = structuredClone(COVERAGE);
  productCoverage.productSources['example-api'] = { sourceId: 'example.product', priceProducts: ['example-api'] };
  expectErrorContaining(runOnObjects(productRows, productCoverage), '已有 CSV 行但缺少可执行价格来源');

  const missingProductCoverage = structuredClone(COVERAGE);
  expectErrorContaining(runOnObjects(productRows, missingProductCoverage), '没有厂商 priceProducts 或 productSources 来源登记');
});
