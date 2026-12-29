import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseCsvStrict, HEADER } from '../scripts/lib/csv.mjs';
import { validateCard } from '../scripts/lib/validate-core.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const csvText = fs.readFileSync(path.join(REPO, 'price-card.csv'), 'utf8');
const coverage = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'coverage.json'), 'utf8'));
const rows = parseCsvStrict(csvText).records.slice(1).map((r) => Object.fromEntries(HEADER.map((k, i) => [k, r[i]])));
const byId = new Map(rows.map((r) => [r.price_id, r]));

// 测试内只读精确键索引（仅测试使用，仓库不对外提供匹配器）
function buildExactIndex(product, region = 'global') {
  const idx = new Map();
  for (const r of rows) {
    if (r.product !== product || r.region !== region) continue;
    for (const a of (r.aliases ? r.aliases.split('|') : [])) {
      const k = a.trim().toLowerCase();
      assert.ok(!idx.has(k), `测试索引发现重复键: ${product}/${k}`);
      idx.set(k, r);
    }
  }
  return idx;
}

test('首版迁移金样：77 个原始键全部可在 CSV 精确键中找到归属', () => {
  // 首版字面键已固化为仓内夹具；测试不读取任何仓外项目。
  const fixture = JSON.parse(fs.readFileSync(path.join(REPO, 'tests', 'fixtures', 'initial-migration-keys.json'), 'utf8'));
  const dshKeys = fixture.keys;
  assert.equal(dshKeys.length, 77, '首版迁移夹具应有 77 个原始键');
  assert.equal(new Set(dshKeys).size, 77, '首版迁移夹具不得有重复键');

  const allCsvKeys = new Set();
  for (const r of rows) for (const a of (r.aliases ? r.aliases.split('|') : [])) allCsvKeys.add(a.toLowerCase());
  for (const k of dshKeys) {
    assert.ok(allCsvKeys.has(k.toLowerCase()), `DSH 原模型键 "${k}" 未出现在任何 CSV 行的 aliases 中（且并非 model 本身被登记）`);
  }

  // 7 条 Grok Build 产品档必须落在 product=cursor，绝不混入 xai-api
  for (const k of ['composer-2.5', 'composer-2.5-fast', 'grok-4.7-fast', 'grok-4.6-fast', 'grok-4.5-fast', 'grok-4.7-500k', 'grok-4.7-500k-fast']) {
    const cursorIdx = buildExactIndex('cursor');
    assert.ok(cursorIdx.has(k.toLowerCase()), `${k} 应在 cursor 产品精确键中`);
    const cursorRow = cursorIdx.get(k.toLowerCase());
    // 同 key 在 xai-api 产品下不应作为裸 API 型号行 model 出现
    const inXaiApiModel = rows.some((r) => r.product === 'xai-api' && r.model === k);
    assert.equal(inXaiApiModel, false, `${k} 是产品档不是 xai-api 型号 ID`);
    assert.ok(cursorRow, k);
  }
});

test('Cursor 典型消费方模拟闭环：product=cursor 精确命中 Standard / Fast，未知未来型号不误配', () => {
  const idx = buildExactIndex('cursor');

  const std = idx.get('gpt-5.6-sol');
  assert.ok(std);
  assert.equal(std.tier, 'standard');
  assert.equal(std.product, 'cursor');
  assert.equal(std.model, 'gpt-5.6-sol');
  assert.equal(std.input_usd_per_million, '5');
  assert.equal(std.output_usd_per_million, '30');
  assert.equal(std.long_context_above, '272000');

  const fast = idx.get('gpt-5.6 sol fast') || idx.get('gpt-5.6-sol-fast');
  assert.ok(fast, 'GPT-5.6 Sol Fast / gpt-5.6-sol-fast 应命中 Fast 行');
  assert.equal(fast.tier, 'fast');
  assert.equal(fast.model, 'gpt-5.6-sol');
  assert.equal(fast.input_usd_per_million, '10');
  assert.equal(fast.output_usd_per_million, '60');

  // 未登记的未来后缀不在精确键集合中（不会静默落入 Standard）
  assert.equal(idx.has('gpt-5.6-sol-unknown-future'), false);

  // Fast 基础行若有长上下文，指向独立 fast-long-context 目标行，目标行不再挂规则
  if (fast.long_context_target_price_id) {
    const t = byId.get(fast.long_context_target_price_id);
    assert.equal(t.tier, 'fast-long-context');
    assert.equal(t.long_context_above, '');
    assert.equal(t.long_context_target_price_id, '');
    assert.equal(t.product, 'cursor');
  }

  // Claude Fast 独立缓存写价不被写成 same_as_input
  const cFast = idx.get('claude-opus-4-8-fast');
  assert.ok(cFast);
  assert.equal(cFast.tier, 'fast');
  assert.equal(cFast.input_usd_per_million, '10');
  assert.equal(cFast.cache_write_mode, 'fixed');
  assert.equal(cFast.cache_write_usd_per_million, '12.5');

  // Grok 4.7 换档 256k，Fast 长上下文目标是官方 3x 标准价（6/1.5/18）
  const g47 = idx.get('grok-4.7');
  assert.equal(g47.product, 'cursor');
  assert.equal(g47.long_context_above, '256000');
  const g47Flc = byId.get(idx.get('grok-4.7-fast').long_context_target_price_id);
  assert.equal(g47Flc.input_usd_per_million, '6');
  assert.equal(g47Flc.cache_read_usd_per_million, '1.5');
  assert.equal(g47Flc.output_usd_per_million, '18');
});

test('两源语义金样：null 分歧、DeepSeek 峰谷与别名、Kimi 真实缓存写价、Claude 快照合并、产品间价差保留', () => {
  // DeepSeek：unpriced 不写 0；官方旧名进 aliases；off-peak 独立档不抢裸型号
  const ds = byId.get('deepseek-api/deepseek/global/deepseek-flash/peak');
  assert.equal(ds.input_usd_per_million, '0.3');
  assert.equal(ds.cache_write_mode, 'unpriced');
  assert.equal(ds.cache_write_usd_per_million, '');
  for (const alias of ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
    assert.ok(ds.aliases.split('|').includes(alias));
  }
  const dsOff = rows.find((r) => r.product === 'deepseek-api' && r.model === 'deepseek-flash' && r.tier === 'off-peak');
  assert.equal(dsOff.input_usd_per_million, '0.15');

  // Kimi：厂商页明确 5m 写价 3.00（平台页 "-" 不覆盖厂商价）；K2 未列写价记 unpriced
  const kimiK3 = byId.get('moonshot-api/moonshot/global/kimi-k3/standard');
  assert.equal(kimiK3.cache_write_mode, 'fixed');
  assert.equal(kimiK3.cache_write_usd_per_million, '3');
  const kimiK2 = byId.get('moonshot-api/moonshot/global/kimi-k2.7-code/standard');
  assert.equal(kimiK2.cache_write_mode, 'unpriced');

  // Anthropic：Haiku 4.5 与带日期快照同一价格条目；Haiku 5.5 >100k 全项 5x 目标
  const haikuStd = byId.get('anthropic-api/anthropic/global/claude-haiku-4-5/standard');
  assert.ok(haikuStd.aliases.includes('claude-haiku-4-5-20251001'));
  const haiku55 = byId.get('anthropic-api/anthropic/global/claude-haiku-5-5/standard');
  assert.equal(haiku55.long_context_above, '100000');
  const haikuLong = byId.get(haiku55.long_context_target_price_id);
  assert.equal(haikuLong.input_usd_per_million, '0.5');
  assert.equal(haikuLong.cache_write_usd_per_million, '0.625');
  assert.equal(haikuLong.output_usd_per_million, '2.5');

  // xAI API >=200k 映射为严格大于 199999 并在 note 说明
  const grok = byId.get('xai-api/xai/global/grok-4.7/standard');
  assert.equal(grok.long_context_above, '199999');
  assert.ok(/199999|≥\s*200k/.test(grok.note));

  // 同模型不同产品价差明确并存：glm-5.3-flash（Z.ai 0.03 vs Grok Build 0.029）、gpt-5.6-sol（API 5/30 vs OpenAI Fast 区分）
  const zaiFlash = byId.get('zai-api/zai/global/glm-5.3-flash/standard');
  const cursorFlash = byId.get('cursor/zai/global/glm-5.3-flash/standard');
  assert.equal(zaiFlash.cache_read_usd_per_million, '0.03');
  assert.equal(cursorFlash.cache_read_usd_per_million, '0.029');
  assert.equal(zaiFlash.source_kind, 'official');

  // Google 官方分档单元格中的 >200k 长上下文目标（基线核证从官方 HTML 表 Paid Tier 列补回）
  const g31 = byId.get('google-api/google/global/gemini-3.1-pro-preview/standard');
  assert.equal(g31.long_context_above, '200000');
  const g31Long = byId.get(g31.long_context_target_price_id);
  assert.equal(g31Long.tier, 'long-context');
  assert.equal(g31Long.input_usd_per_million, '4');
  assert.equal(g31Long.output_usd_per_million, '18');
  assert.equal(g31Long.cache_read_usd_per_million, '0.4');

  // 不混入消费方默认价 / Auto 伪模型
  assert.equal(rows.some((r) => r.model === '__unmatched_default__' || r.model === 'auto'), false);
  const revisions = new Set(rows.map((r) => r.card_revision));
  assert.equal(revisions.size, 1, '全表 card_revision 必须一致，但不写死首版修订号');
  assert.match([...revisions][0], /^\d{4}-\d{2}-\d{2}\.[1-9][0-9]*$/);
  assert.ok(rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.checked_at)), '每行 checked_at 都应是合法日期格式');

  // 用最新实际证据日期复核不可变快照；当前工作区的实时新鲜度另由 validate.mjs 按今天检查。
  const evidenceDates = [...rows.map((r) => r.checked_at), ...Object.values(coverage.vendorChecks).map((r) => r.checkedAt)].sort();
  const asOf = evidenceDates.at(-1);
  assert.equal(validateCard({ csvText, coverage, asOf }).ok, true);
});

test('独立 Python 标准库 csv 模块交叉回读：表头、动态行数、28 列、CRLF 与 price_id 顺序完全一致', (t) => {
  const candidates = [['python3', ['--version']], ['python', ['--version']]];
  let py = null;
  for (const [cmd] of candidates) {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
    if (!r.error && r.status === 0) { py = cmd; break; }
  }
  if (!py) { t.skip('环境中无 Python，跳过 Python 交叉回读'); return; }

  const pyCode = [
    'import csv, json, sys',
    'with open(sys.argv[1], "r", encoding="utf-8", newline="") as f:',
    '    text = f.read()',
    'assert text.startswith("format_version,") and not text.startswith("\\ufeff")',
    'assert "\\r\\n" in text and "\\n" not in text.replace("\\r\\n", "")',
    'import io',
    'rows = list(csv.reader(io.StringIO(text, newline="")))',
    'assert all(len(r) == 28 for r in rows), "column count mismatch"',
    'print(json.dumps({"count": len(rows), "ids": [r[2] for r in rows[1:]]}, ensure_ascii=False))',
  ].join('\n');
  const res = spawnSync(py, ['-c', pyCode, path.join(REPO, 'price-card.csv')], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.count, rows.length + 1);
  assert.deepEqual(parsed.ids, rows.map((r) => r.price_id));
});
